/* oxlint-disable vitest/expect-expect, vitest/max-expects, vitest/prefer-called-with, vitest/prefer-strict-equal, vitest/require-mock-type-parameters, vitest/require-to-throw-message */
import { describe, expect, it, vi } from 'vitest';

import { createWalineCore } from '../src/index.js';
import type {
  CreateWalineCoreOptions,
  GroupedCount,
  WalineComment,
  WalineContext,
  WalineCounter,
  WalineModel,
  WalineUser,
  OAuthProfile,
  WalineHook,
  Where,
} from '../src/index.js';
import { currentUser, isAdmin, requireAdmin, requireUser } from '../src/utils/auth.js';
import { createAvatarFormatter } from '../src/utils/avatar.js';
import { createCommentFormatter } from '../src/utils/comment.js';
import {
  levelFor,
  positiveInt,
  requiredCapability,
  requiredString,
} from '../src/utils/validation.js';

type Row = Record<string, any> & { objectId: string | number };

const matches = (row: Row, where: Record<string, any>): boolean => {
  const entries = Object.entries(where).filter(([key]) => key !== '_complex');
  const direct = entries.every(([key, expected]) => {
    const actual = row[key];
    if (!Array.isArray(expected)) {
      return expected === undefined ? actual === undefined : actual === expected;
    }
    const [operator, operand] = expected;
    if (operator === 'IN') return operand.includes(actual);
    if (operator === 'NOT IN') return !operand.includes(actual);
    if (operator === '!=') return actual !== operand;
    if (operator === '>') return new Date(actual).getTime() > new Date(operand).getTime();
    if (operator === 'LIKE') return String(actual).includes(String(operand).replaceAll('%', ''));
    return true;
  });
  const complex = where._complex;
  if (!complex) return direct;
  const complexResult = matches(row, complex);
  return complex._logic === 'or'
    ? direct &&
        (complexResult ||
          Object.entries(complex).some(
            ([key, value]) => key !== '_logic' && matches(row, { [key]: value }),
          ))
    : direct && complexResult;
};

class MemoryModel<T extends Row> implements WalineModel<T> {
  rows: T[];
  select = vi.fn(async (where: Where<T>, options: any = {}): Promise<T[]> => {
    const result = this.rows.filter((row) => matches(row, where));
    if (options.desc) {
      result.sort((a, b) => String(b[options.desc]).localeCompare(String(a[options.desc])));
    }
    if (options.order) {
      result.sort((a, b) => {
        for (const order of options.order) {
          const delta =
            a[order.field] > b[order.field] ? 1 : a[order.field] < b[order.field] ? -1 : 0;
          if (delta) return order.direction === 'desc' ? -delta : delta;
        }
        return 0;
      });
    }
    const selected = result.slice(
      options.offset ?? 0,
      options.limit ? (options.offset ?? 0) + options.limit : undefined,
    );

    if (!options.field) return selected;

    return selected.map((row) =>
      Object.fromEntries(options.field.map((field: string) => [field, row[field]])),
    ) as T[];
  });
  count = vi.fn(
    async (where: Where<T> = {}, options: any = {}): Promise<number | GroupedCount[]> => {
      const result = this.rows.filter((row) => matches(row, where));
      if (!options.group) return result.length;
      const groups = new Map<string, GroupedCount>();
      for (const row of result) {
        const key = options.group.map((field: string) => row[field] ?? '').join('|');
        const group = groups.get(key) ?? { count: 0 };
        group.count += 1;
        for (const field of options.group) group[field] = row[field];
        groups.set(key, group);
      }
      return [...groups.values()];
    },
  );
  add = vi.fn(async (data: Partial<T>): Promise<T> => {
    const row = { objectId: `new-${this.rows.length}`, ...data } as T;
    this.rows.push(row);
    return row;
  });
  update = vi.fn(
    async (data: Partial<T> | ((current: T) => Partial<T>), where: Where<T>): Promise<T[]> => {
      const rows = this.rows.filter((row) => matches(row, where));
      for (const row of rows) Object.assign(row, typeof data === 'function' ? data(row) : data);
      return rows;
    },
  );
  delete = vi.fn(async (where: Where<T>): Promise<void> => {
    this.rows = this.rows.filter((row) => !matches(row, where));
  });
  constructor(rows: T[] = []) {
    this.rows = rows;
  }
}

const guest: WalineUser = {
  objectId: 'u1',
  id: 'u1',
  email: 'guest@example.com',
  display_name: 'Guest',
  type: 'guest',
  password: 'hash',
};
const administrator: WalineUser = {
  id: 'admin',
  objectId: 'admin',
  email: 'admin@example.com',
  display_name: 'Admin',
  type: 'administrator',
  password: 'hash',
};

const context = (userInfo?: WalineUser, deprecated = false): WalineContext => ({
  headers: {},
  state: {
    userInfo,
    deprecated,
    oauthServices: [{ name: 'github' }, { name: 'gitlab' }, { name: 'twitter' }],
  },
  ip: '127.0.0.1',
  serverUrl: 'https://example.com',
});

const hookMock = (result?: unknown): WalineHook => vi.fn(() => result);

const setup = (partial: Partial<CreateWalineCoreOptions> = {}) => {
  const Comment = new MemoryModel<WalineComment & Row>();
  const Counter = new MemoryModel<WalineCounter & Row>();
  const Users = new MemoryModel<WalineUser & Row>();
  const extra = new MemoryModel<Row & { objectId: string }>();
  const services = {
    token: {
      sign: vi.fn(async (id: string) => `token:${id}`),
      verify: vi.fn(async (token: string) => {
        if (token === 'bad') throw new Error('bad');
        return token.replace('token:', '');
      }),
    },
    password: {
      hash: vi.fn(async (value: string) => `hash:${value}`),
      verify: vi.fn(
        async (value: string, hash: string) => hash === `hash:${value}` || hash === value,
      ),
    },
    twoFactor: {
      create: vi.fn(async () => ({ secret: 'secret', otpauth_url: 'otp' })),
      verify: vi.fn(async (_secret: string, code: string) => code === '123456'),
    },
    captcha: { verify: vi.fn(async () => true) },
    spam: { check: vi.fn(async () => false) },
    markdown: { render: vi.fn(async (value: string) => `<p>${value}</p>`) },
    avatar: { stringify: vi.fn(async () => 'https://avatar.test/a') },
    region: { lookup: vi.fn(async (_ip: string, depth: number) => `region-${depth}`) },
    userAgent: {
      parse: vi.fn(() => ({
        browser: { name: 'Chrome', version: '100.1.2' },
        os: { name: 'TestOS', version: '1' },
      })),
    },
    notification: {
      send: vi.fn(async () => undefined),
      passwordReset: vi.fn(async (_user: WalineUser, _url: string) => undefined),
      verification: vi.fn(async () => undefined),
    },
    webhook: { emit: vi.fn(async () => undefined) },
    oauth: {
      authorize: vi.fn<() => Promise<OAuthProfile>>(async () => ({
        id: 'social',
        email: 'oauth@example.com',
        name: 'OAuth',
        avatar: 'avatar',
      })),
    },
    clock: { now: vi.fn(() => new Date('2026-01-01T00:00:00Z')) },
    random: { value: vi.fn(() => 0.5) },
  };
  const options: CreateWalineCoreOptions = {
    models: { Comment, Counter, Users, get: () => extra },
    config: { levels: [0, 2], likeIncMax: 2, serverUrl: 'https://example.com' },
    services,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...partial,
  };
  const core = createWalineCore(options);
  return { core, Comment, Counter, Users, extra, services, options };
};

