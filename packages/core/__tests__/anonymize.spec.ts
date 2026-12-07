/* oxlint-disable vitest/expect-expect, vitest/max-expects, vitest/require-mock-type-parameters */
import { describe, expect, it } from 'vitest';

import { createWalineCore, MemoryAnonymizationJobStore } from '../src/index.js';
import type {
  GroupedCount,
  WalineComment,
  WalineContext,
  WalineModel,
  WalineUser,
  WalineCounter,
  Where,
} from '../src/index.js';

type Row = Record<string, any> & { objectId: string | number };

const matches = (row: Row, where: Record<string, any>): boolean => {
  for (const [key, expected] of Object.entries(where)) {
    if (key === '_complex' || key === '_logic') continue;

    const actual = row[key];
    if (Array.isArray(expected)) {
      const [operator, operand] = expected;
      if (operator === 'IN' && !operand.includes(actual)) return false;
      if (operator === 'NOT IN' && operand.includes(actual)) return false;
      if (operator === '!=' && actual === operand) return false;
      if (operator === 'LIKE') {
        const needle = String(operand).replaceAll('%', '');
        if (!String(actual ?? '').includes(needle)) return false;
      }
      continue;
    }

    if (expected !== undefined && actual !== expected) return false;
  }

  const complex = where._complex as (Where<Row> & { _logic?: 'and' | 'or' }) | undefined;
  if (!complex) return true;

  const complexMatches = matches(row, complex as Record<string, any>);
  if (complex._logic !== 'or') return complexMatches;

  return (
    matches(row, { ...where, _complex: undefined }) &&
    (complexMatches ||
      Object.entries(complex).some(
        ([key, value]) => key !== '_logic' && matches(row, { [key]: value }),
      ))
  );
};

class MemoryModel<T extends Row> implements WalineModel<T> {
  rows: T[];

  constructor(rows: T[] = []) {
    this.rows = rows;
  }

  async select(where: Where<T> = {}, options: any = {}): Promise<T[]> {
    let result = this.rows.filter((row) => matches(row, where as Record<string, any>));

    for (const order of options.order ?? []) {
      result.sort((a, b) => {
        const delta =
          a[order.field] > b[order.field] ? 1 : a[order.field] < b[order.field] ? -1 : 0;
        return order.direction === 'desc' ? -delta : delta;
      });
    }

    if (options.desc) {
      result.sort((a, b) => String(b[options.desc]).localeCompare(String(a[options.desc])));
    }

    if (options.limit) {
      result = result.slice(options.offset ?? 0, (options.offset ?? 0) + options.limit);
    }

    return result;
  }

  async count(where: Where<T> = {}, options: any = {}): Promise<number | GroupedCount[]> {
    const rows = this.rows.filter((row) => matches(row, where as Record<string, any>));
    if (!options.group) return rows.length;

    const groups = new Map<string, GroupedCount>();
    for (const row of rows) {
      const key = options.group.map((field: string) => row[field] ?? '').join('|');
      const group = groups.get(key) ?? { count: 0 };
      group.count += 1;
      for (const field of options.group) group[field] = row[field];
      groups.set(key, group);
    }

    return [...groups.values()];
  }

  async add(data: Partial<T>): Promise<T> {
    const row = { objectId: `new-${this.rows.length + 1}`, ...data } as T;
    this.rows.push(row);

    return row;
  }

  async update(data: Partial<T> | ((current: T) => Partial<T>), where: Where<T>): Promise<T[]> {
    const rows = this.rows.filter((row) => matches(row, where as Record<string, any>));
    for (const row of rows) {
      Object.assign(row, typeof data === 'function' ? data(row) : data);
    }

    return rows;
  }

  async delete(where: Where<T>): Promise<void> {
    this.rows = this.rows.filter((row) => !matches(row, where as Record<string, any>));
  }
}

const admin: WalineUser = {
  objectId: 'admin-1',
  email: 'admin@example.com',
  display_name: '站长',
  type: 'administrator',
};

const target: WalineUser = {
  objectId: 'user-42',
  email: 'lin@example.com',
  display_name: '林晚',
  url: 'https://lin.example.com',
  avatar: 'https://cdn.example.com/lin.png',
  label: '早期读者',
  password: 'hash',
  type: 'guest',
  github: 'lin-dev',
};

const other: WalineUser = {
  objectId: 'user-99',
  email: 'other@example.com',
  display_name: '其他人',
  type: 'guest',
};

