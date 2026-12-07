/* oxlint-disable import/no-nodejs-modules, one-var, unicorn/prefer-import-meta-properties, no-promise-executor-return, unicorn/numeric-separators-style, prefer-const, prefer-destructuring, no-await-in-loop, unicorn/catch-error-name, no-empty-function */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverRequire = createRequire(path.join(repoRoot, 'packages', 'server', 'package.json'));
const speakeasy = serverRequire('speakeasy');
const { DatabaseSync } = await import('node:sqlite');

const port = Number(process.env.WALINE_2FA_PORT ?? 9123);
const baseUrl = `http://127.0.0.1:${port}`;
const email = 'security-owner@example.test';
const password = 'Correct horse battery staple 2026';
const dataDir = path.join(os.tmpdir(), `waline-2fa-e2e-${Date.now()}-${process.pid}`);
const dbPath = path.join(dataDir, 'waline.sqlite');
const reportPath = path.join(os.tmpdir(), 'waline-2fa-replacement-report.json');

const oauthStub = createServer((_request, response) => {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ services: [] }));
});
await new Promise((resolve) => oauthStub.listen(0, '127.0.0.1', resolve));
const oauthPort = oauthStub.address().port;

const checks = [];
const check = (name, condition, details = {}) => {
  const result = { name, ok: Boolean(condition), details };
  checks.push(result);
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}`);
  if (!condition) throw new Error(`Verification failed: ${name}`, { cause: details });
};

const fingerprint = (secret) => createHash('sha256').update(secret).digest('hex').slice(0, 16);
const totp = (secret) => speakeasy.totp({ secret, encoding: 'base32' });

const requestJson = async (method, route, body, token) => {
  const url = new URL(`${baseUrl}${route}`);
  url.searchParams.set('lang', 'zh-CN');
  const headers = {
    'content-type': 'application/json',
    referer: baseUrl,
  };
  if (token) headers.authorization = `Bearer ${token}`;

  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Keep the raw response for diagnostic output.
  }
  return { status: response.status, json, text };
};

const waitForServer = async (label) => {
  const deadline = Date.now() + 60_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/token?lang=en-US`);
      if (response.status > 0) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`Server ${label} did not become ready`, { cause: lastError });
};