describe('core utilities', () => {
  it('covers validation and authorization helpers', () => {
    expect(requiredString('ok', 'name')).toBe('ok');
    expect(() => requiredString('', 'name')).toThrow();
    expect(positiveInt(undefined, 3)).toBe(3);
    expect(positiveInt(2, 1, 3)).toBe(2);
    expect(() => positiveInt(0, 1)).toThrow();
    expect(requiredCapability('value', 'test')).toBe('value');
    expect(() => requiredCapability(undefined, 'test')).toThrow();
    expect(levelFor([0, 2, 10], 5)).toBe(1);
    expect(currentUser(context())).toBeUndefined();
    expect(currentUser({ headers: {}, state: { userInfo: {} as WalineUser } })).toBeUndefined();
    expect(
      currentUser({ headers: {}, state: { userInfo: null as unknown as WalineUser } }),
    ).toBeUndefined();
    expect(
      currentUser({ headers: {}, state: { userInfo: [] as unknown as WalineUser } }),
    ).toBeUndefined();
    expect(isAdmin(context(administrator))).toBe(true);
    expect(requireUser(context(guest))).toBe(guest);
    expect(() => requireUser(context())).toThrow();
    expect(requireAdmin(context(administrator))).toBe(administrator);
    expect(() => requireAdmin(context(guest))).toThrow();
  });

  it('covers formatter fallbacks', async () => {
    const env = setup();
    const runtime: any = {
      models: env.options.models,
      config: { avatarProxy: 'https://proxy.test' },
      services: env.services,
    };
    const avatar = createAvatarFormatter(runtime);
    await expect(avatar({ ...guest, avatar: 'https://proxy.test/a' })).resolves.toBe(
      'https://proxy.test/a',
    );
    await expect(avatar({ ...guest, avatar: undefined })).resolves.toContain('https://proxy.test');
    const noAvatar = createAvatarFormatter({ ...runtime, config: {}, services: {} });
    await expect(noAvatar(guest)).resolves.toBe('');
    const format = createCommentFormatter(runtime);
    await expect(
      format(
        { objectId: 'c', comment: 'x', url: '/', insertedAt: new Date(), ip: '1', ua: '' },
        context(administrator),
      ),
    ).resolves.toMatchObject({ ip: '1', addr: 'region-3', orig: 'x' });
    const plain = createCommentFormatter({
      ...runtime,
      config: { disableUserAgent: true, disableRegion: true },
      services: {},
    });
    await expect(
      plain({ objectId: 'c', comment: 'x', url: '/', insertedAt: new Date() }, context()),
    ).resolves.not.toHaveProperty('browser');
    const sparseAgent = createCommentFormatter({
      ...runtime,
      services: { userAgent: { parse: () => ({ browser: {}, os: {} }) } },
    });
    await expect(
      sparseAgent({ objectId: 'c', comment: 'x', url: '/', insertedAt: new Date() }, context()),
    ).resolves.toHaveProperty('browser', '');
  });

  it('covers default runtime services', async () => {
    const env = setup();
    const core = createWalineCore({ models: env.options.models });
    await core.comment.create({ comment: 'plain', url: '/' }, context(administrator));
    env.Comment.rows[0].objectId = 'plain';
    await core.comment.update({ objectId: 'plain', data: { like: true } }, context(administrator));
  });
});

describe('counter handler', () => {
  it('covers reads, creation, increments and decrements', async () => {
    const { core } = setup();
    await expect(core.counter.get({}, context())).resolves.toBe(0);
    await expect(
      core.counter.get({ path: ['/a'], type: ['time', 'like'] }, context()),
    ).resolves.toStrictEqual([{ time: 0, like: 0 }]);
    await expect(core.counter.update({ path: '/a' }, context())).resolves.toStrictEqual([
      { time: 1 },
    ]);
    await expect(
      core.counter.get({ path: ['/a'], type: ['time'] }, context(undefined, true)),
    ).resolves.toBe(1);
    await expect(
      core.counter.update({ path: '/missing', action: 'desc' }, context()),
    ).resolves.toStrictEqual([0]);
    await expect(
      core.counter.update({ path: '/missing2', action: 'desc' }, context(undefined, true)),
    ).resolves.toBe(0);
    await expect(
      core.counter.update({ path: '/created', action: 'inc' }, context(undefined, true)),
    ).resolves.toBe(1);
    await expect(
      core.counter.update({ path: '/a', action: 'inc' }, context()),
    ).resolves.toStrictEqual([{ time: 2 }]);
    await expect(
      core.counter.update({ path: '/a', action: 'desc' }, context(undefined, true)),
    ).resolves.toBe(1);
    const env = setup();
    env.Counter.rows.push({ objectId: 'zero', url: '/zero', time: 0 });
    await expect(
      env.core.counter.update({ path: '/zero', action: 'desc' }, context()),
    ).resolves.toStrictEqual([{ time: 0 }]);
    env.Counter.update.mockResolvedValueOnce([]);
    await expect(
      env.core.counter.update({ path: '/zero', action: 'inc' }, context()),
    ).resolves.toStrictEqual([{ time: 0 }]);
    env.Counter.rows.push({ objectId: 'unset', url: '/unset' });
    await expect(
      env.core.counter.update({ path: '/unset', action: 'inc' }, context()),
    ).resolves.toStrictEqual([{ time: 1 }]);
    await expect(core.counter.update({ path: '', action: 'inc' }, context())).rejects.toThrow();
    await expect(
      core.counter.update({ path: '/a', action: 'bad' as 'inc' }, context()),
    ).rejects.toThrow();
  });
});

describe('auth handler', () => {
  it('covers sessions, login and two-factor flows', async () => {
    const { core, Users, services } = setup();
    Users.rows.push({ ...guest, avatar: '' }, { ...administrator, '2fa': 'x'.repeat(32) });
    const account = Users.rows[0];
    await expect(core.auth.resolveSession({}, context())).resolves.toBeUndefined();
    await expect(core.auth.resolveSession({ token: 'bad' }, context())).resolves.toBeUndefined();
    await expect(
      core.auth.resolveSession({ token: 'token:none' }, context()),
    ).resolves.toBeUndefined();
    const session = await core.auth.resolveSession({ token: 'token:u1' }, context());
    expect(session).toMatchObject({ id: 'u1', token: 'token:u1' });
    expect(session).not.toHaveProperty('password');
    await expect(
      core.auth.resolveSession({ token: 'token:u1' }, { headers: {}, state: {} }),
    ).resolves.not.toHaveProperty('password');
    await expect(
      core.auth.login({ email: guest.email, password: 'hash' }, context()),
    ).resolves.toMatchObject({ token: 'token:u1' });
    await expect(core.auth.login({ email: 'none', password: 'x' }, context())).rejects.toThrow();
    account.type = 'banned';
    await expect(
      core.auth.login({ email: guest.email, password: 'hash' }, context()),
    ).rejects.toThrow();
    account.type = 'verify:1:2';
    await expect(
      core.auth.login({ email: guest.email, password: 'hash' }, context()),
    ).rejects.toThrow();
    account.type = 'guest';
    account.password = 'hash:pw';
    account['2fa'] = 'secret';
    await expect(
      core.auth.login({ email: guest.email, password: 'pw', code: 'bad' }, context()),
    ).rejects.toThrow();
    await expect(
      core.auth.login({ email: guest.email, password: 'pw', code: '123456' }, context()),
    ).resolves.toMatchObject({ objectId: 'u1' });
    await expect(
      core.auth.getTwoFactorStatus({ email: guest.email }, context()),
    ).resolves.toStrictEqual({ enable: true });
    await expect(core.auth.getTwoFactorStatus({}, context(account))).resolves.toStrictEqual({
      enable: true,
    });
    await expect(core.auth.getTwoFactorStatus({}, context())).rejects.toThrow();
    await expect(
      core.auth.createTwoFactorSecret({}, context({ ...administrator, '2fa': 'x'.repeat(32) })),
    ).resolves.toMatchObject({ secret: 'x'.repeat(32) });
    await expect(core.auth.createTwoFactorSecret({}, context(guest))).resolves.toStrictEqual({
      secret: 'secret',
      otpauth_url: 'otp',
    });
    await expect(
      core.auth.enableTwoFactor({ secret: 's', code: 'bad' }, context(guest)),
    ).rejects.toThrow();
    await core.auth.enableTwoFactor({ secret: 's', code: '123456' }, context(guest));
    expect(account['2fa']).toBe('s');
    await expect(core.auth.requestPasswordReset({ email: 'none' }, context())).rejects.toThrow();
    await core.auth.requestPasswordReset({ email: guest.email }, context());
    await core.auth.requestPasswordReset({ email: guest.email }, { headers: {}, state: {} });
    expect(services.notification.passwordReset).toHaveBeenCalled();
  });
});

