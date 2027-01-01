/**
 * The visit counter on the production edge (`ops/edge/Dockerfile`). Caddy sends it each
 * request line over a socket on the machine, and it writes counts to a folder. It has no
 * network, and prints nothing about a request.
 */
import { chmodSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { createOutbox } from './counter-outbox.js';
import { createVisitCounter } from './visit-counter.js';

const need = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const socket = need('VISITS_SOCKET');
const counter = createVisitCounter();
const outbox = createOutbox(need('VISITS_DIR'), counter);

const server = createServer((connection) => {
  connection.on('error', () => {});
  createInterface({ input: connection }).on('line', counter.line);
});
rmSync(socket, { force: true });
server.listen(socket, () => {
  chmodSync(socket, 0o600);
  console.log('[visit-counter] started');
});

const problem = (err: unknown) =>
  console.error(`[visit-counter] the counts were not saved: ${(err as Error).message}`);
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    try {
      outbox.save();
    } catch (err) {
      problem(err);
    }
    process.exit(0);
  });
}
for (;;) {
  counter.tick(Date.now());
  try {
    outbox.tick(Date.now());
  } catch (err) {
    problem(err);
  }
  await new Promise((resolve) => setTimeout(resolve, 60_000));
}
