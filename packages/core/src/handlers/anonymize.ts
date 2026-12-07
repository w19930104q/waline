import { WalineError } from '../error.js';
import type {
  AnonymizationJob,
  AnonymizationJobProgress,
  AnonymizationJobStore,
  AnonymizationPreview,
  WalineComment,
  WalineContext,
  WalineUser,
  Where,
} from '../types.js';
import { requireAdmin } from '../utils/auth.js';
import type { CoreRuntime } from '../utils/runtime.js';
import { positiveInt, requiredString } from '../utils/validation.js';

export const ANONYMIZED_USER_TYPE = 'anonymized';
export const ANONYMOUS_NICKNAME_PREFIX = '匿名用户';

export const anonymousNickname = (userId: string | number): string =>
  `${ANONYMOUS_NICKNAME_PREFIX} #${userId}`;

const ACCOUNT_PII_FIELDS = [
  'display_name',
  'email',
  'password',
  'url',
  'avatar',
  'label',
  '2fa',
  'github',
  'twitter',
  'facebook',
  'google',
  'weibo',
  'qq',
  'oidc',
  'huawei',
] as const;

const COMMENT_PROFILE_FIELDS = ['mail', 'nick', 'link'] as const;
const COMMENT_AUDIT_FIELDS = ['ip', 'ua'] as const;