describe('verification, oauth and database handlers', () => {
  it('covers verification outcomes', async () => {
    const { core, Users } = setup();
    await expect(
      core.verification.verifyEmail({ email: 'none', token: '1' }, context()),
    ).rejects.toThrow();
    Users.rows.push({ ...guest, type: 'guest' });
    const account = Users.rows[0];
    await expect(
      core.verification.verifyEmail({ email: guest.email, token: '1' }, context()),
    ).rejects.toThrow();
    account.type = 'verify:1234:9999999999999';
    await expect(
      core.verification.verifyEmail({ email: guest.email, token: 'bad' }, context()),
    ).rejects.toThrow();
    await core.verification.verifyEmail({ email: guest.email, token: '1234' }, context());
    expect(account.type).toBe('guest');
  });

  it('covers oauth linking, login and account creation', async () => {
    const env = setup();
    env.services.oauth.authorize.mockResolvedValueOnce({} as any);
    await expect(
      env.core.oauth.authorize({ code: 'c', type: 'github' }, context()),
    ).rejects.toThrow();
    env.Users.rows.push({ ...guest, github: 'social' });
    await expect(
      env.core.oauth.authorize({ code: 'c', type: 'github' }, context()),
    ).resolves.toMatchObject({ token: 'token:u1' });
    env.services.oauth.authorize.mockResolvedValueOnce({
      id: 'new-social',
      email: 'x@example.com',
      avatar: 'new-avatar',
    });
    await expect(
      env.core.oauth.authorize({ code: 'c', type: 'github' }, context(guest)),
    ).resolves.toMatchObject({ user: { github: 'new-social' } });
    env.services.oauth.authorize.mockResolvedValueOnce({
      id: 'third-social',
      email: 'x@example.com',
      avatar: 'unused',
    });
    await env.core.oauth.authorize(
      { code: 'c', type: 'twitter' },
      context({ ...guest, avatar: 'existing' }),
    );
    env.services.oauth.authorize.mockResolvedValueOnce({ id: 'another', email: 'new@example.com' });
    await expect(
      env.core.oauth.authorize({ code: 'c', type: 'gitlab' }, context()),
    ).resolves.toHaveProperty('token');
    const noPasswordEnv = setup();
    const noPassword = createWalineCore({
      ...noPasswordEnv.options,
      services: { ...noPasswordEnv.options.services, password: undefined },
    });
    noPasswordEnv.services.oauth.authorize.mockResolvedValueOnce({
      id: 'np',
      email: 'np@example.com',
    });
    await expect(
      noPassword.oauth.authorize({ code: 'c', type: 'gitlab' }, context()),
    ).resolves.toHaveProperty('token');
    const withUsers = setup();
    withUsers.Users.rows.push({ ...administrator });
    withUsers.services.oauth.authorize.mockResolvedValueOnce({
      id: 'guest-social',
      email: 'guest-social@example.com',
    });
    const created = await withUsers.core.oauth.authorize({ code: 'c', type: 'gitlab' }, context());
    expect(created.user.type).toBe('guest');
  });

  it('covers database operations and capability errors', async () => {
    const { core, extra, options } = setup();
    await expect(core.database.export({}, context())).rejects.toThrow();
    await expect(core.database.export({}, context(administrator))).resolves.toMatchObject({
      type: 'waline',
      version: 1,
    });
    await core.database.import(
      { table: 'Any', data: { objectId: 'drop', value: 1 } },
      context(administrator),
    );
    expect(extra.rows[0]).not.toHaveProperty('objectId', 'drop');
    await core.database.update(
      {
        table: 'Any',
        objectId: extra.rows[0].objectId,
        data: { objectId: 'drop', createdAt: 1, updatedAt: 2, value: 2 },
      },
      context(administrator),
    );
    expect(extra.rows[0].value).toBe(2);
    await core.database.clear({ table: 'Any' }, context(administrator));
    expect(extra.rows).toHaveLength(0);
    const noModel = createWalineCore({ ...options, models: { ...options.models, get: undefined } });
    await expect(
      noModel.database.clear({ table: 'Any' }, context(administrator)),
    ).rejects.toThrow();
  });
});

