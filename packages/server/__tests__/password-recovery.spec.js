// oxlint-disable vitest/no-hooks
// oxlint-disable vitest/max-expects
import http from 'node:http';
import { createRequire } from 'node:module';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sendMail = vi.fn();

process.env.JWT_TOKEN = 'test-jwt-secret';
process.env.GITHUB_TOKEN = 'test-github-token';
process.env.SERVER_URL = 'https://example.com';
process.env.SMTP_HOST = 'smtp.example.com';
process.env.SMTP_USER = 'sender@example.com';
delete process.env.SQLITE_PATH;

const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken');
const main = require('../index.js');

const oauthUrl = 'https://oauth.example.com';
const originalFetch = globalThis.fetch;
const users = [];
const comments = [];

const matches = (row, where) =>
  Object.entries(where).every(([key, expected]) => {
    if (Array.isArray(expected)) {
      const [operator, value] = expected;
      return operator === '!=' ? row[key] !== value : value.includes(row[key]);
    }

    return row[key] === expected;
  });

const handler = main({
  oauthUrl,
  customModel: (modelName) => {
    if (modelName === 'Comment') {
      return {
        select: vi.fn(async (where = {}) => comments.filter((row) => matches(row, where))),
        count: vi.fn(async (where = {}, options = {}) =>
          options.group ? [] : comments.filter((row) => matches(row, where)).length,
        ),
        add: vi.fn(async (row) => {
          const saved = { objectId: `comment-${comments.length + 1}`, ...row };
          comments.push(saved);
          return saved;
        }),
        update: vi.fn(async () => []),
        delete: vi.fn(async () => undefined),
      };
    }

    if (modelName !== 'Users') return;

    return {
      select: vi.fn(async (where = {}) => users.filter((row) => matches(row, where))),
      add: vi.fn(async (row) => {
        const saved = { objectId: `user-${users.length + 1}`, ...row };
        users.push(saved);
        return saved;
      }),
      update: vi.fn(async (data, where) => {
        const rows = users.filter((row) => matches(row, where));
        rows.forEach((row) => Object.assign(row, data));
        return rows;
      }),
      count: vi.fn(async () => users.length),
      delete: vi.fn(async () => undefined),
    };
  },
});

describe('password recovery API', () => {
  let port, registration, server;

  const request = (method, path, body) =>
    fetch(`http://localhost:${port}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Referer: 'https://example.com',
      },
      body: JSON.stringify(body),
    }).then((response) => response.json().then((data) => ({ response, data })));

  beforeAll(async () => {
    think.app.services.notify = class MockNotify {
      transporter = { sendMail };
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
      if (url === oauthUrl || String(url).startsWith(oauthUrl)) {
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

  beforeEach(async () => {
    sendMail.mockReset();
    users.splice(0);
    comments.splice(0);

    registration = await request('POST', '/api/user', {
      email: 'guest@example.com',
      password: 'old-password',
      display_name: 'Guest',
      url: 'https://example.com',
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    delete process.env.JWT_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.SERVER_URL;
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  it('retries delivery, consumes the link once, revokes old sessions and accepts the new password', async () => {
    expect(registration.data.errno).toBe(0);

    const loginBefore = await request('POST', '/api/token', {
      email: 'guest@example.com',
      password: 'old-password',
    });
    expect(loginBefore.data.errno).toBe(0);

    sendMail.mockRejectedValueOnce(new Error('SMTP temporary failure'));
    const failedRequest = await request('PUT', '/api/user/password', {
      email: 'guest@example.com',
    });
    expect(failedRequest.data.errno).not.toBe(0);

    sendMail.mockResolvedValueOnce({ messageId: 'sent-2' });
    const retryRequest = await request('PUT', '/api/user/password', {
      email: 'guest@example.com',
    });
    expect(retryRequest.data.errno).toBe(0);

    const resetUrl = new URL(
      sendMail.mock.calls.at(-1)[0].html.match(/href="(?<url>[^"]+)"/u).groups.url,
    );
    const recoveryToken = resetUrl.searchParams.get('token');
    expect(jwt.decode(recoveryToken)).toMatchObject({ purpose: 'password_recovery' });

    const profileWithRecovery = await fetch(
      `http://localhost:${port}/api/token?token=${encodeURIComponent(recoveryToken)}`,
      { headers: { Referer: 'https://example.com' } },
    ).then((response) => response.json());
    expect(profileWithRecovery.data).toStrictEqual({});

    const commentWithRecovery = await fetch(
      `http://localhost:${port}/api/comment?path=/reset&token=${encodeURIComponent(recoveryToken)}`,
      { headers: { Referer: 'https://example.com' } },
    ).then((response) => response.json());
    expect(commentWithRecovery.data).toMatchObject({ count: 0, data: [] });

    const managementWithRecovery = await fetch(
      `http://localhost:${port}/api/user?email=guest%40example.com&token=${encodeURIComponent(
        recoveryToken,
      )}`,
      { headers: { Referer: 'https://example.com' } },
    );
    expect(managementWithRecovery.status).toBe(401);

    const resetResponse = await request('POST', '/api/user/password', {
      token: recoveryToken,
      password: 'new-password',
    });
    expect(resetResponse.data.errno).toBe(0);

    const reusedResponse = await request('POST', '/api/user/password', {
      token: recoveryToken,
      password: 'another-password',
    });
    expect(reusedResponse.data.errno).not.toBe(0);

    const oldProfile = await fetch(
      `http://localhost:${port}/api/token?token=${encodeURIComponent(loginBefore.data.data.token)}`,
      { headers: { Referer: 'https://example.com' } },
    ).then((response) => response.json());
    expect(oldProfile.data).toStrictEqual({});

    const oldPasswordLogin = await request('POST', '/api/token', {
      email: 'guest@example.com',
      password: 'old-password',
    });
    expect(oldPasswordLogin.data.errno).not.toBe(0);

    const newPasswordLogin = await request('POST', '/api/token', {
      email: 'guest@example.com',
      password: 'new-password',
    });
    expect(newPasswordLogin.data).toMatchObject({
      errno: 0,
      data: { token: expect.any(String) },
    });
  });

  it('rejects an expired recovery link without restoring access', async () => {
    expect(registration.data.errno).toBe(0);

    sendMail.mockResolvedValueOnce({ messageId: 'sent' });
    await request('PUT', '/api/user/password', { email: 'guest@example.com' });

    const resetUrl = new URL(
      sendMail.mock.calls[0][0].html.match(/href="(?<url>[^"]+)"/u).groups.url,
    );
    const payload = jwt.decode(resetUrl.searchParams.get('token'));
    const expiredToken = jwt.sign(
      {
        ...payload,
        iat: Math.floor(Date.now() / 1000) - 7200,
        exp: Math.floor(Date.now() / 1000) - 3600,
      },
      'test-jwt-secret',
    );

    const response = await request('POST', '/api/user/password', {
      token: expiredToken,
      password: 'new-password',
    });

    expect(response.data.errno).not.toBe(0);
    const login = await request('POST', '/api/token', {
      email: 'guest@example.com',
      password: 'old-password',
    });
    expect(login.data.errno).toBe(0);
  });
});