const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export class MemoryAnonymizationJobStore implements AnonymizationJobStore {
  private readonly jobs = new Map<string, AnonymizationJob>();

  async create(job: AnonymizationJob): Promise<AnonymizationJob> {
    const saved = cloneJson(job);
    this.jobs.set(saved.id, saved);

    return cloneJson(saved);
  }

  async get(id: string): Promise<AnonymizationJob | undefined> {
    const job = this.jobs.get(id);

    return job ? cloneJson(job) : undefined;
  }

  async update(id: string, patch: Partial<AnonymizationJob>): Promise<AnonymizationJob> {
    const current = this.jobs.get(id);
    if (!current) throw new WalineError('ANONYMIZATION_JOB_NOT_FOUND', 404);

    const next = { ...current, ...cloneJson(patch), id };
    this.jobs.set(id, next);

    return cloneJson(next);
  }

  async findLatestByUser(userId: string | number): Promise<AnonymizationJob | undefined> {
    const jobs = [...this.jobs.values()]
      .filter((job) => String(job.userId) === String(userId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return jobs[0] ? cloneJson(jobs[0]) : undefined;
  }
}

export interface PreviewInput {
  userId: string | number;
  preserveAuditMetadata?: boolean;
  redactContent?: boolean;
}

export interface CreateJobInput extends PreviewInput {
  batchSize?: number;
  forceNew?: boolean;
}

export interface JobInput {
  jobId: string;
  batchSize?: number;
}

const progressFor = (
  job: Pick<
    AnonymizationJob,
    | 'accountCompleted'
    | 'auditCompleted'
    | 'cursor'
    | 'candidateIds'
    | 'status'
    | 'phase'
    | 'mentionIds'
    | 'mentionCursor'
  >,
): AnonymizationJobProgress => {
  const mentionTotal = job.mentionIds?.length ?? 0;
  const mentionDone = job.mentionCursor ?? 0;
  const totalUnits = 1 + job.candidateIds.length + mentionTotal + 1;
  const processedUnits =
    (job.accountCompleted ? 1 : 0) + job.cursor + mentionDone + (job.auditCompleted ? 1 : 0);

  return {
    processed: Math.min(processedUnits, totalUnits),
    total: totalUnits,
    percent:
      job.status === 'completed'
        ? 100
        : Math.min(99, Math.round((processedUnits / totalUnits) * 100)),
    phase: job.phase,
  };
};

const withProgress = (job: AnonymizationJob | undefined): AnonymizationJob | undefined =>
  job ? { ...job, progress: progressFor(job) } : undefined;

const redactJobForStorage = (job: AnonymizationJob): AnonymizationJob => ({
  ...job,
  preview: {
    ...job.preview,
    target: {
      ...job.preview.target,
      displayName: undefined,
      email: '',
      label: '',
    },
  },
});

const candidateWhere = (target: WalineUser): Where<WalineComment> => {
  if (!target.email) {
    return { user_id: target.objectId };
  }

  return {
    _complex: {
      _logic: 'or',
      user_id: target.objectId,
      mail: target.email,
    },
  };
};

export const createAnonymizeHandler = (runtime: CoreRuntime) => {
  const { models, now, random, logger } = runtime;
  const jobs: AnonymizationJobStore =
    runtime.anonymizationJobs ?? new MemoryAnonymizationJobStore();

  const timestamp = (): string => now().toISOString();
  const createJobId = (): string =>
    `an-${now().getTime().toString(36)}-${Math.floor(random() * 1e12).toString(36)}`;

  const getTarget = async (userIdInput: string | number) => {
    let userId: string;
    if (typeof userIdInput === 'number' && Number.isSafeInteger(userIdInput) && userIdInput > 0) {
      userId = String(userIdInput);
    } else {
      userId = requiredString(userIdInput, 'userId');
    }

    const [target] = await models.Users.select({ objectId: userId });

    if (!target) throw new WalineError('USER_NOT_EXIST', 400, 'USER_NOT_EXIST');

    return { userId, target };
  };

  const assertTargetAllowed = (operator: WalineUser, target: WalineUser): void => {
    if (String(operator.objectId) === String(target.objectId)) {
      throw new WalineError('ANONYMIZE_SELF_FORBIDDEN', 403);
    }

    if (target.type === 'administrator') {
      throw new WalineError('ANONYMIZE_ADMIN_FORBIDDEN', 403);
    }
  };

  const buildMentionPatterns = (
    target: WalineUser,
    anonymousName: string,
  ): { from: string; to: string }[] => {
    const patterns: { from: string; to: string }[] = [];

    if (target.email) patterns.push({ from: target.email, to: '[邮箱已匿名]' });
    if (target.display_name && target.display_name !== ANONYMOUS_NICKNAME_PREFIX) {
      patterns.push({ from: target.display_name, to: anonymousName });
    }
    if (target.url) patterns.push({ from: target.url, to: '#' });

    return patterns;
  };

  const findCrossCommentMentionIds = async (
    patterns: { from: string; to: string }[],
    candidateIds: (string | number)[],
  ): Promise<(string | number)[]> => {
    const candidateSet = new Set(candidateIds.map(String));
    const idSet = new Set<string | number>();
    const rowsByPattern = await Promise.all(
      patterns.map((pattern) =>
        models.Comment.select({
          comment: ['LIKE', `%${pattern.from}%`],
        }),
      ),
    );

    for (const rows of rowsByPattern) {
      for (const row of rows) {
        if (!candidateSet.has(String(row.objectId))) idSet.add(row.objectId);
      }
    }

    return [...idSet];
  };

  const buildPreview = async (
    userId: string | number,
    target: WalineUser,
    preserveAuditMetadata: boolean,
    redactContent: boolean,
  ): Promise<AnonymizationPreview> => {
    const rows = await models.Comment.select(candidateWhere(target));
    const anonymousName = anonymousNickname(target.objectId);
    const statuses = { approved: 0, waiting: 0, spam: 0, other: 0 };
    const urls = new Set<string>();
    let linkedByUserId = 0;
    let matchedByEmail = 0;
    let contentPiiMatches = 0;
    let staleProfileRows = 0;

    for (const row of rows) {
      if (row.status === 'approved') statuses.approved += 1;
      else if (row.status === 'waiting') statuses.waiting += 1;
      else if (row.status === 'spam') statuses.spam += 1;
      else statuses.other += 1;

      if (row.url) urls.add(row.url);
      if (String(row.user_id ?? '') === String(target.objectId)) linkedByUserId += 1;
      if (target.email && row.mail === target.email) matchedByEmail += 1;

      if (row.mail || row.link || (typeof row.nick === 'string' && row.nick !== anonymousName)) {
        staleProfileRows += 1;
      }

      const content = String(row.comment ?? '');
      if (target.email && content.includes(target.email)) contentPiiMatches += 1;
      if (
        target.display_name &&
        target.display_name !== ANONYMOUS_NICKNAME_PREFIX &&
        content.includes(target.display_name)
      ) {
        contentPiiMatches += 1;
      }
    }

    const accountPiiRemaining = ACCOUNT_PII_FIELDS.some((field) => {
      const value = target[field];
      return value !== undefined && value !== null && value !== '';
    });
    const commentsAnonymized = rows.every(
      (row) => !row.mail && !row.link && (!row.nick || row.nick === anonymousName),
    );
    const alreadyAnonymized =
      target.type === ANONYMIZED_USER_TYPE && !accountPiiRemaining && commentsAnonymized;
    const warnings: string[] = [];
    const mentionPatterns = buildMentionPatterns(target, anonymousName);
    const mentionIds = await findCrossCommentMentionIds(
      mentionPatterns,
      rows.map((row) => row.objectId),
    );

    if (contentPiiMatches > 0) {
      warnings.push(
        redactContent
          ? 'Comment bodies contain the original email or nickname; matching strings will be replaced while the surrounding discussion is preserved.'
          : 'Comment bodies contain the original email or nickname. Discussion text is preserved; enable content redaction to replace those strings.',
      );
    }
    if (!preserveAuditMetadata) {
      warnings.push('IP addresses and user agents will also be cleared from comments.');
    }
    if (target.type === 'banned') {
      warnings.push(
        'The account is already disabled. This operation anonymizes data and does not change the ban workflow.',
      );
    }

    return {
      userId: target.objectId,
      anonymousName,
      target: {
        objectId: target.objectId,
        displayName: target.display_name,
        email: target.email,
        type: target.type,
        label: target.label,
        hasAvatar: Boolean(target.avatar),
      },
      candidateIds: rows.map((row) => row.objectId),
      candidates: {
        total: rows.length,
        linkedByUserId,
        matchedByEmail,
        statuses,
        urls: [...urls].sort(),
        contentPiiMatches,
        staleProfileRows,
        crossCommentMentions: mentionIds.length,
      },
      mentionIds,
      willClear: {
        account: [...ACCOUNT_PII_FIELDS],
        comments: [
          ...COMMENT_PROFILE_FIELDS,
          ...(preserveAuditMetadata ? [] : COMMENT_AUDIT_FIELDS),
        ],
        ...(redactContent
          ? { commentBodyPii: ['original email', 'display nickname', 'profile URL'] }
          : {}),
        derivedDisplays: [
          'Contribution ranking nickname, homepage and avatar',
          'Public comment author signature and avatar',
          'Moderation comment author fields',
          'RSS and recent-comment fallback author values',
        ],
      },
      preserved: [
        'Comment text and moderation status',
        'Comment IDs and pid/rid discussion references',
        'Article URL, likes, sticky state and timestamps',
        'Administrator, timestamp, counts and checkpoint audit record',
        ...(preserveAuditMetadata
          ? ['IP address and user agent for restricted moderation audit']
          : []),
      ],
      preserveAuditMetadata,
      redactContent,
      alreadyAnonymized,
      warnings,
    };
  };

  const persist = async (job: AnonymizationJob): Promise<AnonymizationJob> => {
    job.progress = progressFor(job);
    job.updatedAt = timestamp();

    return jobs.update(job.id, job);
  };

  const cleanAccount = async (job: AnonymizationJob): Promise<void> => {
    await models.Users.update(
      {
        display_name: job.preview.anonymousName,
        email: '',
        password: '',
        url: '',
        avatar: '',
        label: '',
        type: ANONYMIZED_USER_TYPE,
        '2fa': '',
        github: '',
        twitter: '',
        facebook: '',
        google: '',
        weibo: '',
        qq: '',
        oidc: '',
        huawei: '',
        updatedAt: now(),
      },
      { objectId: String(job.userId) },
    );
  };

  const cleanCommentBatch = async (
    job: AnonymizationJob,
    ids: (string | number)[],
  ): Promise<number> => {
    let redactedContentCount = 0;

    for (const id of ids) {
      const data: Partial<WalineComment> = {
        mail: '',
        nick: job.preview.anonymousName,
        link: '',
        updatedAt: now(),
      };

      if (!job.preserveAuditMetadata) {
        data.ip = '';
        data.ua = '';
      }

      if (job.redactContent) {
        const [row] = await models.Comment.select({ objectId: id });
        let content = typeof row?.comment === 'string' ? row.comment : '';
        let contentChanged = false;
        const replacements: [string, string][] = [];

        if (row?.mail) replacements.push([row.mail, '[邮箱已匿名]']);
        if (row?.nick && row.nick !== job.preview.anonymousName) {
          replacements.push([row.nick, job.preview.anonymousName]);
        }
        if (row?.link) replacements.push([row.link, '#']);

        for (const [from, to] of replacements) {
          if (from && content.includes(from)) {
            content = content.split(from).join(to);
            contentChanged = true;
          }
        }

        if (contentChanged) {
          data.comment = content;
          redactedContentCount += 1;
        }
      }

      await models.Comment.update(data, { objectId: id });
    }

    return redactedContentCount;
  };

  const redactMentionBatch = async (
    job: AnonymizationJob,
    ids: (string | number)[],
  ): Promise<number> => {
    let changedCount = 0;

    for (const id of ids) {
      const [row] = await models.Comment.select({ objectId: id });
      let content = typeof row?.comment === 'string' ? row.comment : '';
      let changed = false;

      for (const pattern of job.mentionPatterns ?? []) {
        if (pattern.from && content.includes(pattern.from)) {
          content = content.split(pattern.from).join(pattern.to);
          changed = true;
        }
      }

      if (changed) {
        await models.Comment.update({ comment: content, updatedAt: now() }, { objectId: id });
        changedCount += 1;
      }
    }

    return changedCount;
  };

  return {
    async preview(input: PreviewInput, ctx: WalineContext): Promise<AnonymizationPreview> {
      requireAdmin(ctx);
      const { target } = await getTarget(input.userId);
      const preserveAuditMetadata = input.preserveAuditMetadata !== false;
      const redactContent = input.redactContent !== false;

      return buildPreview(input.userId, target, preserveAuditMetadata, redactContent);
    },

    async createJob(input: CreateJobInput, ctx: WalineContext): Promise<AnonymizationJob> {
      const operator = requireAdmin(ctx);
      const { target } = await getTarget(input.userId);
      assertTargetAllowed(operator, target);

      const batchSize = positiveInt(input.batchSize ?? 5, 5, 100);
      const preserveAuditMetadata = input.preserveAuditMetadata !== false;
      const redactContent = input.redactContent !== false;
      const preview = await buildPreview(
        input.userId,
        target,
        preserveAuditMetadata,
        redactContent,
      );
      const latest = await jobs.findLatestByUser?.(target.objectId);

      if (latest && input.forceNew !== true) {
        return withProgress(latest) as AnonymizationJob;
      }

      const createdAt = timestamp();
      const job: AnonymizationJob = {
        id: createJobId(),
        userId: target.objectId,
        operatorId: operator.objectId,
        status: 'pending',
        phase: 'account',
        batchSize,
        preserveAuditMetadata,
        redactContent,
        candidateIds: preview.candidateIds,
        cursor: 0,
        mentionIds: preview.mentionIds,
        mentionCursor: 0,
        mentionPatterns: buildMentionPatterns(target, preview.anonymousName),
        accountCompleted: false,
        auditCompleted: false,
        clearedComments: 0,
        counts: {
          comments: preview.candidates.total,
          accountFields: ACCOUNT_PII_FIELDS.length,
          clearedComments: 0,
          contentRedactedComments: 0,
        },
        preview,
        progress: progressFor({
          accountCompleted: false,
          auditCompleted: false,
          cursor: 0,
          candidateIds: preview.candidateIds,
          mentionIds: preview.mentionIds,
          mentionCursor: 0,
          status: 'pending',
          phase: 'account',
        }),
        createdAt,
        updatedAt: createdAt,
      };

      await jobs.create(redactJobForStorage(job));
      logger.info(`Anonymization job ${job.id} created for user ${target.objectId}`);

      return withProgress(job) as AnonymizationJob;
    },

    async getJob(input: JobInput, ctx: WalineContext): Promise<AnonymizationJob> {
      requireAdmin(ctx);
      const jobId = requiredString(input.jobId, 'jobId');
      const job = await jobs.get(jobId);

      if (!job) throw new WalineError('ANONYMIZATION_JOB_NOT_FOUND', 404);

      return withProgress(job) as AnonymizationJob;
    },

    async getJobByUser(
      input: { userId: string | number },
      ctx: WalineContext,
    ): Promise<AnonymizationJob | undefined> {
      requireAdmin(ctx);
      const userId =
        typeof input.userId === 'number'
          ? String(input.userId)
          : requiredString(input.userId, 'userId');

      return withProgress(await jobs.findLatestByUser?.(userId));
    },

    async stepJob(input: JobInput, ctx: WalineContext): Promise<AnonymizationJob> {
      requireAdmin(ctx);
      const jobId = requiredString(input.jobId, 'jobId');
      const current = await jobs.get(jobId);

      if (!current) throw new WalineError('ANONYMIZATION_JOB_NOT_FOUND', 404);
      if (current.status === 'completed') return withProgress(current) as AnonymizationJob;

      const batchSize = positiveInt(input.batchSize ?? current.batchSize, current.batchSize, 100);
      const job: AnonymizationJob = {
        ...current,
        status: 'running',
        error: undefined,
        startedAt: current.startedAt ?? timestamp(),
      };

      await jobs.update(job.id, { status: 'running', error: undefined, startedAt: job.startedAt });

      try {
        if (!job.accountCompleted) {
          await cleanAccount(job);
          job.accountCompleted = true;
          job.phase =
            job.candidateIds.length > 0
              ? 'comments'
              : job.mentionIds.length > 0
                ? 'mentions'
                : 'audit';
          job.status = 'paused';
          await persist(job);
          logger.info(`Anonymization job ${job.id}: account profile cleared`);

          return withProgress(job) as AnonymizationJob;
        }

        if (job.cursor < job.candidateIds.length) {
          const end = Math.min(job.cursor + batchSize, job.candidateIds.length);
          const ids = job.candidateIds.slice(job.cursor, end);

          const redactedContentCount = await cleanCommentBatch(job, ids);
          job.cursor = end;
          job.clearedComments = end;
          job.counts.clearedComments = end;
          job.counts.contentRedactedComments += redactedContentCount;
          job.phase =
            end >= job.candidateIds.length
              ? job.mentionIds.length > 0
                ? 'mentions'
                : 'audit'
              : 'comments';
          job.status = 'paused';
          await persist(job);
          logger.info(
            `Anonymization job ${job.id}: ${end}/${job.candidateIds.length} comments checkpointed`,
          );

          return withProgress(job) as AnonymizationJob;
        }

        if (job.mentionCursor < job.mentionIds.length) {
          const end = Math.min(job.mentionCursor + batchSize, job.mentionIds.length);
          const ids = job.mentionIds.slice(job.mentionCursor, end);
          const redactedMentionCount = await redactMentionBatch(job, ids);

          job.mentionCursor = end;
          job.counts.contentRedactedComments += redactedMentionCount;
          job.phase = end >= job.mentionIds.length ? 'audit' : 'mentions';
          job.status = 'paused';
          await persist(job);
          logger.info(
            `Anonymization job ${job.id}: ${end}/${job.mentionIds.length} cross-comment mentions checkpointed`,
          );

          return withProgress(job) as AnonymizationJob;
        }

        job.auditCompleted = true;
        job.phase = 'done';
        job.status = 'completed';
        job.completedAt = timestamp();
        job.counts.clearedComments = job.cursor;
        job.mentionPatterns = [];
        await persist(job);
        logger.info(`Anonymization job ${job.id} completed`);

        return withProgress(job) as AnonymizationJob;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await jobs.update(job.id, {
          status: 'failed',
          error: message,
          updatedAt: timestamp(),
        });
        logger.error(`Anonymization job ${job.id} failed: ${message}`);

        throw err;
      }
    },

    async runJob(
      input: CreateJobInput & { jobId?: string; maxSteps?: number },
      ctx: WalineContext,
    ): Promise<AnonymizationJob> {
      let job = input.jobId
        ? await this.getJob({ jobId: input.jobId }, ctx)
        : await this.createJob(input, ctx);
      const maxSteps = positiveInt(
        input.maxSteps ?? Number.MAX_SAFE_INTEGER,
        1,
        Number.MAX_SAFE_INTEGER,
      );

      for (
        let step = 0;
        step < maxSteps && job.status !== 'completed' && job.status !== 'failed';
        step += 1
      ) {
        job = await this.stepJob({ jobId: job.id, batchSize: input.batchSize }, ctx);
      }

      return job;
    },
  };
};

export type AnonymizeHandler = ReturnType<typeof createAnonymizeHandler>;