describe('user handler', () => {
  it('covers public and administrator lists', async () => {
    const { core, Comment, Users } = setup();
    Users.rows.push({ ...guest, avatar: 'https://avatar.test/custom' }, { ...administrator });
    Comment.rows.push(
      {
        objectId: 'c1',
        comment: 'one',
        url: '/',
        mail: guest.email,
        user_id: guest.objectId,
        status: 'approved',
        insertedAt: new Date(),
      },
      {
        objectId: 'c2',
        comment: 'two',
        url: '/',
        mail: guest.email,
        user_id: guest.objectId,
        status: 'approved',
        insertedAt: new Date(),
      },
      {
        objectId: 'c3',
        comment: 'anon',
        url: '/',
        mail: 'anon@example.com',
        nick: 'Anon',
        status: 'approved',
        insertedAt: new Date(),
      },
    );
    await expect(core.user.list({ pageSize: 10 }, context())).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ count: 2, level: 1 }),
        expect.objectContaining({ nick: 'Anon' }),
      ]),
    );
    const noComment = setup();
    noComment.Comment.count.mockResolvedValueOnce([{ count: 1, mail: 'missing@example.com' }]);
    await expect(noComment.core.user.list({}, context())).resolves.toStrictEqual([]);
    const noLevels = setup({ config: {} });
    noLevels.Comment.count.mockResolvedValueOnce([{ count: 1 }]);
    await expect(noLevels.core.user.list({}, context())).resolves.toStrictEqual([{ count: 1 }]);
    await expect(
      core.user.list({ page: 1, pageSize: 10 }, context(administrator)),
    ).resolves.toMatchObject({ page: 1, pageSize: 10, totalPages: 1 });
    await expect(
      core.user.get({ email: guest.email }, context(administrator)),
    ).resolves.toMatchObject({ objectId: 'u1' });
    await expect(core.user.get({ email: guest.email }, context(guest))).rejects.toThrow();
  });

  it.each([{ existing: [] }, { existing: [{ ...guest, type: 'verify:1:2' }] }])(
    'ignores protected registration fields (existing: %s)',
    async ({ existing }) => {
      const env = setup();
      env.Users.rows.push({ ...administrator }, ...existing);
      await env.core.user.register(
        {
          email: guest.email,
          password: 'pw',
          display_name: 'Allowed',
          url: 'https://example.com',
          avatar: 'https://example.com/avatar.png',
          github: 'social',
          google: 'target',
          custom_provider: 'target',
          objectId: 'injected',
          type: 'administrator',
          label: 'Administrator',
          '2fa': 'injected',
        },
        context(),
      );
      const saved = env.Users.rows.find((row) => row.email === guest.email)!;
      expect(saved).toMatchObject({
        display_name: 'Allowed',
        url: 'https://example.com',
        avatar: 'https://example.com/avatar.png',
      });
      expect(saved.objectId).not.toBe('injected');
      expect(saved.type).not.toBe('administrator');
      for (const key of ['github', 'google', 'custom_provider', '2fa']) {
        expect(saved[key]).toBeUndefined();
      }
      const result = await env.core.oauth.authorize({ code: 'c', type: 'github' }, context());
      expect(result.user.objectId).not.toBe(saved.objectId);
    },
  );

  it('checks a new email against the target account', async () => {
    const env = setup();
    env.Users.rows.push({ ...administrator }, { ...guest });

    await expect(
      env.core.user.update(
        { objectId: guest.objectId, data: { email: administrator.email } },
        context(administrator),
      ),
    ).rejects.toThrow();
  });

  it('does not allow profile updates to replace OAuth identities', async () => {
    const env = setup();
    env.Users.rows.push({ ...guest, github: 'original' });
    await env.core.user.update(
      { data: { display_name: 'Updated', github: 'social', google: 'target' } },
      context(guest),
    );
    expect(env.Users.rows[0]).toMatchObject({ display_name: 'Updated', github: 'original' });
    expect(env.Users.rows[0].google).toBeUndefined();
    await env.core.user.update({ data: { github: '' } }, context(guest));
    expect(env.Users.rows[0].github).toBe('');
    const result = await env.core.oauth.authorize({ code: 'c', type: 'github' }, context(guest));
    expect(result.user.github).toBe('social');
  });

  it('covers registration, profile updates and removal', async () => {
    const env = setup({ config: { normalUserType: 'verify:1234:9999999999999' } });
    env.Users.rows.push({ ...guest, type: 'guest', password: 'hash' });
    const account = env.Users.rows[0];
    await expect(
      env.core.user.register({ email: guest.email, password: 'pw' }, context()),
    ).rejects.toThrow();
    const result = await env.core.user.register(
      { email: 'new@example.com', password: 'pw' },
      context(),
    );
    expect(result).toStrictEqual({ verify: true });
    expect(env.services.notification.verification).toHaveBeenCalled();
    const fresh = setup();
    await expect(
      fresh.core.user.register({ email: 'first@example.com', password: 'pw' }, context()),
    ).resolves.toStrictEqual({ verify: false });
    expect(fresh.Users.rows[0].type).toBe('administrator');
    const updateVerify = setup({ config: { normalUserType: 'guest' } });
    updateVerify.Users.rows.push({ ...guest, type: 'verify:1:2' });
    await updateVerify.core.user.register({ email: guest.email, password: 'pw' }, context());
    const defaultGuest = setup({ config: {} });
    defaultGuest.Users.rows.push({ ...administrator });
    await defaultGuest.core.user.register(
      { email: 'default@example.com', password: 'pw' },
      context(),
    );
    expect(defaultGuest.Users.rows.at(-1)?.type).toBe('guest');

    await expect(
      env.core.user.update(
        { objectId: administrator.objectId, data: { display_name: 'No' } },
        context(guest),
      ),
    ).rejects.toThrow();
    env.Users.rows.push({ ...administrator });
    await expect(
      env.core.user.update({ data: { email: administrator.email } }, context(guest)),
    ).rejects.toThrow();
    await expect(env.core.user.update({ data: {} }, context(guest))).resolves.toBeUndefined();
    const noSocialContext = { ...context(account), state: { userInfo: account } };
    await env.core.user.update(
      { data: { display_name: 'No social', type: 1 as any } },
      noSocialContext,
    );
    await env.core.user.update(
      { data: { display_name: 'Updated', password: 'next', github: 'id', type: 'ignored' } },
      context(guest),
    );
    await env.core.user.update({ data: { email: 'unique@example.com' } }, context(account));
    expect(account.display_name).toBe('Updated');
    await env.core.user.update(
      { objectId: guest.objectId, data: { type: 'banned' } },
      context(administrator),
    );
    expect(account.type).toBe('banned');

    await expect(
      env.core.user.remove({ objectId: administrator.objectId }, context(administrator)),
    ).rejects.toThrow();
    await expect(
      env.core.user.remove({ objectId: 'none' }, context(administrator)),
    ).rejects.toThrow();
    const verifyUser = env.Users.rows.find((item) => item.email === 'new@example.com')!;
    await env.core.user.remove({ objectId: verifyUser.objectId }, context(administrator));
    await env.core.user.remove({ objectId: guest.objectId }, context(administrator));
    expect(account.type).toBe('banned');
  });
});