const startServer = async (label) => {
  await mkdir(dataDir, { recursive: true });
  const logStream = createWriteStream(path.join(dataDir, `server-${label}.log`));
  const child = spawn(process.execPath, [path.join(repoRoot, 'scripts', '2fa-e2e-server.mjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      SQLITE_PATH: dataDir,
      JWT_TOKEN: 'waline-2fa-e2e-jwt-secret',
      PORT: String(port),
      OAUTH_URL: `http://127.0.0.1:${oauthPort}/oauth-services`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  let stopPromise;
  child.stdout.on('data', (chunk) => {
    logs += chunk.toString();
    logStream.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    logs += chunk.toString();
    logStream.write(chunk);
  });

  await waitForServer(label);
  return {
    child,
    logs: () => logs,
    stop() {
      if (!stopPromise) {
        stopPromise = (async () => {
          await new Promise((resolve) => {
            child.once('exit', resolve);
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
          });
          await new Promise((resolve) => logStream.end(resolve));
        })();
      }

      return stopPromise;
    },
  };
};

const openDb = () => new DatabaseSync(dbPath);

const readUserSecret = (db = openDb()) => {
  try {
    const row = db.prepare('SELECT "2fa" AS secret FROM wl_Users WHERE email = ?').get(email);
    return row?.secret ?? null;
  } finally {
    if (db) db.close();
  }
};

const readChallenge = (challengeId, db = openDb()) => {
  try {
    return db.prepare('SELECT * FROM wl_TwoFactorChallenge WHERE challengeId = ?').get(challengeId);
  } finally {
    if (db) db.close();
  }
};

const initializeDatabase = async () => {
  await mkdir(dataDir, { recursive: true });
  const schema = await readFile(path.join(repoRoot, 'assets', 'waline.sqlite.sql'), 'utf8');
  const challengeSchema = `
CREATE TABLE IF NOT EXISTS "wl_TwoFactorChallenge" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "challengeId" TEXT NOT NULL UNIQUE,
  "userId" TEXT NOT NULL,
  "sessionHash" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "secret" TEXT,
  "otpauthUrl" TEXT,
  "previousSecret" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TEXT NOT NULL,
  "createdAt" DATETIME DEFAULT (datetime('now', 'localtime')),
  "updatedAt" DATETIME DEFAULT (datetime('now', 'localtime')),
  "claimedAt" DATETIME,
  "committedAt" DATETIME,
  "canceledAt" DATETIME,
  "lastFailureAt" DATETIME,
  "error" TEXT
);
CREATE INDEX IF NOT EXISTS "idx_two_factor_challenge_session"
  ON "wl_TwoFactorChallenge" ("userId", "sessionHash", "status");
`;
  const db = openDb();
  try {
    db.exec(schema);
    db.exec(challengeSchema);
  } finally {
    db.close();
  }
};

let server;
let sessionToken;
let oldSecret;
let newSecret;
let challengeId;

try {
  await initializeDatabase();
  console.log(`Database: ${dbPath}`);

  server = await startServer('phase-1');

  const register = await requestJson('POST', '/api/user', {
    email,
    password,
    display_name: 'Security Owner',
    url: 'https://example.test/owner',
    label: 'owner',
  });
  check('registration creates the first administrator', register.json?.errno === 0, register.json);

  const login = await requestJson('POST', '/api/token', { email, password });
  check(
    'password login returns a session',
    login.json?.errno === 0 && Boolean(login.json.data?.token),
    login.json,
  );
  sessionToken = login.json.data.token;

  oldSecret = speakeasy.generateSecret({ length: 20 }).base32;
  let db = openDb();
  try {
    db.prepare('UPDATE wl_Users SET "2fa" = ? WHERE email = ?').run(oldSecret, email);
  } finally {
    db.close();
  }
  check('existing authenticator secret is seeded', readUserSecret() === oldSecret);

  const oldLoginBefore = await requestJson('POST', '/api/token', {
    email,
    password,
    code: totp(oldSecret),
  });
  check(
    'original authenticator works before replacement',
    oldLoginBefore.json?.errno === 0,
    oldLoginBefore.json,
  );

  const profileAttack = await requestJson(
    'PUT',
    '/api/user',
    {
      display_name: 'Security Owner Updated',
      url: 'https://example.test/owner',
      label: 'owner',
      email,
      '2fa': '',
    },
    sessionToken,
  );
  check('ordinary profile update succeeds', profileAttack.json?.errno === 0, profileAttack.json);
  check(
    'profile form cannot clear the active verification secret',
    readUserSecret() === oldSecret,
    { activeSecret: readUserSecret() },
  );

  const started = await requestJson(
    'POST',
    '/api/token/2fa',
    { action: 'start', operation: 'replace' },
    sessionToken,
  );
  check('replacement challenge is created', started.json?.errno === 0, started.json);
  challengeId = started.json.data.challengeId;
  newSecret = started.json.data.secret;
  check(
    'challenge binds operation and returns a new candidate secret',
    started.json.data.operation === 'replace' &&
      started.json.data.status === 'pending' &&
      Boolean(challengeId) &&
      newSecret !== oldSecret,
    started.json.data,
  );
  const challengeRowAfterStart = readChallenge(challengeId);
  check(
    'challenge is persisted with session hash and old secret snapshot',
    challengeRowAfterStart?.status === 'pending' &&
      challengeRowAfterStart.userId === String(login.json.data.objectId) &&
      challengeRowAfterStart.sessionHash.length === 64 &&
      challengeRowAfterStart.sessionHash !== sessionToken &&
      challengeRowAfterStart.previousSecret === oldSecret &&
      challengeRowAfterStart.secret === newSecret,
    challengeRowAfterStart,
  );

  const wrongCode = await requestJson(
    'POST',
    '/api/token/2fa',
    { action: 'confirm', challengeId, code: '111111', operation: 'replace' },
    sessionToken,
  );
  check('wrong confirmation code is rejected', wrongCode.json?.errno !== 0, wrongCode.json);
  check('failed confirmation leaves the old secret active', readUserSecret() === oldSecret);
  const failedChallenge = readChallenge(challengeId);
  check(
    'failed attempt is recorded but challenge remains pending',
    failedChallenge?.status === 'pending' && failedChallenge.attempts === 1,
    failedChallenge,
  );

  const oldLoginAfterFailure = await requestJson('POST', '/api/token', {
    email,
    password,
    code: totp(oldSecret),
  });
  check(
    'after wrong code and re-entry, original authenticator still logs in',
    oldLoginAfterFailure.json?.errno === 0 && Boolean(oldLoginAfterFailure.json.data?.token),
    oldLoginAfterFailure.json,
  );
  const oldRecovery = await requestJson(
    'GET',
    `/api/token/2fa?action=challenge&challengeId=${encodeURIComponent(challengeId)}`,
    undefined,
    sessionToken,
  );
  check(
    'recovery session can read the pending challenge after re-entry',
    oldRecovery.json?.errno === 0 && oldRecovery.json.data.status === 'pending',
    oldRecovery.json,
  );

  const correctCode = totp(newSecret);
  const confirmed = await requestJson(
    'POST',
    '/api/token/2fa',
    { action: 'confirm', challengeId, code: correctCode, operation: 'replace' },
    sessionToken,
  );
  check(
    'correct confirmation commits the replacement once',
    confirmed.json?.errno === 0 && confirmed.json.data.status === 'committed',
    confirmed.json,
  );
  check('active user secret switched to the new authenticator', readUserSecret() === newSecret, {
    activeSecret: readUserSecret(),
    expected: newSecret,
  });

  const duplicate = await requestJson(
    'POST',
    '/api/token/2fa',
    { action: 'confirm', challengeId, code: correctCode, operation: 'replace' },
    sessionToken,
  );
  check(
    'same challenge submission is consumed and rejected on replay',
    duplicate.json?.errno !== 0 && /CHALLENGE_CONSUMED/u.test(JSON.stringify(duplicate.json)),
    duplicate.json,
  );
  check('replay does not overwrite the committed new secret', readUserSecret() === newSecret);
  const committedRow = readChallenge(challengeId);
  check(
    'persisted challenge has exactly one committed state',
    committedRow?.status === 'committed' &&
      Boolean(committedRow.committedAt) &&
      committedRow.attempts === 1,
    committedRow,
  );

  console.log('Interrupting phase-1 server and reopening with the same SQLite database...');
  await server.stop();
  server = await startServer('phase-2');

  const recovery = await requestJson(
    'GET',
    `/api/token/2fa?action=challenge&challengeId=${encodeURIComponent(challengeId)}`,
    undefined,
    sessionToken,
  );
  check(
    'restarted recovery session returns the committed challenge',
    recovery.json?.errno === 0 && recovery.json.data.status === 'committed',
    recovery.json,
  );
  check(
    'recovery can compare old and new key fingerprints',
    recovery.json.data.previousSecretFingerprint === fingerprint(oldSecret) &&
      recovery.json.data.activeSecretFingerprint === fingerprint(newSecret) &&
      recovery.json.data.pendingSecretFingerprint === fingerprint(newSecret),
    recovery.json.data,
  );

  const oldLoginAfterRestart = await requestJson('POST', '/api/token', {
    email,
    password,
    code: totp(oldSecret),
  });
  check(
    'old authenticator no longer works after the committed replacement',
    oldLoginAfterRestart.json?.errno !== 0,
    oldLoginAfterRestart.json,
  );

  const newLoginAfterRestart = await requestJson('POST', '/api/token', {
    email,
    password,
    code: totp(newSecret),
  });
  check(
    'new authenticator works after process reopen',
    newLoginAfterRestart.json?.errno === 0 && Boolean(newLoginAfterRestart.json.data?.token),
    newLoginAfterRestart.json,
  );

  const finalRow = readChallenge(challengeId);
  check(
    'durable recovery record remains committed after restart',
    finalRow?.status === 'committed',
    finalRow,
  );

  const report = {
    generatedAt: new Date().toISOString(),
    dataDir,
    dbPath,
    reportPath,
    email,
    challengeId,
    oldSecretFingerprint: fingerprint(oldSecret),
    newSecretFingerprint: fingerprint(newSecret),
    checks,
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(`Report written: ${reportPath}`);
  console.log(`Artifacts and server logs: ${dataDir}`);
} catch (error) {
  console.error(error instanceof Error ? error.stack : error);
  if (server) {
    try {
      const logs = server.logs();
      await writeFile(path.join(dataDir, 'failure.log'), logs, 'utf8');
    } catch {
      // Ignore report/log write failures while failing the verification.
    }
  }
  await writeFile(
    reportPath,
    JSON.stringify(
      { generatedAt: new Date().toISOString(), checks, error: String(error) },
      null,
      2,
    ),
    'utf8',
  ).catch(() => {});
  process.exitCode = 1;
} finally {
  if (server) await server.stop().catch(() => {});
  await new Promise((resolve) => oauthStub.close(resolve));
}
