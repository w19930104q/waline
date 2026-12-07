/* oxlint-disable import/no-nodejs-modules, unicorn/no-process-exit, unicorn/numeric-separators-style */
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const createWalineHandler = require('../packages/server/index.js');

const handler = createWalineHandler({});
const port = Number(process.env.PORT ?? 9101);
const server = http.createServer(handler);

server.listen(port, '127.0.0.1', () => {
  console.log(`2FA E2E server listening on http://127.0.0.1:${port}`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5_000).unref();
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