const commentRows: WalineComment[] = [
  {
    objectId: 'c1',
    user_id: 'user-42',
    mail: 'lin@example.com',
    nick: '林晚',
    link: 'https://lin.example.com',
    comment: '林晚的 root 评论，联系 lin@example.com',
    url: '/posts/alpha',
    pid: 0,
    rid: 0,
    status: 'approved',
    insertedAt: '2026-01-01 10:00:00',
  },
  {
    objectId: 'c2',
    user_id: 'user-42',
    mail: 'lin@example.com',
    nick: '林晚',
    link: 'https://lin.example.com',
    comment: '这是待审核回复',
    url: '/posts/alpha',
    pid: 'c1',
    rid: 'c1',
    status: 'waiting',
    insertedAt: '2026-01-02 10:00:00',
  },
  {
    objectId: 'c3',
    user_id: 'user-99',
    mail: 'other@example.com',
    nick: '其他人',
    link: 'https://other.example.com',
    comment: '另一个人提到林晚的回复',
    url: '/posts/alpha',
    pid: 'c1',
    rid: 'c1',
    status: 'approved',
    insertedAt: '2026-01-03 10:00:00',
  },
  {
    objectId: 'c4',
    user_id: 'user-42',
    mail: 'lin@example.com',
    nick: '林晚',
    link: 'https://lin.example.com',
    comment: '垃圾评论',
    url: '/posts/beta',
    pid: 0,
    rid: 0,
    status: 'spam',
    insertedAt: '2026-01-04 10:00:00',
  },
  {
    objectId: 'c5',
    user_id: undefined,
    mail: 'lin@example.com',
    nick: '林晚',
    link: '',
    comment: '历史匿名表单评论',
    url: '/posts/beta',
    pid: 0,
    rid: 0,
    status: '',
    insertedAt: '2026-01-05 10:00:00',
  },
];

const adminContext: WalineContext = { headers: {}, state: { userInfo: admin } };
const publicContext: WalineContext = { headers: {}, state: {} };

const createCore = (
  store = new MemoryAnonymizationJobStore(),
  sharedModels?: {
    Users: MemoryModel<WalineUser>;
    Comment: MemoryModel<WalineComment>;
    Counter: MemoryModel<WalineCounter>;
  },
) => {
  const Users =
    sharedModels?.Users ??
    new MemoryModel<WalineUser>([admin, target, other].map((user) => ({ ...user })));
  const Comment =
    sharedModels?.Comment ?? new MemoryModel<WalineComment>(commentRows.map((row) => ({ ...row })));
  const Counter = sharedModels?.Counter ?? new MemoryModel<WalineCounter>([]);
  const core = createWalineCore({
    models: { Users, Comment, Counter },
    anonymizationJobs: store,
  });

  return { core, Users, Comment, store };
};

