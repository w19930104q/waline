import { badRequest, forbidden, unauthorized, WalineError } from '../error.js';
import type {
  TwoFactorChallengeRecord,
  TwoFactorOperation,
  WalineContext,
  WalineUser,
} from '../types.js';
import { currentUser, requireUser } from '../utils/auth.js';
import { createAvatarFormatter } from '../utils/avatar.js';
import type { CoreRuntime } from '../utils/runtime.js';
import {
  TWO_FACTOR_CHALLENGE_TTL_MS,
  TWO_FACTOR_MAX_ATTEMPTS,
  challengeStateForOperation,
  challengeToView,
  createChallengeId,
  createChallengeStore,
  getChallengeModel,
  getSessionKey,
  isChallengeExpired,
  normalizeId,
  secretFingerprint,
} from '../utils/two-factor.js';
import {
  requiredCapability,
  requiredString,
  optionalString,
  emailString,
} from '../utils/validation.js';

const sessionHashFor = async (ctx: WalineContext, user: WalineUser): Promise<string> => {
  try {
    return await getSessionKey(ctx, user);
  } catch {
    throw new WalineError('UNAUTHORIZED', 401);
  }
};

const assertChallengeOwner = (
  challenge: TwoFactorChallengeRecord | undefined,
  user: WalineUser,
  sessionHash: string,
): TwoFactorChallengeRecord => {
  if (!challenge) throw new WalineError('TWO_FACTOR_CHALLENGE_NOT_FOUND', 404);
  const userId = normalizeId(user.objectId);
  if (challenge.userId !== userId || challenge.sessionHash !== sessionHash) {
    forbidden();
  }

  return challenge;
};

const validateOperation = (operation: unknown): TwoFactorOperation => {
  if (operation !== 'enable' && operation !== 'replace' && operation !== 'disable') {
    badRequest({ field: 'operation', rule: 'twoFactorOperation' });
  }

  return operation as TwoFactorOperation;
};

const viewChallenge = async (
  challenge: TwoFactorChallengeRecord,
  account: WalineUser | undefined,
  includeSecret = false,
) => challengeToView(challenge, account?.['2fa'], { includeSecret });

