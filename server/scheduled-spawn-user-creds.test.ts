import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Per-user CLI cred override used by scheduled cron spawns (and any other
 * one-shot that builds env via `buildSpawnEnv` + `userOverride`).
 */

const mockUserAuth = vi.hoisted(() => ({
  claude: {} as Record<
    string,
    { anthropicApiKey: string | null; claudeCodeOAuthToken: string | null }
  >,
  onePassword: {} as Record<string, { apiKey: string | null; updatedAt: string | null }>,
}));

vi.mock('./users-store.js', () => ({
  getUserClaudeAuth: vi.fn((userId: string) => mockUserAuth.claude[userId] ?? null),
  getUserCursorAuth: vi.fn(() => null),
  getUserGeminiAuth: vi.fn(() => null),
  getUserCodexAuth: vi.fn(() => null),
  getUserGrokAuth: vi.fn(() => null),
  getUserOnePasswordAuth: vi.fn((userId: string) => mockUserAuth.onePassword[userId] ?? null),
}));

const { resolveUserCliCredOverride } = await import('./per-user-cli-spawn.js');

describe('resolveUserCliCredOverride', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUserAuth.claude = {};
    mockUserAuth.onePassword = {};
  });

  it('returns null for a missing/empty user', () => {
    expect(resolveUserCliCredOverride(null)).toBeNull();
    expect(resolveUserCliCredOverride('   ')).toBeNull();
  });

  it('returns null when the user has no stored keys', () => {
    mockUserAuth.claude['user-empty'] = { anthropicApiKey: null, claudeCodeOAuthToken: null };
    expect(resolveUserCliCredOverride('user-empty')).toBeNull();
  });

  it('builds an override from the user stored Claude api key', () => {
    mockUserAuth.claude['user-a'] = {
      anthropicApiKey: 'sk-ant-user-a',
      claudeCodeOAuthToken: null,
    };
    expect(resolveUserCliCredOverride('user-a')).toMatchObject({
      anthropicApiKey: 'sk-ant-user-a',
      claudeCodeOAuthToken: null,
    });
  });

  it("carries the user's 1Password token alongside engine keys", () => {
    mockUserAuth.claude['user-b'] = { anthropicApiKey: 'sk-ant-b', claudeCodeOAuthToken: null };
    mockUserAuth.onePassword['user-b'] = { apiKey: 'ops_user-b-token', updatedAt: null };
    expect(resolveUserCliCredOverride('user-b')).toMatchObject({
      anthropicApiKey: 'sk-ant-b',
      onePasswordServiceAccountToken: 'ops_user-b-token',
    });
  });

  it('returns an override when 1Password is the only stored credential', () => {
    mockUserAuth.onePassword['user-c'] = { apiKey: 'ops_only', updatedAt: null };
    const override = resolveUserCliCredOverride('user-c');
    expect(override?.onePasswordServiceAccountToken).toBe('ops_only');
    expect(override?.anthropicApiKey).toBeNull();
  });

  it("does not hand one user's 1Password token to another user", () => {
    mockUserAuth.onePassword['user-d'] = { apiKey: 'ops_d', updatedAt: null };
    mockUserAuth.claude['user-e'] = { anthropicApiKey: 'sk-ant-e', claudeCodeOAuthToken: null };
    expect(resolveUserCliCredOverride('user-e')?.onePasswordServiceAccountToken).toBeNull();
  });
});
