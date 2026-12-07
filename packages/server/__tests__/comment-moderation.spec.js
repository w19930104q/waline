// oxlint-disable vitest/no-hooks, vitest/max-expects
import http from 'node:http';
import { createRequire } from 'node:module';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

process.env.SQLITE_PATH = `/tmp/test-waline-moderation-${process.pid}.sqlite`;
process.env.JWT_TOKEN = 'test-jwt-secret';
process.env.AKISMET_KEY = 'test-akismet-key';
process.env.IPQPS = '0';

const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken');
const main = require('../index.js');

const { originalFetch } = vi.hoisted(() => ({ originalFetch: globalThis.fetch }));

const admin = {
  objectId: 'admin1',
  email: 'admin@example.com',
  display_name: 'Admin',
  type: 'administrator',
};
const adminToken = jwt.sign(admin.objectId, process.env.JWT_TOKEN);
const oauthUrl = 'https://oauth.example.com';

const matches = (row, where) =>
  Object.entries(where).every(([key, expected]) => {
    if (key === '_complex') return true;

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

const createMemoryModel = () => {
  const rows = [];
  let sequence = 0;

  return {
    rows,
    select: async (where = {}, options = {}) => {
      let result = rows.filter((row) => matches(row, where));

      if (options.desc) {
        result = [...result].sort((a, b) =>
          String(b[options.desc]).localeCompare(String(a[options.desc])),
        );
      }

      return result.slice(
        options.offset ?? 0,
        options.limit ? (options.offset ?? 0) + options.limit : undefined,
      );
    },
    count: async (where = {}) => rows.filter((row) => matches(row, where)).length,
    add: async (data) => {
      sequence += 1;

      const row = { objectId: `cmt${sequence}`, ...data };

      rows.push(row);

      return row;
    },
    update: async (data, where) => {
      const targets = rows.filter((row) => matches(row, where));

      for (const row of targets) {
        Object.assign(row, typeof data === 'function' ? data(row) : data);
      }

      return targets;
    },
    delete: async (where) => {
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        if (matches(rows[index], where)) rows.splice(index, 1);
      }
    },
  };
};

const commentModel = createMemoryModel();

const handler = main({
  oauthUrl,
  forbiddenWords: ['C++', '[blocked]', '/b(a|@)d/i', '/[broken/'],
  customModel: (modelName) => {
    if (modelName === 'Comment') return commentModel;

    if (modelName === 'Users') {
      return {
        select: async () => [admin],
        count: async () => 1,
      };
    }
  },
});

const AkismetService = require('../src/service/akismet.js');
const akismetCheck = vi.spyOn(AkismetService.prototype, 'check');
const NotifyService = require('../src/service/notify.js');

vi.spyOn(NotifyService.prototype, 'run').mockResolvedValue();

describe('comment moderation flow', () => {
  let port, server;

  const request = (method, path, body, token) =>
    fetch(`http://localhost:${port}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }).then((response) => response.json());

  const postComment = (comment) =>
    request('POST', '/api/comment', {
      nick: 'reader',
      mail: 'reader@example.com',
      comment,
      url: '/posts/hello/',
    });

  beforeAll(async () => {
    vi.stubGlobal('fetch', (url, options) => {
      if (typeof url === 'string' && url.startsWith(oauthUrl)) {
        return Promise.resolve({
          json: () => Promise.resolve({ services: [] }),
        });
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
    vi.unstubAllGlobals();
    delete process.env.SQLITE_PATH;
    delete process.env.JWT_TOKEN;
    delete process.env.AKISMET_KEY;
    delete process.env.IPQPS;
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  it('flags special-character words locally without a regex failure', async () => {
    akismetCheck.mockResolvedValue(false);

    const literal = await postComment('I write C++ every day');

    expect(literal.errno).toBe(0);
    expect(literal.data.status).toBe('spam');
    expect(literal.data.statusReason).toMatchObject({
      source: 'forbidden-words',
      pattern: 'C++',
      match: 'C++',
    });
    expect(literal.data.statusReason.policyVersion).toStrictEqual(expect.any(String));
    expect(akismetCheck).not.toHaveBeenCalled();

    const bracket = await postComment('this is [blocked] here');

    expect(bracket.data.status).toBe('spam');
    expect(bracket.data.statusReason).toMatchObject({
      source: 'forbidden-words',
      pattern: '[blocked]',
    });

    const expression = await postComment('such a b@d thing');

    expect(expression.data.statusReason).toMatchObject({
      source: 'forbidden-words',
      pattern: '/b(a|@)d/i',
      match: 'b@d',
    });

    // The broken `/[broken/` entry must not block legitimate comments.
    const clean = await postComment('a perfectly fine comment');

    expect(clean.errno).toBe(0);
    expect(clean.data.status).toBe('approved');
  });

  it('holds comments when remote detection cannot decide, then recovers', async () => {
    akismetCheck.mockReset();
    akismetCheck.mockRejectedValue(new Error('detection service unavailable'));

    const heldOne = await postComment('first unverifiable comment');

    expect(heldOne.errno).toBe(0);
    expect(heldOne.data.status).toBe('waiting');
    expect(heldOne.data.statusReason).toMatchObject({ source: 'spam-service-unavailable' });

    const heldTwo = await postComment('second unverifiable comment');

    expect(heldTwo.data.status).toBe('waiting');

    // The administrator sees the pending reason and the policy version.
    const waitingList = await request(
      'GET',
      '/api/comment?type=list&status=waiting',
      undefined,
      adminToken,
    );

    expect(waitingList.errno).toBe(0);
    expect(waitingList.data.policyVersion).toStrictEqual(expect.any(String));
    expect(waitingList.data.policyErrors).toStrictEqual([
      expect.objectContaining({ entry: '/[broken/' }),
    ]);
    expect(waitingList.data.data).toHaveLength(2);
    expect(waitingList.data.data[0].statusReason).toMatchObject({
      source: 'spam-service-unavailable',
    });

    // Recovery is not allowed to overwrite the manual decision made for the
    // second comment while detection was down.
    const manual = await request(
      'PUT',
      `/api/comment/${heldTwo.data.objectId}`,
      { status: 'approved' },
      adminToken,
    );

    expect(manual.errno).toBe(0);

    // Detection recovers: the first comment is clean, a fresh held comment
    // turns out to be spam, and the manual approval stands.
    akismetCheck.mockReset();
    akismetCheck.mockImplementation(async (comment) => comment.comment.includes('junk'));

    const heldThree = await postComment('third comment');

    expect(heldThree.data.status).toBe('approved');

    akismetCheck.mockRejectedValueOnce(new Error('still down for one'));
    const heldFour = await postComment('junk junk junk');

    expect(heldFour.data.status).toBe('waiting');

    const denied = await fetch(`http://localhost:${port}/api/comment/recheck`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect([401, 403]).toContain(denied.status);

    const recheck = await request('POST', '/api/comment/recheck', {}, adminToken);

    expect(recheck.errno).toBe(0);
    expect(recheck.data).toMatchObject({ total: 2, approved: 1, spam: 1, skipped: 0 });

    const byId = (id) => commentModel.rows.find((row) => row.objectId === id);

    expect(byId(heldOne.data.objectId)).toMatchObject({
      status: 'approved',
      statusReason: null,
    });
    expect(byId(heldFour.data.objectId)).toMatchObject({
      status: 'spam',
      statusReason: { source: 'spam-service' },
    });
    expect(byId(heldTwo.data.objectId)).toMatchObject({
      status: 'approved',
      statusReason: { source: 'manual' },
    });
  });
});
