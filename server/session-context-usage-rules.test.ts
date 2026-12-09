import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import type { ProjectRule, ProjectRuleSource } from '../shared/utils/projectRules.js';
import { ruleMode } from './project-rules.js';
import { resolveSessionRules } from './rules-resolver.js';
import {
  buildContextUsageReport,
  getContextUsageSnapshot,
  recordContextTurn,
  recordRuleRequested,
  rulesUsageFromResolved,
} from './session-context-usage.js';

function memDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(
    "CREATE TABLE session_context_usage (session_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))",
  );
  return db;
}

function rule(
  name: string,
  opts: {
    source?: ProjectRuleSource;
    globs?: string[];
    description?: string | null;
    alwaysApply?: boolean;
    body?: string;
  } = {},
): ProjectRule {
  const globs = opts.globs ?? [];
  const description = opts.description ?? null;
  const alwaysApply = opts.alwaysApply ?? false;
  const body = opts.body ?? `${name} body`;
  const source = opts.source ?? 'agent-hub';
  return {
    name,
    source,
    path: source === 'personal' ? '' : `.agent-hub/rules/${name}.md`,
    description,
    globs,
    alwaysApply,
    mode: ruleMode({ alwaysApply, globs, description }),
    bytes: Buffer.byteLength(body, 'utf8'),
    parseError: null,
    body,
  };
}

const PROMPT = '# You are Dev\n\n## Project rules\nx';

function report(db: Database.Database, sessionId: string) {
  return buildContextUsageReport({
    sessionId,
    engine: 'codex-cli',
    model: null,
    snapshot: getContextUsageSnapshot(db, sessionId),
    transcriptChars: 0,
  });
}

describe('context usage rules payload', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = memDb();
  });

  const resolved = resolveSessionRules({
    projectRules: [
      rule('style', { alwaysApply: true, body: 'x'.repeat(13 * 1024) }),
      rule('server-ts', { globs: ['server/**/*.ts'] }),
      rule('client', { globs: ['client/**'] }),
      rule('deploy', { description: 'How to deploy' }),
      rule('secret-handshake'),
      rule('claude-md', { source: 'claude-md', alwaysApply: true }),
    ],
    personalRules: [rule('personal:tone', { source: 'personal', description: 'Tone' })],
    engine: 'claude-code',
    changedFiles: ['server/chat.ts'],
    manualNames: ['secret-handshake'],
  });

  it('lists each inlined rule with source, reason and bytes, the index and the warning', () => {
    recordContextTurn(db, 's1', {
      engine: 'claude-code',
      model: null,
      systemPrompt: PROMPT,
      userTurn: 'u',
      freshEngineSession: true,
      rules: rulesUsageFromResolved(resolved),
    });
    const rules = report(db, 's1').rules!;
    expect(rules.loaded).toEqual([
      {
        name: 'style',
        source: 'agent-hub',
        path: '.agent-hub/rules/style.md',
        reason: 'always',
        file: null,
        bytes: 13 * 1024,
      },
      {
        name: 'server-ts',
        source: 'agent-hub',
        path: '.agent-hub/rules/server-ts.md',
        reason: 'glob',
        file: 'server/chat.ts',
        bytes: Buffer.byteLength('server-ts body'),
      },
      {
        name: 'secret-handshake',
        source: 'agent-hub',
        path: '.agent-hub/rules/secret-handshake.md',
        reason: 'manual',
        file: null,
        bytes: Buffer.byteLength('secret-handshake body'),
      },
    ]);
    expect(rules.indexed).toEqual([
      { name: 'client', source: 'agent-hub', mode: 'auto', globs: ['client/**'] },
      { name: 'deploy', source: 'agent-hub', mode: 'agent', globs: [] },
      { name: 'personal:tone', source: 'personal', mode: 'agent', globs: [] },
    ]);
    expect(rules.alwaysBytes).toBe(13 * 1024);
    expect(rules.warnings).toHaveLength(1);
    expect(rules.warnings[0]).toMatch(/over the 12 KB budget/);
    expect(rules.nativeSkipped).toEqual(['claude-md']);
  });

  it('shows rules the agent loaded as requested through the turn, and clears them on a new turn', () => {
    const turn = (continuation: boolean) =>
      recordContextTurn(db, 's2', {
        engine: 'claude-code',
        model: null,
        systemPrompt: PROMPT,
        userTurn: 'u',
        freshEngineSession: false,
        rules: rulesUsageFromResolved(resolved),
        continuation,
      });
    turn(false);
    recordRuleRequested(db, 's2', { name: 'deploy', source: 'agent-hub', path: 'd.md', bytes: 40 });
    recordRuleRequested(db, 's2', {
      name: 'personal:tone',
      source: 'personal',
      path: '',
      bytes: 10,
    });
    // A paged read of the same rule adds up.
    recordRuleRequested(db, 's2', { name: 'deploy', source: 'agent-hub', path: 'd.md', bytes: 2 });
    // The ReAct continuation that delivers the rule text keeps them.
    turn(true);
    const rules = report(db, 's2').rules!;
    const requested = rules.loaded.filter((r) => r.reason === 'requested');
    expect(requested).toEqual([
      {
        name: 'deploy',
        source: 'agent-hub',
        path: 'd.md',
        reason: 'requested',
        file: null,
        bytes: 42,
      },
      {
        name: 'personal:tone',
        source: 'personal',
        path: '',
        reason: 'requested',
        file: null,
        bytes: 10,
      },
    ]);
    expect(rules.indexed.map((r) => r.name)).toEqual(['client']);

    turn(false);
    const next = report(db, 's2').rules!;
    expect(next.loaded.some((r) => r.reason === 'requested')).toBe(false);
    expect(next.indexed.map((r) => r.name)).toEqual(['client', 'deploy', 'personal:tone']);
  });

  it('keeps a requested rule when the turn resolved no rules', () => {
    recordContextTurn(db, 's3', {
      engine: 'codex-cli',
      model: null,
      systemPrompt: PROMPT,
      userTurn: 'u',
      freshEngineSession: true,
      rules: null,
    });
    recordRuleRequested(db, 's3', { name: 'deploy', source: 'agent-hub', path: 'd.md', bytes: 5 });
    expect(report(db, 's3').rules!.loaded).toHaveLength(1);
  });

  it('reports null rules for a turn without the resolver', () => {
    recordContextTurn(db, 's4', {
      engine: 'codex-cli',
      model: null,
      systemPrompt: PROMPT,
      userTurn: 'u',
      freshEngineSession: true,
    });
    expect(report(db, 's4').rules).toBeNull();
  });
});
