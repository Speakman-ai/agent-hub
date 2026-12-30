/** A Hub with a mail relay beside its edge, and the relay itself with a faked mail service. */
import express from 'express';
import { mkdtempSync, rmSync } from 'fs';
import type http from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { vi } from 'vitest';
import { openRelayDb } from '../mail-relay/relay-db.js';
import { createHubLink } from '../mail-relay/relay-hub.js';
import { createMailRelay, type MailRelay, type OutgoingMail } from '../mail-relay/relay.js';
import createProductionMailRelayRoutes from '../routes/production-mail-relay.js';
import type { Project } from '../types.js';
import { setUpEdgeHub } from './production-edge.js';

export const MAIL_ENV: Record<string, string> = {
  AGENT_HUB_PRODUCTION_MAIL_URL: 'http://10.0.161.10:8025',
  AGENT_HUB_PRODUCTION_MAIL_UNSUBSCRIBE: '10.0.161.10:8026',
  AGENT_HUB_PRODUCTION_MAIL_TOKEN: 'relay-token',
  AGENT_HUB_PRODUCTION_MAIL_DAILY_LIMIT: '3',
};

export interface MailHub {
  relay: MailRelay;
  sent: OutgoingMail[];
  /** Hub and relay tell each other everything, and the relay sends what it may. */
  sync(): Promise<void>;
  /** The relay on an empty disk. */
  replaceRelay(): void;
  tearDown(): void;
}

export async function setUpMailHub(projects: () => Project[]): Promise<MailHub> {
  const hub = setUpEdgeHub();
  for (const [name, value] of Object.entries(MAIL_ENV)) vi.stubEnv(name, value);
  const app = express();
  app.use(
    createProductionMailRelayRoutes({
      projectIn: (_org, id) => projects().find((p) => p.id === id) ?? null,
      holdMs: 0,
    }),
  );
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = mkdtempSync(path.join(tmpdir(), 'mail-hub-'));
  const sent: OutgoingMail[] = [];
  let disks = 0;
  const open = () => {
    const db = openRelayDb(path.join(dir, `relay-${disks++}.db`));
    const relay = createMailRelay({
      db,
      transport: { send: async (m) => void sent.push(m) },
      log: () => {},
    });
    relay.setService({
      ...{ productionAccess: true, sending: true, baseVerified: true },
      ...{ perSecond: 50, perDay: 50_000, sentLastDay: 0 },
    });
    return {
      db,
      relay,
      link: createHubLink({ url, token: 'relay-token', relay, log: () => {} }),
    };
  };
  let current = open();
  return {
    get relay() {
      return current.relay;
    },
    sent,
    async sync() {
      for (let i = 0; i < 3; i++) {
        await current.link.pull();
        await current.relay.drain();
        await current.link.push();
      }
    },
    replaceRelay() {
      current.db.close();
      current = open();
    },
    tearDown() {
      server.close();
      current.db.close();
      rmSync(dir, { recursive: true, force: true });
      hub.tearDown();
    },
  };
}