describe('comment handler', () => {
  const seed = (env: ReturnType<typeof setup>) => {
    env.Users.rows.push({ ...guest }, { ...administrator });
    env.Comment.rows.push(
      {
        objectId: 'root',
        comment: 'root',
        url: '/post',
        mail: guest.email,
        nick: 'Guest',
        user_id: guest.objectId,
        status: 'approved',
        insertedAt: '2026-01-01',
        ua: 'ua',
        ip: '1.1.1.1',
        sticky: '1',
        like: 2,
      },
      {
        objectId: 'child',
        comment: 'child',
        url: '/post',
        mail: 'child@example.com',
        nick: 'Child',
        pid: 'root',
        rid: 'root',
        status: 'approved',
        insertedAt: '2026-01-02',
        ip: '2.2.2.2',
      },
      {
        objectId: 'waiting',
        comment: 'wait',
        url: '/post',
        mail: guest.email,
        user_id: guest.objectId,
        status: 'waiting',
        insertedAt: '2026-01-03',
      },
      { objectId: 'spam', comment: 'spam', url: '/post', status: 'spam', insertedAt: '2026-01-04' },
    );
  };

  it('covers lists, recent comments, counts and formatting', async () => {
    const env = setup({ config: { avatarProxy: 'https://proxy.test', levels: [0, 2] } });
    seed(env);
    await expect(env.core.comment.list({ path: '/post' }, context())).resolves.toMatchObject({
      count: 2,
      data: [
        {
          objectId: 'root',
          level: 0,
          children: [
            expect.objectContaining({
              objectId: 'child',
              level: 0,
              reply_user: expect.any(Object),
            }),
          ],
        },
      ],
    });
    await expect(
      env.core.comment.list({ path: '/post', sortBy: 'insertedAt_asc' }, context(guest, true)),
    ).resolves.toHaveProperty('data');
    await expect(
      env.core.comment.list({ path: '/post' }, context(administrator)),
    ).resolves.toHaveProperty('data');
    await expect(env.core.comment.list({ path: '/empty' }, context())).resolves.toMatchObject({
      data: [],
    });
    const orphan = setup();
    orphan.Comment.rows.push(
      { objectId: 'r', comment: 'r', url: '/o', insertedAt: new Date() },
      { objectId: 'o', comment: 'o', url: '/o', rid: 'r', pid: 'missing', insertedAt: new Date() },
    );
    await expect(orphan.core.comment.list({ path: '/o' }, context())).resolves.toHaveProperty(
      'data',
    );
    const onlyId = setup();
    onlyId.Users.rows.push({ ...guest });
    onlyId.Comment.rows.push({
      objectId: 'id-only',
      comment: 'id',
      url: '/id',
      user_id: guest.objectId,
      status: 'approved',
      insertedAt: new Date(),
    });
    await expect(onlyId.core.comment.list({ path: '/id' }, context())).resolves.toHaveProperty(
      'data.0.level',
      0,
    );
    const onlyMail = setup();
    onlyMail.Comment.rows.push({
      objectId: 'mail-only',
      comment: 'mail',
      url: '/mail',
      mail: guest.email,
      status: 'approved',
      insertedAt: new Date(),
    });
    await expect(onlyMail.core.comment.list({ path: '/mail' }, context())).resolves.toHaveProperty(
      'data.0.level',
      0,
    );
    await expect(
      env.core.comment.list({ path: '/post', sortBy: 'bad' as 'like_desc' }, context()),
    ).rejects.toThrow();
    await expect(env.core.comment.listRecent({ count: 3 }, context())).resolves.toHaveLength(2);
    await expect(env.core.comment.listRecent({ count: 3 }, context(guest))).resolves.toHaveLength(
      3,
    );
    await expect(orphan.core.comment.listRecent({ count: 3 }, context())).resolves.toHaveLength(2);
    await expect(
      env.core.comment.listForAdmin(
        { owner: 'mine', status: 'approved', keyword: 'root' },
        context(administrator),
      ),
    ).resolves.toMatchObject({ spamCount: 1, waitingCount: 1 });
    await expect(
      env.core.comment.listForAdmin({ status: 'spam' }, context(administrator)),
    ).resolves.toHaveProperty('data');
    await expect(env.core.comment.listForAdmin({}, context(administrator))).resolves.toHaveProperty(
      'data',
    );
    await expect(env.core.comment.listForAdmin({}, context(guest))).rejects.toThrow();
    await expect(env.core.comment.count({}, context())).resolves.toBe(2);
    await expect(env.core.comment.count({ url: ['/post'] }, context())).resolves.toStrictEqual([2]);
    await expect(
      env.core.comment.count({ url: ['/post'] }, context(undefined, true)),
    ).resolves.toBe(2);
    await expect(
      env.core.comment.count({ url: ['/post', '/missing'] }, context()),
    ).resolves.toStrictEqual([2, 0]);
    await expect(env.core.comment.count({ url: '/post' }, context(guest))).resolves.toStrictEqual([
      3,
    ]);
  });

  it('normalizes CSV count URLs without changing array or legacy inputs', async () => {
    const { core, Comment } = setup();
    const comment = { comment: 'test', insertedAt: new Date() };
    Comment.rows.push(
      { ...comment, objectId: 'approved', url: '/post', status: 'approved' },
      { ...comment, objectId: 'waiting', url: '/post', status: 'waiting', user_id: guest.objectId },
      { ...comment, objectId: 'spam', url: '/post', status: 'spam', user_id: 'another-user' },
      { ...comment, objectId: 'comma', url: '/with,comma', status: 'approved' },
    );

    await expect(
      core.comment.count({ url: '/missing,/post,/post' }, context()),
    ).resolves.toStrictEqual([0, 1, 1]);
    await expect(
      core.comment.count({ url: '/missing,/post' }, context(guest)),
    ).resolves.toStrictEqual([0, 2]);
    await expect(
      core.comment.count({ url: ['/with,comma', '/missing'] }, context()),
    ).resolves.toStrictEqual([1, 0]);
    await expect(core.comment.count({ url: '/post' }, context())).resolves.toStrictEqual([1]);
    await expect(core.comment.count({ url: '/post' }, context(undefined, true))).resolves.toBe(1);
    await expect(
      core.comment.count({ url: '/post,/missing' }, context(undefined, true)),
    ).resolves.toStrictEqual([1, 0]);
    await expect(core.comment.count({ url: '' }, context())).resolves.toBe(2);
    await expect(core.comment.count({ url: [] }, context())).resolves.toBe(2);
    await expect(core.comment.count({}, context())).resolves.toBe(2);
  });

  it.each([
    { rootId: 235, parentId: 236, name: 'numeric IDs' },
    { rootId: 'root', parentId: 'parent', name: 'string IDs' },
  ])('creates and lists replies using $name', async ({ rootId, parentId }) => {
    const { core, Comment } = setup();
    const post = { url: '/post', status: 'approved', insertedAt: new Date() };
    Comment.rows.push(
      { ...post, objectId: rootId, comment: 'root', nick: 'Root' },
      { ...post, objectId: parentId, pid: rootId, rid: rootId, comment: 'parent', nick: 'Parent' },
    );

    await expect(
      core.comment.create(
        { comment: 'first reply', url: '/post', pid: rootId, rid: rootId },
        context(),
      ),
    ).resolves.toMatchObject({ pid: rootId, rid: rootId });
    expect(Comment.select).toHaveBeenCalledWith({ objectId: rootId });

    await expect(
      core.comment.create(
        { comment: 'nested reply', url: '/post', pid: parentId, rid: rootId },
        context(administrator),
      ),
    ).resolves.toMatchObject({ pid: parentId, rid: rootId });
    expect(Comment.select).toHaveBeenCalledWith({ objectId: parentId });

    const { data } = await core.comment.list({ path: '/post' }, context());
    expect(data).toMatchObject([{ objectId: rootId }]);
    expect(data[0].children).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          comment: '<p>nested reply</p>',
          pid: parentId,
          rid: rootId,
          reply_user: expect.objectContaining({ nick: 'Parent' }),
        }),
      ]),
    );
  });

  it('covers comment creation filters and effects', async () => {
    const env = setup();
    env.Users.rows.push({ ...guest }, { ...administrator });
    await expect(env.core.comment.create({ comment: '', url: '/' }, context())).rejects.toThrow();
    const forced = setup({ config: { forceLogin: true } });
    await expect(
      forced.core.comment.create({ comment: 'x', url: '/' }, context()),
    ).rejects.toThrow();
    env.services.captcha.verify.mockResolvedValueOnce(false);
    await expect(env.core.comment.create({ comment: 'x', url: '/' }, context())).rejects.toThrow();
    const denied = setup({ config: { disallowIPList: ['127.0.0.1'] } });
    await expect(
      denied.core.comment.create({ comment: 'x', url: '/' }, context()),
    ).rejects.toThrow();

    env.Comment.rows.push({
      objectId: 'duplicate',
      comment: 'same',
      url: '/',
      insertedAt: new Date(),
      ip: 'other',
    });
    await expect(
      env.core.comment.create({ comment: 'same', url: '/' }, context()),
    ).rejects.toThrow();
    env.Comment.rows.length = 0;
    env.Comment.rows.push({
      objectId: 'recent',
      comment: 'other',
      url: '/',
      insertedAt: new Date('2026-01-01T00:00:00Z'),
      ip: '127.0.0.1',
    });
    await expect(
      env.core.comment.create({ comment: 'new', url: '/' }, context()),
    ).rejects.toThrow();
    env.Comment.rows.length = 0;

    env.services.spam.check.mockResolvedValueOnce(true);
    await env.core.comment.create({ comment: 'spam', url: '/' }, context());
    expect(env.Comment.rows[0].status).toBe('spam');
    expect(env.services.notification.send).not.toHaveBeenCalled();
    const words = setup({ config: { forbiddenWords: ['bad'] } });
    await words.core.comment.create({ comment: 'bad content', url: '/' }, context());
    expect(words.Comment.rows[0].status).toBe('spam');

    const approved = setup({ hooks: { preSave: [hookMock()], postSave: hookMock() } });
    approved.Comment.rows.push({
      objectId: 'parent',
      comment: 'parent',
      url: '/',
      mail: 'parent@example.com',
      status: 'approved',
      insertedAt: new Date(),
    });
    const saved = await approved.core.comment.create(
      {
        comment: 'hello',
        url: '/',
        pid: 'parent',
        at: 'A',
        captcha: { turnstile: 'secret' },
        ignored: 'value',
      },
      context(administrator, true),
    );
    expect(approved.Comment.rows[0]).not.toHaveProperty('captcha');
    expect(approved.Comment.rows[0]).not.toHaveProperty('ignored');
    expect(saved.comment).toContain('<p>');
    expect(approved.services.webhook.emit).toHaveBeenCalled();
    expect(approved.services.notification.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'administrator' }),
      expect.objectContaining({ objectId: 'parent' }),
    );
    const noIp = context();
    noIp.ip = undefined;
    await approved.core.comment.create(
      { comment: 'no ip', url: '/', pid: 'parent' },
      { ...noIp, state: { ...noIp.state, deprecated: true } },
    );
    const audited = setup({ config: { audit: true } });
    await audited.core.comment.create({ comment: 'audit', url: '/' }, context());
    expect(audited.Comment.rows[0].status).toBe('waiting');
    const rejected = setup({ hooks: { preSave: hookMock('no') } });
    await expect(
      rejected.core.comment.create({ comment: 'hello', url: '/' }, context(administrator)),
    ).rejects.toThrow();
  });

  it('covers updates, likes and removals', async () => {
    const env = setup({
      hooks: {
        preUpdate: hookMock(),
        postUpdate: hookMock(),
        preDelete: hookMock(),
        postDelete: hookMock(),
      },
    });
    seed(env);
    await expect(
      env.core.comment.update({ objectId: 'none', data: { comment: 'x' } }, context(guest)),
    ).resolves.toBeUndefined();
    await expect(
      env.core.comment.update(
        { objectId: 'root', data: { comment: 'x' } },
        context({ ...guest, objectId: 'other' }),
      ),
    ).rejects.toThrow();
    await expect(
      env.core.comment.update({ objectId: 'root', data: { comment: 'x' } }, context()),
    ).rejects.toThrow();
    const rootComment = env.Comment.rows[0].comment;
    await env.core.comment.update({ objectId: 'root', data: { like: true } }, context());
    expect(env.Comment.rows[0].like).toBe(3);
    expect(env.Comment.rows[0].comment).toBe(rootComment);
    await env.core.comment.update({ objectId: 'root', data: { like: false } }, context(guest));
    expect(env.Comment.rows[0].like).toBe(2);
    const waiting = env.Comment.rows.find(({ objectId }) => objectId === 'waiting')!;
    waiting.pid = 'root';
    env.Comment.update.mockResolvedValueOnce([{ ...waiting, status: 'approved' }]);
    await env.core.comment.update(
      { objectId: 'waiting', data: { status: 'approved' } },
      context(administrator),
    );
    expect(env.services.notification.send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ objectId: 'root' }),
      true,
    );
    env.Comment.update.mockResolvedValueOnce([]);
    await expect(
      env.core.comment.update(
        { objectId: 'child', data: { comment: 'x' } },
        context(administrator),
      ),
    ).resolves.toBeUndefined();
    const noParent = setup();
    noParent.Comment.rows.push({
      objectId: 'w',
      comment: 'w',
      url: '/',
      status: 'waiting',
      pid: 'missing',
      insertedAt: new Date(),
    });
    noParent.Comment.update.mockResolvedValueOnce([
      { ...noParent.Comment.rows[0], status: 'approved' },
    ]);
    await noParent.core.comment.update(
      { objectId: 'w', data: { status: 'approved' } },
      context(administrator),
    );
    const rejectUpdate = setup({ hooks: { preUpdate: hookMock('no') } });
    rejectUpdate.Comment.rows.push({
      objectId: 'c',
      comment: 'x',
      url: '/',
      insertedAt: new Date(),
      user_id: guest.objectId,
    });
    await expect(
      rejectUpdate.core.comment.update({ objectId: 'c', data: { comment: 'y' } }, context(guest)),
    ).rejects.toThrow();

    await expect(
      env.core.comment.remove({ objectId: 'root' }, context({ ...guest, objectId: 'other' })),
    ).rejects.toThrow();
    await env.core.comment.remove({ objectId: 'root' }, context(guest));
    expect(env.Comment.rows.some(({ objectId }) => objectId === 'root')).toBe(false);
    const rejectDelete = setup({ hooks: { preDelete: hookMock('no') } });
    rejectDelete.Comment.rows.push({
      objectId: 'c',
      comment: 'x',
      url: '/',
      insertedAt: new Date(),
      user_id: guest.objectId,
    });
    await expect(
      rejectDelete.core.comment.remove({ objectId: 'c' }, context(guest)),
    ).rejects.toThrow();
    env.Comment.rows.push({
      objectId: 'admin-delete',
      comment: 'x',
      url: '/',
      insertedAt: new Date(),
    });
    await env.core.comment.remove({ objectId: 'admin-delete' }, context(administrator));
  });
});