describe('anonymization workflow', () => {
  it('previews all linked and email-matched history without exposing data publicly', async () => {
    const { core } = createCore();

    const preview = await core.anonymize.preview({ userId: 'user-42' }, adminContext);

    expect(preview.candidates.total).toBe(4);
    expect(preview.candidates.linkedByUserId).toBe(3);
    expect(preview.candidates.matchedByEmail).toBe(4);
    expect(preview.candidates.statuses).toStrictEqual({
      approved: 1,
      waiting: 1,
      spam: 1,
      other: 1,
    });
    expect(preview.candidates.urls).toStrictEqual(['/posts/alpha', '/posts/beta']);
    expect(preview.anonymousName).toBe('匿名用户 #user-42');
  });

  it('requires an administrator and never anonymizes the current administrator', async () => {
    const { core } = createCore();

    await expect(
      core.anonymize.preview({ userId: 'user-42' }, publicContext),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      core.anonymize.createJob({ userId: 'admin-1' }, adminContext),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('checkpoints batches, resumes in a new core instance, and preserves discussion references', async () => {
    const store = new MemoryAnonymizationJobStore();
    const sharedModels = {
      Users: new MemoryModel<WalineUser>([admin, target, other].map((user) => ({ ...user }))),
      Comment: new MemoryModel<WalineComment>(commentRows.map((row) => ({ ...row }))),
      Counter: new MemoryModel<WalineCounter>([]),
    };
    const first = createCore(store, sharedModels);

    const job = await first.core.anonymize.createJob(
      { userId: 'user-42', batchSize: 2 },
      adminContext,
    );
    expect(job.status).toBe('pending');
    expect(job.progress.percent).toBe(0);
    const storedJob = await store.get(job.id);
    expect(storedJob?.preview.target.email).toBe('');
    expect(storedJob?.preview.target.displayName).toBeUndefined();

    const accountStep = await first.core.anonymize.stepJob({ jobId: job.id }, adminContext);
    expect(accountStep.phase).toBe('comments');
    expect(accountStep.status).toBe('paused');
    expect(first.Users.rows.find((user) => user.objectId === 'user-42')).toMatchObject({
      email: '',
      display_name: '匿名用户 #user-42',
      url: '',
      avatar: '',
      label: '',
      password: '',
      github: '',
      type: 'anonymized',
    });

    // Simulate the process being interrupted after the account checkpoint.
    const resumed = createCore(store, sharedModels);
    const checkpoint = await resumed.core.anonymize.getJob({ jobId: job.id }, adminContext);
    expect(checkpoint.cursor).toBe(0);
    expect(checkpoint.accountCompleted).toBe(true);

    const firstBatch = await resumed.core.anonymize.stepJob({ jobId: job.id }, adminContext);
    expect(firstBatch.cursor).toBe(2);
    expect(firstBatch.status).toBe('paused');
    expect(resumed.Comment.rows.find((comment) => comment.objectId === 'c1')).toMatchObject({
      mail: '',
      nick: '匿名用户 #user-42',
      link: '',
      pid: 0,
      rid: 0,
      status: 'approved',
    });
    expect(resumed.Comment.rows.find((comment) => comment.objectId === 'c2')).toMatchObject({
      pid: 'c1',
      rid: 'c1',
      status: 'waiting',
    });

    // A second interruption leaves the final comment batch unprocessed.
    const secondResume = createCore(store, sharedModels);
    const secondBatch = await secondResume.core.anonymize.stepJob({ jobId: job.id }, adminContext);
    expect(secondBatch.cursor).toBe(4);
    expect(secondBatch.phase).toBe('mentions');

    const mentionBatch = await secondResume.core.anonymize.stepJob({ jobId: job.id }, adminContext);
    expect(mentionBatch.phase).toBe('audit');
    expect(mentionBatch.mentionCursor).toBe(1);

    const completed = await secondResume.core.anonymize.stepJob({ jobId: job.id }, adminContext);
    expect(completed.status).toBe('completed');
    expect(completed.progress.percent).toBe(100);

    for (const id of ['c1', 'c2', 'c4', 'c5']) {
      const comment = secondResume.Comment.rows.find((row) => row.objectId === id);
      expect(comment?.mail).toBe('');
      expect(comment?.link).toBe('');
      expect(comment?.nick).toBe('匿名用户 #user-42');
    }
    const redactedRoot = secondResume.Comment.rows.find((row) => row.objectId === 'c1');
    expect(redactedRoot?.comment).toContain('匿名用户 #user-42');
    expect(redactedRoot?.comment).toContain('[邮箱已匿名]');
    expect(redactedRoot?.comment).not.toContain('林晚');
    expect(redactedRoot?.comment).not.toContain('lin@example.com');
    const finalJob = await store.get(job.id);
    expect(finalJob?.counts.contentRedactedComments).toBe(2);
    expect(finalJob?.mentionPatterns ?? []).toStrictEqual([]);
    expect(JSON.stringify(finalJob)).not.toContain('lin@example.com');
    expect(JSON.stringify(finalJob)).not.toContain('林晚');

    // The unrelated participant and the reply graph remain untouched.
    expect(secondResume.Comment.rows.find((row) => row.objectId === 'c3')).toMatchObject({
      mail: 'other@example.com',
      nick: '其他人',
      pid: 'c1',
      rid: 'c1',
    });
    const mentionReply = secondResume.Comment.rows.find((row) => row.objectId === 'c3');
    expect(mentionReply?.comment).toContain('匿名用户 #user-42');
    expect(mentionReply?.comment).not.toContain('林晚');
    expect(secondResume.Comment.rows.find((row) => row.objectId === 'c2')).toMatchObject({
      pid: 'c1',
      rid: 'c1',
    });

    const publicThread = await secondResume.core.comment.list(
      { path: '/posts/alpha', page: 1, pageSize: 10 },
      publicContext,
    );
    const root = publicThread.data.find((comment) => comment.objectId === 'c1');
    expect(root?.nick).toBe('匿名用户 #user-42');
    expect(root).not.toHaveProperty('mail');
    expect(root?.link).toBe('');
    expect(String(root?.comment)).not.toContain('林晚');
    expect(String(root?.comment)).not.toContain('lin@example.com');
    const firstChild = (root?.children as Record<string, unknown>[] | undefined)?.[0];
    expect(firstChild).toMatchObject({
      objectId: 'c3',
      nick: '其他人',
      reply_user: { nick: '匿名用户 #user-42', link: '', avatar: '' },
    });

    const ranking = (await secondResume.core.user.list(
      { page: 1, pageSize: 20 },
      publicContext,
    )) as Record<string, unknown>[];
    const rankingJson = JSON.stringify(ranking);
    expect(rankingJson).not.toContain('lin@example.com');
    expect(rankingJson).not.toContain('林晚');
    expect(rankingJson).toContain('匿名用户 #user-42');
  });

  it('keeps the ordinary disable path separate and leaves comment identity fields intact', async () => {
    const { core, Comment } = createCore();

    await core.user.remove({ objectId: 'user-42' }, adminContext);

    const disabled = (await core.user.list({ page: 1, pageSize: 10 }, adminContext)) as {
      data: WalineUser[];
    };
    expect(disabled.data?.find((user) => user.objectId === 'user-42')?.type).toBe('banned');
    expect(Comment.rows.find((row) => row.objectId === 'c1')).toMatchObject({
      mail: 'lin@example.com',
      nick: '林晚',
      link: 'https://lin.example.com',
    });
  });
});
