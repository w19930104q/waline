// oxlint-disable vitest/no-hooks, vitest/max-expects, vitest/prefer-strict-equal, vitest/prefer-expect-resolves
import http from 'node:http';
import { createRequire } from 'node:module';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

process.env.SQLITE_PATH = `/tmp/test-waline-reply-graph-${process.pid}.sqlite`;
process.env.JWT_TOKEN = 'test-jwt-secret';
process.env.AKISMET_KEY = 'false';

const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken');
const main = require('../index.js');

const matches = (row, where) => {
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

class MemoryModel {
  constructor(rows = []) {
    this.rows = rows;
  }

  async select(where = {}, options = {}) {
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
      Object.fromEntries(['objectId', ...options.field].map((field) => [field, row[field]])),
    );
  }

  async count(where = {}, options = {}) {
    const result = this.rows.filter((row) => matches(row, where));
    if (!options.group) return result.length;
    const groups = new Map();
    for (const row of result) {
      const key = options.group.map((field) => row[field] ?? '').join('|');
      const group = groups.get(key) ?? { count: 0 };
      group.count += 1;
      for (const field of options.group) group[field] = row[field];
      groups.set(key, group);
    }
    return [...groups.values()];
  }

  async add(data) {
    const row = { objectId: `new-${this.rows.length}`, ...data };
    this.rows.push(row);
    return row;
  }

  async update(data, where) {
    const rows = this.rows.filter((row) => matches(row, where));
    for (const row of rows) Object.assign(row, typeof data === 'function' ? data(row) : data);
    return rows;
  }

  async delete(where) {
    this.rows = this.rows.filter((row) => !matches(row, where));
  }
}

const commentModel = new MemoryModel([
  {
    objectId: 'rootA',
    comment: 'root of page a',
    url: '/page-a',
    nick: 'RootA',
    mail: 'root-a@example.com',
    status: 'approved',
    insertedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    objectId: 'rootB',
    comment: 'root of page b',
    url: '/page-b',
    nick: 'RootB',
    mail: 'root-b@example.com',
    status: 'approved',
    insertedAt: '2026-01-01T00:00:00.000Z',
  },
]);
const usersModel = new MemoryModel([
  {
    objectId: 'admin',
    email: 'admin@example.com',
    display_name: 'Admin',
    type: 'administrator',
    password: 'hash',
  },
]);

const oauthUrl = 'https://oauth.example.com';
const originalFetch = globalThis.fetch;
const handler = main({
  oauthUrl,
  customModel: (modelName) => {
    if (modelName === 'Comment') return commentModel;
    if (modelName === 'Users') return usersModel;
  },
});
const adminToken = jwt.sign('admin', 'test-jwt-secret');
const adminHeaders = { authorization: `Bearer ${adminToken}` };