describe('reply graph rules', () => {
  const seedPages = (env: ReturnType<typeof setup>) => {
    env.Comment.rows.push(
      {
        objectId: 'root-a',
        comment: 'root a',
        url: '/a',
        nick: 'RootA',
        status: 'approved',
        insertedAt: '2026-01-01',
      },
      {
        objectId: 'root-b',
        comment: 'root b',
        url: '/b',
        nick: 'RootB',
        status: 'approved',
        insertedAt: '2026-01-01',
      },
    );
  };

  it('rejects cross-page and dangling replies, then accepts a corrected retry', async () => {
    const env = setup();
    seedPages(env);

    await expect(
      env.core.comment.create(
        { comment: 'cross page', url: '/a', pid: 'root-b', rid: 'root-b' },
        context(),
      ),
    ).rejects.toThrow('VALIDATION_ERROR');
    await expect(
      env.core.comment.create({ comment: 'missing parent', url: '/a', pid: 'gone' }, context()),
    ).rejects.toThrow('VALIDATION_ERROR');
    await expect(
      env.core.comment.create(
        { comment: 'conflict', url: '/a', pid: 'root-a', rid: 'root-b' },
        context(),
      ),
    ).rejects.toThrow('VALIDATION_ERROR');
    await expect(
      env.core.comment.create({ comment: 'no parent', url: '/a', rid: 'root-a' }, context()),
    ).rejects.toThrow('VALIDATION_ERROR');
    expect(env.Comment.rows).toHaveLength(2);

    const reply = await env.core.comment.create(
      { comment: 'retry', url: '/a', pid: 'root-a' },
      context(),
    );
    expect(reply).toMatchObject({ pid: 'root-a', rid: 'root-a' });

    const { data } = await env.core.comment.list({ path: '/a' }, context());
    expect(data).toHaveLength(1);
    expect(data[0].children).toEqual([
      expect.objectContaining({
        pid: 'root-a',
        rid: 'root-a',
        reply_user: expect.objectContaining({ nick: 'RootA' }),
      }),
    ]);
    const other = await env.core.comment.list({ path: '/b' }, context());
    expect(other.data[0].children).toHaveLength(0);
  });

  it('derives the root from the parent when rid is omitted', async () => {
    const env = setup();
    seedPages(env);
    await env.core.comment.create(
      { comment: 'child', url: '/a', pid: 'root-a', rid: 'root-a' },
      context(administrator),
    );
    const child = env.Comment.rows.find(({ comment }) => comment === 'child')!;
    const nested = await env.core.comment.create(
      { comment: 'nested', url: '/a', pid: child.objectId },
      context(administrator),
    );
    expect(nested).toMatchObject({ pid: child.objectId, rid: 'root-a' });
  });

  it('hides replies of hidden roots from recent lists until the root returns', async () => {
    const env = setup();
    seedPages(env);
    const reply = await env.core.comment.create(
      { comment: 'child', url: '/a', pid: 'root-a', rid: 'root-a' },
      context(administrator),
    );

    const before = await env.core.comment.listRecent({ count: 10 }, context());
    expect(before.map(({ objectId }) => objectId)).toContain(reply.objectId);

    await env.core.comment.update(
      { objectId: 'root-a', data: { status: 'waiting' } },
      context(administrator),
    );
    const thread = await env.core.comment.list({ path: '/a' }, context());
    expect(thread.data).toHaveLength(0);
    const recent = await env.core.comment.listRecent({ count: 10 }, context());
    expect(recent.map(({ objectId }) => objectId)).toStrictEqual(['root-b']);

    await env.core.comment.update(
      { objectId: 'root-a', data: { status: 'approved' } },
      context(administrator),
    );
    const restored = await env.core.comment.listRecent({ count: 10 }, context());
    expect(restored.map(({ objectId }) => objectId)).toStrictEqual(
      before.map(({ objectId }) => objectId),
    );
  });

  it('keeps own replies to hidden roots visible to their author', async () => {
    const env = setup();
    env.Users.rows.push({ ...guest });
    env.Comment.rows.push(
      {
        objectId: 'root',
        comment: 'root',
        url: '/a',
        status: 'waiting',
        user_id: guest.objectId,
        insertedAt: '2026-01-01',
      },
      {
        objectId: 'child',
        comment: 'child',
        url: '/a',
        pid: 'root',
        rid: 'root',
        status: 'approved',
        user_id: guest.objectId,
        insertedAt: '2026-01-02',
      },
    );
    await expect(env.core.comment.listRecent({ count: 10 }, context())).resolves.toHaveLength(0);
    await expect(env.core.comment.listRecent({ count: 10 }, context(guest))).resolves.toHaveLength(
      2,
    );
  });

  it('repairs a page in resumable batches without touching other pages', async () => {
    const env = setup();
    env.Comment.rows.push(
      {
        objectId: 'root-a',
        comment: 'root a',
        url: '/a',
        status: 'approved',
        insertedAt: '2026-01-01',
      },
      {
        objectId: 'reply-ok',
        comment: 'ok',
        url: '/a',
        pid: 'root-a',
        rid: 'root-a',
        status: 'approved',
        insertedAt: '2026-01-02',
      },
      {
        objectId: 'reply-cross',
        comment: 'cross',
        url: '/a',
        pid: 'root-b',
        rid: 'root-b',
        status: 'approved',
        insertedAt: '2026-01-03',
      },
      {
        objectId: 'reply-orphan',
        comment: 'orphan',
        url: '/a',
        pid: 'gone',
        rid: 'gone',
        status: 'approved',
        insertedAt: '2026-01-04',
      },
      {
        objectId: 'reply-conflict',
        comment: 'conflict',
        url: '/a',
        pid: 'reply-ok',
        rid: 'wrong',
        status: 'approved',
        insertedAt: '2026-01-05',
      },
      {
        objectId: 'reply-dangling',
        comment: 'dangling',
        url: '/a',
        rid: 'root-a',
        status: 'approved',
        insertedAt: '2026-01-06',
      },
      {
        objectId: 'bad-parent',
        comment: 'bad parent',
        url: '/a',
        pid: 'gone',
        rid: 'root-b',
        status: 'approved',
        insertedAt: '2026-01-07',
      },
      {
        objectId: 'bad-child',
        comment: 'bad child',
        url: '/a',
        pid: 'bad-parent',
        rid: 'root-b',
        status: 'approved',
        insertedAt: '2026-01-08',
      },
      {
        objectId: 'chain-parent',
        comment: 'chain parent',
        url: '/a',
        pid: 'root-a',
        rid: 'stale-root',
        status: 'approved',
        insertedAt: '2026-01-09',
      },
      {
        objectId: 'chain-child',
        comment: 'chain child',
        url: '/a',
        pid: 'chain-parent',
        rid: 'stale-root',
        status: 'approved',
        insertedAt: '2026-01-10',
      },
      {
        objectId: 'root-b',
        comment: 'root b',
        url: '/b',
        status: 'approved',
        insertedAt: '2026-01-01',
      },
      {
        objectId: 'reply-b',
        comment: 'b',
        url: '/b',
        pid: 'root-b',
        rid: 'root-b',
        status: 'approved',
        insertedAt: '2026-01-02',
      },
    );

    await expect(env.core.comment.repair({ url: '/a' }, context())).rejects.toThrow();
    await expect(env.core.comment.repair({ url: '/a' }, context(guest))).rejects.toThrow();
    await expect(
      env.core.comment.repair({ url: '/a', offset: -1 }, context(administrator)),
    ).rejects.toThrow('VALIDATION_ERROR');

    const first = await env.core.comment.repair({ url: '/a', limit: 3 }, context(administrator));
    expect(first).toMatchObject({ done: false, offset: 0, nextOffset: 3, scanned: 3 });
    const second = await env.core.comment.repair(
      { url: '/a', offset: first.nextOffset, limit: 3 },
      context(administrator),
    );
    expect(second).toMatchObject({ done: false, offset: 3, nextOffset: 6, scanned: 3 });
    const third = await env.core.comment.repair(
      { url: '/a', offset: second.nextOffset, limit: 3 },
      context(administrator),
    );
    expect(third).toMatchObject({ done: false, offset: 6, nextOffset: 9, scanned: 3 });
    const fourth = await env.core.comment.repair(
      { url: '/a', offset: third.nextOffset, limit: 3 },
      context(administrator),
    );
    expect(fourth).toMatchObject({ done: true, offset: 9, scanned: 1 });
    const batches = [first, second, third, fourth];

    const repaired = batches.flatMap((batch) => batch.repaired);
    const quarantined = batches.flatMap((batch) => batch.quarantined);
    expect(repaired).toStrictEqual([
      { objectId: 'reply-conflict', rid: 'root-a' },
      { objectId: 'chain-parent', rid: 'root-a' },
      { objectId: 'chain-child', rid: 'root-a' },
    ]);
    expect(quarantined).toStrictEqual(
      expect.arrayContaining([
        { objectId: 'reply-cross', reason: 'cross-page-parent' },
        { objectId: 'reply-orphan', reason: 'parent-missing' },
        { objectId: 'reply-dangling', reason: 'parent-missing' },
        { objectId: 'bad-parent', reason: 'parent-missing' },
        { objectId: 'bad-child', reason: 'cross-page-root' },
      ]),
    );

    const byId = (id: string) => env.Comment.rows.find((row) => row.objectId === id)!;
    expect(byId('reply-cross')).toMatchObject({
      status: 'waiting',
      quarantine: 'cross-page-parent',
    });
    expect(byId('reply-orphan')).toMatchObject({ status: 'waiting', quarantine: 'parent-missing' });
    expect(byId('reply-conflict')).toMatchObject({ rid: 'root-a', status: 'approved' });
    expect(byId('reply-ok')).toMatchObject({ rid: 'root-a', status: 'approved' });

    // Cleaning page /a must not touch page /b's discussion.
    expect(byId('root-b')).toMatchObject({ status: 'approved' });
    expect(byId('reply-b')).toMatchObject({ status: 'approved', rid: 'root-b' });

    // Quarantined replies no longer leak into recent lists.
    const recent = await env.core.comment.listRecent({ count: 20 }, context());
    const recentIds = recent.map(({ objectId }) => objectId);
    expect(recentIds).toEqual(
      expect.arrayContaining(['root-a', 'root-b', 'reply-ok', 'reply-conflict', 'reply-b']),
    );
    expect(recentIds).not.toContain('reply-cross');
    expect(recentIds).not.toContain('reply-orphan');

    // A resumed run over the same page is idempotent.
    const again = await env.core.comment.repair({ url: '/a' }, context(administrator));
    expect(again.done).toBe(true);
    expect(again.repaired).toStrictEqual([]);
    expect(byId('reply-cross')).toMatchObject({
      status: 'waiting',
      quarantine: 'cross-page-parent',
    });
  });
});

