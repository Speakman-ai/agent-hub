/** Starts the mail relay (`ops/mail-relay/Dockerfile`). */
import { readFileSync } from 'fs';
import { listen, appDoor, unsubscribeDoor } from './relay-http.js';
import { createHubLink } from './relay-hub.js';
import {
  lookAfterService,
  sesTransport,
  takeEvents,
  type MailServiceOptions,
} from './relay-aws.js';
import { openRelayDb } from './relay-db.js';
import { createMailRelay } from './relay.js';

const need = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const service: MailServiceOptions = {
  region: need('MAIL_REGION'),
  configurationSet: need('MAIL_CONFIGURATION_SET'),
  queueUrl: need('MAIL_QUEUE_URL'),
};
const relay = createMailRelay({
  db: openRelayDb(need('MAIL_DATABASE')),
  transport: sesTransport(service),
});

let looking: Promise<void> | null = null;
/** At most one at a time. */
function look(): Promise<void> {
  looking ??= lookAfterService(service, relay)
    .then(
      () => relay.setProblem(null),
      (err: unknown) => relay.setProblem(`The mail service could not be asked: ${message(err)}`),
    )
    .finally(() => (looking = null));
  return looking;
}

const hub = createHubLink({
  url: need('MAIL_HUB_URL'),
  token: readFileSync(need('MAIL_TOKEN_FILE'), 'utf8').trim(),
  relay,
  onConfig: () => void look(),
});

async function forever(what: string, step: () => Promise<number>): Promise<never> {
  for (;;) {
    let pause = 10_000;
    try {
      pause = await step();
    } catch (err) {
      console.error(`[mail-relay] ${what}: ${message(err)}`);
    }
    await wait(pause);
  }
}

const address = need('MAIL_ADDRESS');
await listen(appDoor(relay), { host: address, port: Number(need('MAIL_APP_PORT')) });
await listen(unsubscribeDoor(relay), {
  host: address,
  port: Number(need('MAIL_UNSUBSCRIBE_PORT')),
});
console.log('[mail-relay] started');

void forever('configuration', async () => ((await hub.pull()) ? 0 : 5000));
void forever('report', async () => ((await hub.push()) ? 500 : 5000));
void forever('sending', async () => (await relay.drain(), 1000));
void forever('events', async () => (await takeEvents(service, relay), 0));
void forever('mail service', async () => (await look(), 5 * 60_000));
void forever('tidying up', async () => (relay.tidy(), 60 * 60_000));
