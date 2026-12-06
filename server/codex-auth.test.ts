// Unit tests for the Codex auth-mode detector + --model gating.
//
// Regression context: under `auth_mode: chatgpt` the Codex backend rejects
// every explicit --model argument outside a narrow allowlist with HTTP 400
// ("The '<model>' model is not supported when using Codex with a ChatGPT
// account."). chat.ts uses shouldPassModelFlag() to decide whether to forward
// the persisted model to `codex exec --model <id>` or drop it and let Codex
// pick its built-in default for the active auth mode.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  detectCodexAuthMode,
  shouldPassModelFlag,
  CODEX_CHATGPT_ALLOWED_MODELS,
  CODEX_AUTO_MODEL,
} from './codex-auth.js';

describe('detectCodexAuthMode', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'codex-auth-test-'));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const writeAuth = (body: string): void => {
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, 'auth.json'), body);
  };

  it('returns mode=unknown when auth.json is missing', () => {
    const info = detectCodexAuthMode(tmp);
    expect(info.mode).toBe('unknown');
    expect(info.present).toBe(false);
    expect(info.path).toBe(join(tmp, 'auth.json'));
  });

  it('detects chatgpt OAuth mode', () => {
    writeAuth(
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { access_token: 'x' },
      }),
    );
    expect(detectCodexAuthMode(tmp).mode).toBe('chatgpt');
  });

  it('detects apikey mode', () => {
    writeAuth(JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-xxx' }));
    expect(detectCodexAuthMode(tmp).mode).toBe('apikey');
  });

  it('returns mode=unknown for unrecognized auth_mode values', () => {
    writeAuth(JSON.stringify({ auth_mode: 'something-new' }));
    expect(detectCodexAuthMode(tmp).mode).toBe('unknown');
  });

  it('never throws on malformed JSON — collapses to unknown', () => {
    writeAuth('not-json{{{');
    expect(() => detectCodexAuthMode(tmp)).not.toThrow();
    expect(detectCodexAuthMode(tmp).mode).toBe('unknown');
  });
});

describe('shouldPassModelFlag', () => {
  it('drops the flag when model is falsy regardless of mode', () => {
    expect(shouldPassModelFlag('chatgpt', null)).toBe(false);
    expect(shouldPassModelFlag('apikey', undefined)).toBe(false);
    expect(shouldPassModelFlag('apikey', '')).toBe(false);
  });

  it('passes the flag through under apikey for any model (permissive)', () => {
    // API-key mode accepts every published model; we don't second-guess the CLI.
    for (const m of ['gpt-5.3-codex', 'gpt-5', 'gpt-5-codex', 'gpt-5.1-codex-max']) {
      expect(shouldPassModelFlag('apikey', m)).toBe(true);
    }
  });

  it('passes the flag through under unknown for any model (permissive default)', () => {
    // If we can't read auth.json we assume the legacy behavior.
    expect(shouldPassModelFlag('unknown', 'gpt-5-codex')).toBe(true);
  });

  it('under chatgpt, only the curated allowlist is forwarded', () => {
    for (const m of CODEX_CHATGPT_ALLOWED_MODELS) {
      expect(shouldPassModelFlag('chatgpt', m)).toBe(true);
    }
    // Rejected under auth_mode=chatgpt: every gpt-5.x id is retired for ChatGPT
    // sign-in, so they must be dropped from --model.
    for (const bad of [
      'gpt-5',
      'gpt-5-mini',
      'gpt-5-codex',
      'gpt-5.2-codex',
      'gpt-5.1-codex-max',
      'gpt-5.2',
      'gpt-5.3-codex',
      'gpt-5.3-codex-spark',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.5',
      'gpt-5.6',
      'gpt-5.6-sol',
    ]) {
      expect(shouldPassModelFlag('chatgpt', bad)).toBe(false);
    }
  });

  it('never forwards "let Codex pick" as --model, in any auth mode', () => {
    for (const mode of ['chatgpt', 'apikey', 'unknown'] as const) {
      expect(shouldPassModelFlag(mode, CODEX_AUTO_MODEL, [CODEX_AUTO_MODEL])).toBe(false);
    }
  });

  it('gates every Codex model: nothing is forwarded without capability info', () => {
    expect(CODEX_CHATGPT_ALLOWED_MODELS).toEqual([]);
  });

  it('under chatgpt, capability extraAllowed lets an advertised model through', () => {
    expect(shouldPassModelFlag('chatgpt', 'gpt-6.2-sol')).toBe(false);
    expect(shouldPassModelFlag('chatgpt', 'gpt-6.2-sol', ['gpt-6.2-sol'])).toBe(true);
    expect(shouldPassModelFlag('chatgpt', 'gpt-6.1-terra', ['gpt-6.2-sol'])).toBe(false);
  });

  it('drops a gpt-6 model the account cache does not list (workspace-disabled)', () => {
    // Workspace admins enable models per workspace, so a gpt-6 tier the
    // account's cache omits must fall back to the Codex default.
    expect(shouldPassModelFlag('chatgpt', 'gpt-6-luna', ['gpt-6-astra', 'gpt-6-sol'])).toBe(false);
    expect(shouldPassModelFlag('chatgpt', 'gpt-6-luna', ['gpt-6-luna'])).toBe(true);
    expect(shouldPassModelFlag('chatgpt', 'gpt-6-luna')).toBe(false);
  });

  it('keeps the capability-gated default out of the static allowlist', () => {
    expect(CODEX_CHATGPT_ALLOWED_MODELS).not.toContain('gpt-6.2-astra');
    expect(shouldPassModelFlag('chatgpt', 'gpt-6.2-astra')).toBe(false);
    expect(shouldPassModelFlag('chatgpt', 'gpt-6.2-astra', ['gpt-6.2-astra'])).toBe(true);
  });
});