describe('oauth input boundaries', () => {
  it.each(['_string', 'github?redirect=https://example.com', '../github', 'unknown'])(
    'rejects provider %s before authorization',
    async (type) => {
      const env = setup();
      await expect(env.core.oauth.authorize({ type, code: 'c' }, context())).rejects.toThrow(
        'OAUTH_FAILED',
      );
      expect(env.services.oauth.authorize).not.toHaveBeenCalled();
      expect(env.Users.select).not.toHaveBeenCalled();
    },
  );

  it.each([
    { id: ['IN', []] },
    { id: { $ne: null } },
    { id: true },
    { id: 'valid', email: ['exp', '1'] },
  ])('rejects malformed provider profiles', async (profile) => {
    const env = setup();
    env.services.oauth.authorize.mockResolvedValueOnce(profile as any);
    await expect(
      env.core.oauth.authorize({ type: 'github', code: 'c' }, context()),
    ).rejects.toThrow('OAUTH_FAILED');
    expect(env.Users.select).not.toHaveBeenCalled();
    expect(env.services.token.sign).not.toHaveBeenCalled();
  });
});

describe('untrusted query values', () => {
  it.each(['link', 'mail', 'nick', 'pid', 'rid', 'ua', 'at'])(
    'rejects array-valued %s before storage',
    async (field) => {
      const env = setup();
      await expect(
        env.core.comment.create(
          { comment: 'hello', url: '/post', [field]: ['exp', '1'] },
          context(),
        ),
      ).rejects.toThrow('VALIDATION_ERROR');
      expect(env.Comment.select).not.toHaveBeenCalled();
      expect(env.Comment.rows).toHaveLength(0);
    },
  );

  it('rejects query operators in edits and two-factor lookups', async () => {
    const env = setup();
    await expect(
      env.core.comment.update(
        { objectId: 'one', data: { comment: ['exp', '1'] as any } },
        context(guest),
      ),
    ).rejects.toThrow('VALIDATION_ERROR');
    await expect(
      env.core.auth.getTwoFactorStatus({ email: ['exp', '1'] as any }, context()),
    ).rejects.toThrow('VALIDATION_ERROR');
    await expect(
      env.core.comment.update(
        { objectId: 'one', data: { like: ['exp', '1'] as any } },
        context(guest),
      ),
    ).rejects.toThrow('VALIDATION_ERROR');
    expect(env.Comment.select).not.toHaveBeenCalled();
    expect(env.Users.select).not.toHaveBeenCalled();
  });
});