describe('reply graph API', () => {
  let port, server;

  beforeAll(async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
      if (url === oauthUrl) {
        return Promise.resolve(Response.json({ services: [] }));
      }

      return originalFetch(url, options);
    });
    server = http.createServer(handler);
    await new Promise((resolve) => {
      server.listen(0, resolve);
    });
    ({ port } = server.address());
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    delete process.env.SQLITE_PATH;
    delete process.env.JWT_TOKEN;
    delete process.env.AKISMET_KEY;
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  const api = (path, options = {}) =>
    fetch(`http://localhost:${port}/api${path}`, {
      ...options,
      headers: { 'content-type': 'application/json', ...options.headers },
    });
  const json = async (response) => {
    expect(response.status).toBe(200);
    return response.json();
  };

  it('rejects a cross-page reply, then accepts the corrected retry', async () => {
    const crossPage = await json(
      await api('/comment', {
        method: 'POST',
        body: JSON.stringify({
          comment: 'reply via wrong page',
          url: '/page-a',
          pid: 'rootB',
          rid: 'rootB',
          nick: 'Guest',
          mail: 'guest@example.com',
        }),
      }),
    );
    expect(crossPage).toMatchObject({ field: 'pid', rule: 'samePage' });
    expect(commentModel.rows).toHaveLength(2);

    const retry = await json(
      await api('/comment', {
        method: 'POST',
        body: JSON.stringify({
          comment: 'reply on the right page',
          url: '/page-a',
          pid: 'rootA',
          rid: 'rootA',
          nick: 'Guest',
          mail: 'guest@example.com',
        }),
      }),
    );
    expect(retry.errno).toBe(0);
    expect(retry.data).toMatchObject({ pid: 'rootA', rid: 'rootA', url: '/page-a' });

    const thread = await json(await api('/comment?path=/page-a'));
    expect(thread.data.count).toBe(2);
    expect(thread.data.data).toHaveLength(1);
    expect(thread.data.data[0].children).toEqual([
      expect.objectContaining({
        pid: 'rootA',
        rid: 'rootA',
        reply_user: expect.objectContaining({ nick: 'RootA' }),
      }),
    ]);

    const otherThread = await json(await api('/comment?path=/page-b'));
    expect(otherThread.data.data[0].children).toHaveLength(0);
  });

  it('stops exposing replies of a hidden root in recent comments and RSS', async () => {
    const replyId = commentModel.rows.find(({ pid }) => pid === 'rootA').objectId;

    const hide = await json(
      await api('/comment/rootA', {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ status: 'waiting' }),
      }),
    );
    expect(hide.errno).toBe(0);

    const thread = await json(await api('/comment?path=/page-a'));
    expect(thread.data.data).toHaveLength(0);

    const recent = await json(await api('/comment?type=recent&count=10'));
    expect(recent.data.map(({ objectId }) => objectId)).not.toContain(replyId);
    expect(recent.data.map(({ objectId }) => objectId)).toStrictEqual(['rootB']);

    const rss = await api('/comment/rss');
    expect(rss.status).toBe(200);
    const xml = await rss.text();
    expect(xml).not.toContain('reply on the right page');
    expect(xml).toContain('root of page b');

    const show = await json(
      await api('/comment/rootA', {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ status: 'approved' }),
      }),
    );
    expect(show.errno).toBe(0);

    const recentAfter = await json(await api('/comment?type=recent&count=10'));
    expect(recentAfter.data.map(({ objectId }) => objectId)).toContain(replyId);

    const rssAfter = await api('/comment/rss');
    expect(await rssAfter.text()).toContain('reply on the right page');
  });

  it('quarantines legacy broken replies per page through the repair endpoint', async () => {
    commentModel.rows.push(
      {
        objectId: 'legacyCross',
        comment: 'legacy cross page reply',
        mail: 'legacy-cross@example.com',
        url: '/page-a',
        pid: 'rootB',
        rid: 'rootB',
        status: 'approved',
        insertedAt: '2026-01-02T00:00:00.000Z',
      },
      {
        objectId: 'legacyOrphan',
        comment: 'legacy orphan reply',
        mail: 'legacy-orphan@example.com',
        url: '/page-a',
        pid: 'gone',
        rid: 'gone',
        status: 'approved',
        insertedAt: '2026-01-03T00:00:00.000Z',
      },
      {
        objectId: 'replyB',
        comment: 'reply on page b',
        mail: 'reply-b@example.com',
        url: '/page-b',
        pid: 'rootB',
        rid: 'rootB',
        status: 'approved',
        insertedAt: '2026-01-02T00:00:00.000Z',
      },
    );

    const denied = await api('/comment/repair', {
      method: 'POST',
      body: JSON.stringify({ url: '/page-a' }),
    });
    expect(denied.status).toBe(401);

    const repaired = await json(
      await api('/comment/repair', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ url: '/page-a' }),
      }),
    );
    expect(repaired.errno).toBe(0);
    expect(repaired.data.done).toBe(true);
    expect(repaired.data.quarantined).toStrictEqual(
      expect.arrayContaining([
        { objectId: 'legacyCross', reason: 'cross-page-parent' },
        { objectId: 'legacyOrphan', reason: 'parent-missing' },
      ]),
    );

    const byId = (id) => commentModel.rows.find((row) => row.objectId === id);
    expect(byId('legacyCross')).toMatchObject({ status: 'waiting' });
    expect(byId('legacyOrphan')).toMatchObject({ status: 'waiting' });
    expect(byId('rootB')).toMatchObject({ status: 'approved' });
    expect(byId('replyB')).toMatchObject({ status: 'approved', rid: 'rootB' });

    const recent = await json(await api('/comment?type=recent&count=20'));
    const recentIds = recent.data.map(({ objectId }) => objectId);
    expect(recentIds).not.toContain('legacyCross');
    expect(recentIds).not.toContain('legacyOrphan');
    expect(recentIds).toContain('replyB');
  });
});
