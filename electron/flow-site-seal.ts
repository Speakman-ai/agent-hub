/**
 * Seals over (placeholder, site, use) for recorded flows.
 *
 * When the person records a flow, main stamps each secret fill step with the
 * origin of the page they typed on, and each prompt answer with the origin of
 * the document that opened the prompt, plus an HMAC of (placeholder, origin,
 * fill or prompt) under
 * a key only this app holds (a file in userData, never in the session folder).
 * A flow run may type a stored secret (a credential request's or a skill
 * credential's value) only on a page at a sealed site. The agent can edit a
 * flow file, but it cannot make a seal: a site it changes no longer checks out,
 * and the run refuses to send the value there. A flow recorded on another
 * computer carries that computer's seals, so its secrets are asked for in the
 * Browser view instead.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { flowSiteSealInput, type FlowSealUse } from '../shared/utils/devtoolsFlows.js';

export const FLOW_SEAL_KEY_BYTES = 32;

export interface FlowSiteSealer {
  seal(placeholder: string, site: string, use?: FlowSealUse): string;
  verify(placeholder: string, site: string, seal: string, use?: FlowSealUse): boolean;
}

export function createFlowSiteSealer(key: Buffer): FlowSiteSealer {
  if (key.length < 16) throw new Error('flow seal key is too short');
  const mac = (placeholder: string, site: string, use: FlowSealUse = 'fill') =>
    createHmac('sha256', key)
      .update(flowSiteSealInput(placeholder, site, use))
      .digest('base64url')
      .slice(0, 43);
  return {
    seal: mac,
    verify(placeholder, site, seal, use) {
      const want = Buffer.from(mac(placeholder, site, use));
      const got = Buffer.from(seal);
      return want.length === got.length && timingSafeEqual(want, got);
    },
  };
}

/** The app's seal key, made on first use; readable by this user only. */
export function loadFlowSealKey(file: string): Buffer {
  if (existsSync(file)) {
    const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
    if (key.length === FLOW_SEAL_KEY_BYTES) return key;
  }
  const key = randomBytes(FLOW_SEAL_KEY_BYTES);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${key.toString('base64')}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return key;
}

/** A sealer that loads its key on first use, so a window that never seals reads no file. */
export function lazyFlowSiteSealer(file: string): FlowSiteSealer {
  let sealer: FlowSiteSealer | null = null;
  const get = () => (sealer ??= createFlowSiteSealer(loadFlowSealKey(file)));
  return {
    seal: (p, s, use) => get().seal(p, s, use),
    verify: (p, s, seal, use) => get().verify(p, s, seal, use),
  };
}
