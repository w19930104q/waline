import type {
  TwoFactorChallengeRecord,
  TwoFactorChallengeView,
  WalineContext,
  WalineModel,
  WalineModels,
  WalineUser,
} from '../types.js';

export const TWO_FACTOR_CHALLENGE_TTL_MS = 10 * 60 * 1000;
export const TWO_FACTOR_MAX_ATTEMPTS = 10;

export const sha256Hex = async (value: string): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

export const createChallengeId = (): string => globalThis.crypto.randomUUID();

export const normalizeId: (value: string | number) => string = String;

const serializeDates = <T extends object>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      item instanceof Date ? item.toISOString().replace('T', ' ').replace('Z', '') : item,
    ]),
  ) as T;

export const parseStoredDate = (value: Date | string | undefined): Date | undefined => {
  if (!value) return undefined;
  if (value instanceof Date) return value;

  // SQL adapters store the UTC wall-clock value produced by serializeDates.
  // Do not let the server's local timezone reinterpret that value.
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(value)) {
    return new Date(`${value.replace(' ', 'T')}Z`);
  }

  return new Date(value);
};

export const secretFingerprint = async (secret?: string): Promise<string | undefined> =>
  secret ? (await sha256Hex(secret)).slice(0, 16) : undefined;

export const getSessionKey = async (ctx: WalineContext, user: WalineUser): Promise<string> => {
  const authorization =
    typeof ctx.headers.authorization === 'string' ? ctx.headers.authorization : '';
  const token = ctx.state.token ?? ctx.state.sessionId ?? authorization.replace(/^Bearer\s+/iu, '');

  if (!token) {
    throw new Error('TWO_FACTOR_SESSION_REQUIRED');
  }

  return sha256Hex(`${user.objectId}:${token}`);
};

export const getChallengeModel = (
  models: WalineModels,
): WalineModel<TwoFactorChallengeRecord> | undefined =>
  models.TwoFactorChallenge ??
  (models.get?.('TwoFactorChallenge') as WalineModel<TwoFactorChallengeRecord> | undefined);

export const isChallengeExpired = (challenge: TwoFactorChallengeRecord, now: Date): boolean =>
  (parseStoredDate(challenge.expiresAt)?.getTime() ?? Number.POSITIVE_INFINITY) <= now.getTime();

export const challengeToView = async (
  challenge: TwoFactorChallengeRecord,
  activeSecret: string | undefined,
  options: { includeSecret?: boolean } = {},
): Promise<TwoFactorChallengeView> => ({
  challengeId: challenge.challengeId,
  operation: challenge.operation,
  status: challenge.status,
  expiresAt: parseStoredDate(challenge.expiresAt)?.toISOString(),
  attempts: challenge.attempts ?? 0,
  enabled: Boolean(activeSecret),
  activeSecretFingerprint: await secretFingerprint(activeSecret),
  previousSecretFingerprint: await secretFingerprint(challenge.previousSecret),
  pendingSecretFingerprint: await secretFingerprint(challenge.secret),
  secret: options.includeSecret && challenge.status === 'pending' ? challenge.secret : undefined,
  otpauth_url:
    options.includeSecret && challenge.status === 'pending' ? challenge.otpauthUrl : undefined,
});

export const challengeStateForOperation = (
  operation: TwoFactorChallengeRecord['operation'],
  activeSecret: string | undefined,
  previousSecret?: string,
): boolean => {
  if (operation === 'enable') return !activeSecret;
  if (operation === 'replace') return Boolean(activeSecret) && activeSecret === previousSecret;
  return Boolean(activeSecret) && activeSecret === previousSecret;
};

export interface ChallengeStore {
  getByChallengeId: (challengeId: string) => Promise<TwoFactorChallengeRecord | undefined>;
  getLatestForSession: (
    userId: string,
    sessionHash: string,
  ) => Promise<TwoFactorChallengeRecord | undefined>;
  getLatestForSecret: (
    userId: string,
    sessionHash: string,
    secret: string,
  ) => Promise<TwoFactorChallengeRecord | undefined>;
  add: (challenge: TwoFactorChallengeRecord) => Promise<TwoFactorChallengeRecord>;
  update: (
    challengeId: string,
    data: Partial<TwoFactorChallengeRecord>,
    where?: Partial<TwoFactorChallengeRecord>,
  ) => Promise<TwoFactorChallengeRecord[]>;
  supersedePendingForSession(userId: string, sessionHash: string, now: Date): Promise<void>;
}

class MemoryChallengeStore implements ChallengeStore {
  private readonly rows = new Map<string, TwoFactorChallengeRecord>();

  async getByChallengeId(challengeId: string) {
    await Promise.resolve();
    return this.rows.get(challengeId);
  }

  async getLatestForSession(userId: string, sessionHash: string) {
    await Promise.resolve();
    return [...this.rows.values()]
      .filter((item) => item.userId === userId && item.sessionHash === sessionHash)
      .sort(
        (a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime(),
      )[0];
  }

  async getLatestForSecret(userId: string, sessionHash: string, secret: string) {
    await Promise.resolve();
    return [...this.rows.values()]
      .filter(
        (item) =>
          item.userId === userId && item.sessionHash === sessionHash && item.secret === secret,
      )
      .sort(
        (a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime(),
      )[0];
  }

  async add(challenge: TwoFactorChallengeRecord) {
    await Promise.resolve();
    this.rows.set(challenge.challengeId, challenge);
    return challenge;
  }

  async update(
    challengeId: string,
    data: Partial<TwoFactorChallengeRecord>,
    where: Partial<TwoFactorChallengeRecord> = {},
  ) {
    await Promise.resolve();
    const current = this.rows.get(challengeId);
    if (!current) {
      return [];
    }
    const matches = Object.entries(where).every(([key, expected]) => {
      if (expected === undefined) {
        return current[key as keyof TwoFactorChallengeRecord] === undefined;
      }
      return current[key as keyof TwoFactorChallengeRecord] === expected;
    });
    if (!matches) {
      return [];
    }
    Object.assign(current, data);
    return [current];
  }

  async supersedePendingForSession(userId: string, sessionHash: string, now: Date) {
    await Promise.resolve();
    for (const challenge of this.rows.values()) {
      if (
        challenge.userId === userId &&
        challenge.sessionHash === sessionHash &&
        challenge.status === 'pending'
      ) {
        challenge.status = 'superseded';
        challenge.canceledAt = now;
      }
    }
  }
}

export const createChallengeStore = (
  model?: WalineModel<TwoFactorChallengeRecord>,
): ChallengeStore => {
  if (!model) return new MemoryChallengeStore();

  return {
    async getByChallengeId(challengeId) {
      return (await model.select({ challengeId }, { limit: 1 }))[0];
    },

    async getLatestForSession(userId, sessionHash) {
      return (await model.select({ userId, sessionHash }, { desc: 'createdAt', limit: 1 }))[0];
    },

    async getLatestForSecret(userId, sessionHash, secret) {
      return (
        await model.select({ userId, sessionHash, secret }, { desc: 'createdAt', limit: 1 })
      )[0];
    },

    async add(challenge) {
      return model.add(serializeDates(challenge));
    },

    async update(challengeId, data, where = {}) {
      return model.update(serializeDates(data), {
        challengeId,
        ...where,
      });
    },

    async supersedePendingForSession(userId, sessionHash, now) {
      await model.update(serializeDates({ status: 'superseded' as const, canceledAt: now }), {
        userId,
        sessionHash,
        status: 'pending',
      });
    },
  };
};