export const createAuthHandler = (runtime: CoreRuntime) => {
  const { config, logger, models, services, now } = runtime;
  const avatar = createAvatarFormatter(runtime);
  const challenges = createChallengeStore(getChallengeModel(models));

  const loadAccount = async (objectId: string) =>
    (await models.Users.select({ objectId }, { field: ['id', 'email', 'type', '2fa'] }))[0];

  const recordFailure = async (challenge: TwoFactorChallengeRecord) => {
    const attempts = (challenge.attempts ?? 0) + 1;
    const status = attempts >= TWO_FACTOR_MAX_ATTEMPTS ? 'locked' : 'pending';

    await challenges.update(
      challenge.challengeId,
      { attempts, lastFailureAt: now(), status },
      { status: 'pending' },
    );

    return { attempts, locked: status === 'locked' };
  };

  const commitChallenge = async (challenge: TwoFactorChallengeRecord) => {
    const account = await loadAccount(challenge.userId);
    const activeSecret = typeof account?.['2fa'] === 'string' ? account['2fa'] : undefined;
    const desiredSecret = challenge.operation === 'disable' ? '' : challenge.secret;

    if (desiredSecret === undefined) {
      throw new WalineError('TWO_FACTOR_CHALLENGE_INVALID', 500);
    }

    if (activeSecret === desiredSecret) {
      await challenges.update(
        challenge.challengeId,
        { status: 'committed', committedAt: now(), error: undefined },
        { status: 'consuming' },
      );

      return { account, applied: false };
    }

    const expectedSecret = challenge.previousSecret;
    const updated = await models.Users.update(
      { '2fa': desiredSecret },
      { objectId: challenge.userId, '2fa': expectedSecret },
    );
    const updatedSecret = updated.find(
      (row) => typeof row['2fa'] === 'string' && row['2fa'] === desiredSecret,
    )?.['2fa'];

    if (updatedSecret === desiredSecret) {
      await challenges.update(
        challenge.challengeId,
        { status: 'committed', committedAt: now(), error: undefined },
        { status: 'consuming' },
      );

      return { account: { ...account, '2fa': desiredSecret }, applied: true };
    }

    const freshAccount = await loadAccount(challenge.userId);
    const freshSecret = typeof freshAccount?.['2fa'] === 'string' ? freshAccount['2fa'] : undefined;

    if (freshSecret === desiredSecret) {
      await challenges.update(
        challenge.challengeId,
        { status: 'committed', committedAt: now(), error: undefined },
        { status: 'consuming' },
      );

      return { account: freshAccount, applied: false };
    }

    if (freshSecret === expectedSecret) {
      const retried = await models.Users.update(
        { '2fa': desiredSecret },
        { objectId: challenge.userId, '2fa': expectedSecret },
      );
      const retriedSecret = retried.find((row) => row['2fa'] === desiredSecret)?.['2fa'];
      if (retriedSecret === desiredSecret) {
        await challenges.update(
          challenge.challengeId,
          { status: 'committed', committedAt: now(), error: undefined },
          { status: 'consuming' },
        );

        return { account: { ...freshAccount, '2fa': desiredSecret }, applied: true };
      }
    }

    await challenges.update(
      challenge.challengeId,
      { status: 'conflict', error: 'active_secret_changed' },
      { status: 'consuming' },
    );
    throw new WalineError('TWO_FACTOR_STATE_CHANGED', 409);
  };

  const recoverChallenge = async (input: { challengeId?: string }, ctx: WalineContext) => {
    const user = requireUser(ctx);
    const sessionHash = await sessionHashFor(ctx, user);
    const challenge = input.challengeId
      ? await challenges.getByChallengeId(requiredString(input.challengeId, 'challengeId'))
      : await challenges.getLatestForSession(normalizeId(user.objectId), sessionHash);

    if (!challenge) {
      return {
        status: 'none' as const,
        enabled: Boolean(user['2fa']),
        activeSecretFingerprint: await secretFingerprint(user['2fa']),
      };
    }

    assertChallengeOwner(challenge, user, sessionHash);

    if (challenge.status === 'pending' && isChallengeExpired(challenge, now())) {
      await challenges.update(
        challenge.challengeId,
        { status: 'expired', error: 'expired' },
        { status: 'pending' },
      );
      challenge.status = 'expired';
    }

    if (challenge.status === 'consuming') {
      const result = await commitChallenge(challenge);
      challenge.status = 'committed';

      return { ...(await viewChallenge(challenge, result.account)), recovered: true };
    }

    return viewChallenge(
      challenge,
      await loadAccount(user.objectId),
      challenge.status === 'pending',
    );
  };

  return {
    async resolveSession(input: { token?: string }, ctx: WalineContext) {
      if (!input.token) return;
      requiredString(input.token, 'token');

      const tokenService = requiredCapability(services.token, 'token');
      let id: string;

      try {
        id = requiredString(await tokenService.verify(input.token), 'tokenSubject');
      } catch {
        return;
      }

      const [account] = await models.Users.select(
        {
          objectId: id,
          type: ['!=', 'banned'],
        },
        {
          field: [
            'id',
            'email',
            'url',
            'display_name',
            'type',
            'avatar',
            '2fa',
            'label',
            ...(ctx.state.oauthServices?.map(({ name }) => name) ?? []),
          ],
        },
      );

      if (!account) return;

      return { ...account, avatar: await avatar(account), token: input.token };
    },

    async login(input: { email: string; password: string; code?: string }, _ctx: WalineContext) {
      const email = emailString(input.email);
      requiredString(input.password, 'password');
      optionalString(input.code, 'code');
      const passwordService = requiredCapability(services.password, 'password');
      const tokenService = requiredCapability(services.token, 'token');
      const [account] = await models.Users.select({ email });

      if (
        !account ||
        account.type.startsWith('verify:') ||
        account.type === 'banned' ||
        !account.password ||
        !(await passwordService.verify(input.password, account.password))
      ) {
        throw new WalineError('LOGIN_FAILED', 400);
      }

      if (account['2fa']) {
        const twoFactor = requiredCapability(services.twoFactor, 'twoFactor');
        if (!input.code || !(await twoFactor.verify(account['2fa'], input.code))) {
          throw new WalineError('TWO_FACTOR_AUTH_ERROR', 400);
        }
      }

      if (passwordService.upgrade) {
        try {
          const password = await passwordService.upgrade(input.password, account.password);
          if (password) {
            await models.Users.update(
              { password },
              { objectId: account.objectId, password: account.password },
            );
          }
        } catch {
          logger.warn('Unable to upgrade password hash after login');
        }
      }

      return {
        ...account,
        password: undefined,
        avatar: await avatar(account),
        token: await tokenService.sign(account.objectId),
      };
    },

    async getTwoFactorStatus(input: { email?: string }, ctx: WalineContext) {
      if (!currentUser(ctx) && !input.email) unauthorized();

      const email = requiredString(input.email ?? currentUser(ctx)?.email, 'email');
      const [account] = await models.Users.select({ email });

      return { enable: Boolean(account?.['2fa']) };
    },

    async startTwoFactorChallenge(input: { operation?: unknown }, ctx: WalineContext) {
      const user = requireUser(ctx);
      const operation = validateOperation(input?.operation);
      const twoFactor = requiredCapability(services.twoFactor, 'twoFactor');
      const account = await loadAccount(user.objectId);
      const activeSecret = typeof account?.['2fa'] === 'string' ? account['2fa'] : undefined;

      if (!challengeStateForOperation(operation, activeSecret, activeSecret)) {
        throw new WalineError(
          operation === 'enable' ? 'TWO_FACTOR_ALREADY_ENABLED' : 'TWO_FACTOR_NOT_ENABLED',
          409,
        );
      }

      const sessionHash = await sessionHashFor(ctx, user);
      await challenges.supersedePendingForSession(normalizeId(user.objectId), sessionHash, now());

      const generated = operation === 'disable' ? undefined : await twoFactor.create(user.objectId);
      const createdAt = now();
      const challenge: TwoFactorChallengeRecord = {
        challengeId: createChallengeId(),
        userId: normalizeId(user.objectId),
        sessionHash,
        operation,
        status: 'pending',
        secret: generated?.secret,
        otpauthUrl: generated?.otpauth_url,
        previousSecret: activeSecret,
        attempts: 0,
        createdAt,
        expiresAt: new Date(createdAt.getTime() + TWO_FACTOR_CHALLENGE_TTL_MS),
      };

      const saved = await challenges.add(challenge);

      return viewChallenge(saved, account, true);
    },

    async getTwoFactorChallenge(input: { challengeId?: string }, ctx: WalineContext) {
      return recoverChallenge(input ?? {}, ctx);
    },

    async recoverTwoFactorChallenge(input: { challengeId?: string }, ctx: WalineContext) {
      return recoverChallenge(input ?? {}, ctx);
    },

    async cancelTwoFactorChallenge(input: { challengeId?: string }, ctx: WalineContext) {
      const user = requireUser(ctx);
      const challengeId = requiredString(input?.challengeId, 'challengeId');
      const sessionHash = await sessionHashFor(ctx, user);
      const challenge = assertChallengeOwner(
        await challenges.getByChallengeId(challengeId),
        user,
        sessionHash,
      );

      if (challenge.status === 'committed') {
        throw new WalineError('TWO_FACTOR_CHALLENGE_CONSUMED', 409);
      }

      if (challenge.status === 'consuming') {
        throw new WalineError('TWO_FACTOR_CHALLENGE_IN_PROGRESS', 409);
      }

      if (challenge.status === 'pending') {
        const updated = await challenges.update(
          challenge.challengeId,
          { status: 'canceled', canceledAt: now() },
          { status: 'pending' },
        );

        if (updated.length === 0) {
          return viewChallenge(challenge, await loadAccount(user.objectId));
        }

        challenge.status = 'canceled';
      }

      return viewChallenge(challenge, await loadAccount(user.objectId));
    },

    async confirmTwoFactorChallenge(
      input: { challengeId?: string; code?: string; operation?: string },
      ctx: WalineContext,
    ) {
      const user = requireUser(ctx);
      const challengeId = requiredString(input?.challengeId, 'challengeId');
      const code = requiredString(input?.code, 'code');
      if (!/^\d{6}$/u.test(code)) badRequest({ field: 'code', rule: 'sixDigits' });
      if (input.operation !== undefined) validateOperation(input.operation);

      const sessionHash = await sessionHashFor(ctx, user);
      const challenge = assertChallengeOwner(
        await challenges.getByChallengeId(challengeId),
        user,
        sessionHash,
      );

      if (input.operation && input.operation !== challenge.operation) {
        badRequest({ field: 'operation', rule: 'challengeOperationMismatch' });
      }

      if (challenge.status === 'committed') {
        throw new WalineError('TWO_FACTOR_CHALLENGE_CONSUMED', 409);
      }

      if (challenge.status === 'canceled' || challenge.status === 'superseded') {
        throw new WalineError('TWO_FACTOR_CHALLENGE_CANCELED', 409);
      }

      if (challenge.status === 'expired') {
        throw new WalineError('TWO_FACTOR_CHALLENGE_EXPIRED', 409);
      }

      if (challenge.status === 'locked') {
        throw new WalineError('TWO_FACTOR_CHALLENGE_LOCKED', 429);
      }

      if (challenge.status === 'conflict') {
        throw new WalineError('TWO_FACTOR_STATE_CHANGED', 409);
      }

      if (challenge.status === 'consuming') {
        return recoverChallenge({ challengeId }, ctx);
      }

      if (isChallengeExpired(challenge, now())) {
        await challenges.update(
          challenge.challengeId,
          { status: 'expired', error: 'expired' },
          { status: 'pending' },
        );
        throw new WalineError('TWO_FACTOR_CHALLENGE_EXPIRED', 409);
      }

      const account = await loadAccount(user.objectId);
      const activeSecret = typeof account?.['2fa'] === 'string' ? account['2fa'] : undefined;

      if (
        !challengeStateForOperation(challenge.operation, activeSecret, challenge.previousSecret)
      ) {
        await challenges.update(
          challenge.challengeId,
          { status: 'conflict', error: 'operation_state_changed' },
          { status: 'pending' },
        );
        throw new WalineError('TWO_FACTOR_STATE_CHANGED', 409);
      }

      const proofSecret = challenge.operation === 'disable' ? activeSecret : challenge.secret;
      if (!proofSecret) {
        throw new WalineError('TWO_FACTOR_CHALLENGE_INVALID', 500);
      }

      const twoFactor = requiredCapability(services.twoFactor, 'twoFactor');
      if (!(await twoFactor.verify(proofSecret, code))) {
        await recordFailure(challenge);
        throw new WalineError('TWO_FACTOR_AUTH_ERROR', 400, 'TWO_FACTOR_AUTH_ERROR_DETAIL');
      }

      const claimed = await challenges.update(
        challenge.challengeId,
        {
          status: 'consuming',
          claimedAt: now(),
          attempts: challenge.attempts ?? 0,
          error: undefined,
        },
        { status: 'pending' },
      );

      if (claimed.length === 0) {
        const current = await challenges.getByChallengeId(challenge.challengeId);
        if (current?.status === 'committed') {
          throw new WalineError('TWO_FACTOR_CHALLENGE_CONSUMED', 409);
        }
        throw new WalineError('TWO_FACTOR_CHALLENGE_NOT_ACTIVE', 409);
      }

      challenge.status = 'consuming';
      const result = await commitChallenge(challenge);
      challenge.status = 'committed';

      return {
        ...(await viewChallenge(challenge, result.account)),
        confirmed: true,
        switched: result.applied,
      };
    },

    // Compatibility path for clients that still post the generated secret with a code.
    // The secret must match a challenge created for this session; the challenge state
    // machine remains the only thing that can commit a change.
    async enableTwoFactor(input: { secret?: string; code?: string }, ctx: WalineContext) {
      const user = requireUser(ctx);
      const secret = requiredString(input?.secret, 'secret');
      const code = requiredString(input?.code, 'code');
      if (!/^\d{6}$/u.test(code)) badRequest({ field: 'code', rule: 'sixDigits' });

      const sessionHash = await sessionHashFor(ctx, user);
      const challenge = await challenges.getLatestForSecret(
        normalizeId(user.objectId),
        sessionHash,
        secret,
      );

      if (!challenge) {
        throw new WalineError('TWO_FACTOR_CHALLENGE_REQUIRED', 400);
      }

      return this.confirmTwoFactorChallenge(
        { challengeId: challenge.challengeId, code, operation: challenge.operation },
        ctx,
      );
    },

    async requestPasswordReset(input: { email: string }, _ctx: WalineContext) {
      let baseUrl: URL;
      try {
        baseUrl = new URL(config.serverUrl ?? '');
        if (
          !['http:', 'https:'].includes(baseUrl.protocol) ||
          baseUrl.username ||
          baseUrl.password
        ) {
          throw new Error('Invalid canonical URL');
        }
      } catch {
        throw new WalineError('SERVER_URL_REQUIRED', 400);
      }
      baseUrl.search = '';
      baseUrl.hash = '';
      const [account] = await models.Users.select({
        email: requiredString(input.email, 'email'),
      });

      if (!account) throw new WalineError('USER_NOT_EXIST', 400);

      const notification = requiredCapability(services.notification, 'notification');
      const reset = requiredCapability(
        notification.passwordReset?.bind(notification),
        'notification.passwordReset',
      );
      const tokenService = requiredCapability(services.token, 'token');
      const profileUrl = `${baseUrl.href.replace(/\/$/u, '')}/ui/profile?token=${encodeURIComponent(await tokenService.sign(account.objectId))}`;

      await reset(account, profileUrl);
    },
  };
};