describe('hidden comment likes', () => {
  it.each(['waiting', 'spam'])(
    'prevents public access to %s comments through likes',
    async (status) => {
      const env = setup();
      env.Comment.rows.push({
        objectId: 'hidden',
        insertedAt: '2026-01-01',
        comment: 'secret',
        url: '/post',
        status,
        user_id: guest.objectId,
        like: 0,
      });
      await expect(
        env.core.comment.update({ objectId: 'hidden', data: { like: true } }, context()),
      ).rejects.toThrow('FORBIDDEN');
      await expect(
        env.core.comment.update(
          { objectId: 'hidden', data: { like: false } },
          context({ ...guest, objectId: 'other' }),
        ),
      ).rejects.toThrow('FORBIDDEN');
      expect(env.Comment.rows[0].like).toBe(0);
      await expect(
        env.core.comment.update({ objectId: 'hidden', data: { like: true } }, context(guest)),
      ).resolves.toBeDefined();
      await expect(
        env.core.comment.update(
          { objectId: 'hidden', data: { like: true } },
          context(administrator),
        ),
      ).resolves.toBeDefined();
    },
  );
});

describe('public comment like compatibility', () => {
  it.each(['approved', undefined, ''])('allows public likes with status %s', async (status) => {
    const env = setup();
    env.Comment.rows.push({
      objectId: 'public',
      comment: 'visible',
      url: '/post',
      insertedAt: '2026-01-01',
      status,
      like: 0,
    });
    await expect(
      env.core.comment.update({ objectId: 'public', data: { like: true } }, context()),
    ).resolves.toBeDefined();
    expect(env.Comment.rows[0].like).toBe(1);
  });
});

describe('registration account state', () => {
  it.each(['banned', 'administrator', 'guest'])(
    'does not overwrite an existing %s account',
    async (type) => {
      const env = setup();
      env.Users.rows.push({ ...guest, type, password: 'original' });
      await expect(
        env.core.user.register({ email: guest.email, password: 'replacement' }, context()),
      ).rejects.toThrow('USER_EXIST');
      expect(env.Users.rows[0]).toMatchObject({ type, password: 'original' });
    },
  );
});

describe('password reset origin', () => {
  it('uses the configured origin despite a forged request host', async () => {
    const env = setup();
    env.Users.rows.push({ ...guest });
    await env.core.auth.requestPasswordReset(
      { email: guest.email },
      {
        ...context(),
        serverUrl: 'https://attacker.example',
        headers: { host: 'attacker.example' },
      },
    );
    const url = new URL(env.services.notification.passwordReset.mock.calls[0][1]);
    expect(url.origin).toBe('https://example.com');
    expect(url.pathname).toBe('/ui/profile');
  });

  it.each([undefined, 'file:///tmp/reset', 'https://user@server.example'])(
    'fails closed without a valid canonical URL',
    async (serverUrl) => {
      const env = setup({ config: { serverUrl } });
      env.Users.rows.push({ ...guest });
      await expect(
        env.core.auth.requestPasswordReset({ email: guest.email }, context()),
      ).rejects.toThrow('SERVER_URL_REQUIRED');
      expect(env.services.notification.passwordReset).not.toHaveBeenCalled();
      expect(env.services.token.sign).not.toHaveBeenCalled();
    },
  );
});
