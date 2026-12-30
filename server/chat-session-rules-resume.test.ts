/**
 * Codex and Muse resume with only the user message, relying on their own
 * session store for the Hub prompt from turn one. Rules can change between
 * turns, so a resumed turn carries the rule sections again when (and only
 * when) they changed. Drives real handleChat turns against stub CLI scripts
 * (never the real `codex` / `muse`).
 */
import './test/setup.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type { ActiveChatProcess } from './active-chat-process.js';
import { clearDeliveredAcceptanceCases } from './acceptance-case-prompt.js';
import {
  acceptanceCaseTargetForSession,
  approveAcceptanceCases,
  editAcceptanceCases,
  markAcceptanceCasesNotNeeded,
} from './card-acceptance-cases.js';
import { getStmts } from './db.js';
import {
  clearProjectRulesCache,
  RULES_END_MARKER,
  RULES_START_MARKER,
  SESSION_RULES_PLACEHOLDER,
} from './session-rules.js';
import {
  clearDesktopRunnerSystemPrompt,
  setDesktopRunnerSystemPrompt,
} from './desktop-runner/turn-context.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import type { Agent, EnrichedAgent, Project, SessionRow } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const prefix = `rules-resume-${randomUUID().slice(0, 8)}`;
let root: string;
let checkout: string;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rules-resume-'));
  checkout = path.join(root, 'checkout');
  const rules = path.join(checkout, '.agent-hub', 'rules');
  mkdirSync(rules, { recursive: true });
  writeFileSync(path.join(rules, 'base.md'), '---\nalwaysApply: true\n---\nBASE-RULE-BODY\n');
  writeFileSync(path.join(rules, 'release.md'), 'RELEASE-RULE-BODY\n');
  clearProjectRulesCache();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Records the prompt of spawn n to `<dir>/<n>.prompt`, then prints a finished
 * turn, or exits 1 with no output when `<dir>/fail-next` exists (consumed).
 */
function writeFakeCli(engine: 'codex-cli' | 'muse-code', dir: string): string {
  const bin = path.join(root, `fake-${engine}-${randomUUID()}.sh`);
  const body =
    engine === 'muse-code'
      ? `sid=""; pf=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id) sid="$2"; shift ;;
    --prompt-file) pf="$2"; shift ;;
  esac
  shift
done
cat "$pf" > "${dir}/$n.prompt"
if [ -f "${dir}/fail-next" ]; then rm -f "${dir}/fail-next"; exit 1; fi
printf '{"stream":{"kind":"session","id":"%s"},"payload_type":"run.output.delta","payload":{"text":"done"}}\\n' "$sid"
printf '{"stream":{"kind":"session","id":"%s"},"payload_type":"run.terminal.completed","payload":{"terminal":"completed","text":"done"}}\\n' "$sid"
`
      : `for a in "$@"; do last="$a"; done
if [ "$last" = "-" ]; then cat > "${dir}/$n.prompt"; else printf '%s' "$last" > "${dir}/$n.prompt"; fi
if [ -f "${dir}/fail-next" ]; then rm -f "${dir}/fail-next"; exit 1; fi
echo '{"type":"thread.started","thread_id":"thread-${prefix}"}'
if [ -f "${dir}/reply-next" ]; then
  text=$(cat "${dir}/reply-next"); rm -f "${dir}/reply-next"
  printf '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":%s}}\\n' "$text"
else
  echo '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"done"}}'
fi
echo '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'
`;
  writeFileSync(bin, `#!/bin/sh\nn=$(ls "${dir}" | grep -c '\\.prompt$')\n${body}`);
  chmodSync(bin, 0o755);
  return bin;
}

function makeDeps(
  engine: string,
  agentId: string,
  bin: string,
  activeProcesses: Map<string, ActiveChatProcess>,
): ChatHandlerDeps {
  const agent = { id: agentId, name: 'Rules agent', engine } as Agent;
  const project = {
    id: `${prefix}-project`,
    name: 'Rules project',
    cwd: checkout,
    ahw: root,
    mode: 'dev',
    agents: [],
  } as unknown as Project;
  const enriched = {
    id: agentId,
    name: 'Rules agent',
    engine,
    projectId: project.id,
    cwd: checkout,
    ahw: root,
    workspace: root,
  } as unknown as EnrichedAgent;
  return {
    broadcast: () => {},
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) => (id === agentId ? enriched : null),
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => bin,
    getCursorBin: () => bin,
    getGeminiBin: () => bin,
    getCodexBin: () => bin,
    getGrokBin: () => bin,
    getMuseBin: () => bin,
    uploadsDir: root,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => checkout),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe.each(['codex-cli', 'muse-code'] as const)(
  '%s resumed turns carry changed rules',
  (engine) => {
    it('sends rules on turn one, nothing when unchanged, and an update when they change', async () => {
      const dir = mkdtempSync(path.join(root, `${engine}-`));
      const agentId = `${prefix}-${engine}-agent`;
      const sessionId = `${prefix}-${engine}-session`;
      // use_worktree 0: the turn runs in the project checkout.
      getStmts().createSession.run(sessionId, agentId, 'rules', engine, 'auto', 0, 0, 1);
      const activeProcesses = new Map<string, ActiveChatProcess>();
      const { handleChat } = createChatHandler(
        makeDeps(engine, agentId, writeFakeCli(engine, dir), activeProcesses),
      );
      const turn = async (content: string, n: number): Promise<string> => {
        await handleChat(null, { type: 'chat', agentId, sessionId, content });
        await waitFor(() => existsSync(path.join(dir, `${n}.prompt`)));
        await waitFor(() => activeProcesses.size === 0);
        await waitFor(
          () =>
            !!(getStmts().getSession.get(sessionId) as SessionRow | undefined)?.engine_session_id,
        );
        return readFileSync(path.join(dir, `${n}.prompt`), 'utf8');
      };

      const first = await turn('Hello', 0);
      expect(first).toContain('## Project rules');
      expect(first).toContain('BASE-RULE-BODY');
      expect(first).not.toContain('RELEASE-RULE-BODY');

      const second = await turn('Carry on', 1);
      expect(second).not.toContain('BASE-RULE-BODY');
      expect(second).not.toContain('rules for this turn changed');

      const third = await turn('Ship it, see @release', 2);
      expect(third).toContain('rules for this turn changed');
      expect(third).toContain('RELEASE-RULE-BODY');
      expect(third).toContain('BASE-RULE-BODY');
      expect(third).toContain('Ship it, see @release');
    });

    it('sends the approved acceptance cases once, and again only when they change', async () => {
      const dir = mkdtempSync(path.join(root, `${engine}-cases-`));
      const agentId = `${prefix}-${engine}-cases-agent`;
      const sessionId = `${prefix}-${engine}-cases-session`;
      getStmts().createSession.run(sessionId, agentId, 'cases', engine, 'auto', 0, 0, 1);
      const activeProcesses = new Map<string, ActiveChatProcess>();
      const { handleChat } = createChatHandler(
        makeDeps(engine, agentId, writeFakeCli(engine, dir), activeProcesses),
      );
      const turn = async (n: number): Promise<string> => {
        await handleChat(null, { type: 'chat', agentId, sessionId, content: 'Go on' });
        await waitFor(() => existsSync(path.join(dir, `${n}.prompt`)));
        await waitFor(() => activeProcesses.size === 0);
        await waitFor(
          () =>
            !!(getStmts().getSession.get(sessionId) as SessionRow | undefined)?.engine_session_id,
        );
        return readFileSync(path.join(dir, `${n}.prompt`), 'utf8');
      };
      const target = acceptanceCaseTargetForSession(sessionId, `${prefix}-project`);
      const cases = [{ title: 'Pay', steps: 'Open /checkout', expected: 'A receipt' }];
      editAcceptanceCases({}, target, { cases });
      approveAcceptanceCases({}, target, { approver: { by: 'user', userId: null } });

      expect(await turn(0)).toContain('Open /checkout');
      expect(await turn(1)).not.toContain('cceptance cases');
      editAcceptanceCases({}, target, { cases: [{ ...cases[0]!, title: 'Pay twice' }] });
      const revised = await turn(2);
      expect(revised).toContain('Acceptance cases: being revised');
      expect(revised).not.toContain('Open /checkout');
      expect(await turn(3)).not.toContain('cceptance cases');

      // The engine still has the cases after a Hub restart, which loses the record.
      approveAcceptanceCases({}, target, { approver: { by: 'user', userId: null } });
      expect(await turn(4)).toContain('Open /checkout');
      clearDeliveredAcceptanceCases();
      markAcceptanceCasesNotNeeded({}, target, { decider: { by: 'user', userId: null } });
      expect(await turn(5)).toContain('no acceptance cases apply now');
      expect(await turn(6)).not.toContain('cceptance cases');
    });

    it("tracks the Hub prompt's rules on a desktop-run session, not the local ones", async () => {
      const dir = mkdtempSync(path.join(root, `${engine}-desktop-`));
      const agentId = `${prefix}-${engine}-desktop-agent`;
      const sessionId = `${prefix}-${engine}-desktop-session`;
      getStmts().createSession.run(sessionId, agentId, 'rules', engine, 'auto', 0, 0, 1);
      const activeProcesses = new Map<string, ActiveChatProcess>();
      const { handleChat } = createChatHandler(
        makeDeps(engine, agentId, writeFakeCli(engine, dir), activeProcesses),
      );
      const hubPrompt = (ownerRule: string) =>
        `# You are Hub agent\n\n${RULES_START_MARKER}\n\n## Personal rules\n${ownerRule}\n\n${RULES_END_MARKER}`;
      const turn = async (content: string, n: number, prompt: string): Promise<string> => {
        setDesktopRunnerSystemPrompt(sessionId, prompt);
        try {
          await handleChat(null, { type: 'chat', agentId, sessionId, content });
          await waitFor(() => existsSync(path.join(dir, `${n}.prompt`)));
          await waitFor(() => activeProcesses.size === 0);
          await waitFor(
            () =>
              !!(getStmts().getSession.get(sessionId) as SessionRow | undefined)?.engine_session_id,
          );
        } finally {
          clearDesktopRunnerSystemPrompt(sessionId);
        }
        return readFileSync(path.join(dir, `${n}.prompt`), 'utf8');
      };

      const first = await turn('Hello', 0, hubPrompt('OWNER-RULE-A'));
      expect(first).toContain('OWNER-RULE-A');
      expect(first).not.toContain('BASE-RULE-BODY');

      // The owner edited their rule on the Hub; the local checkout is unchanged.
      const second = await turn('Carry on', 1, hubPrompt('OWNER-RULE-B'));
      expect(second).toContain('rules for this turn changed');
      expect(second).toContain('OWNER-RULE-B');
      expect(second).not.toContain('BASE-RULE-BODY');

      const third = await turn('And again', 2, hubPrompt('OWNER-RULE-B'));
      expect(third).not.toContain('OWNER-RULE-B');

      // A Hub that predates rule markers: nothing is tracked or withdrawn.
      const fourth = await turn('Old hub', 3, '# You are Hub agent\n\nno markers');
      expect(fourth).not.toContain('Agent Hub: no project or personal rules');
      expect(fourth).not.toContain('rules for this turn changed');
    });

    it("resolves a desktop-run turn's rules on the machine and follows the owner's rule changes", async () => {
      const dir = mkdtempSync(path.join(root, `${engine}-desktop-rules-`));
      const agentId = `${prefix}-${engine}-dr-agent`;
      const sessionId = `${prefix}-${engine}-dr-session`;
      getStmts().createSession.run(sessionId, agentId, 'rules', engine, 'auto', 0, 0, 1);
      const activeProcesses = new Map<string, ActiveChatProcess>();
      const { handleChat } = createChatHandler(
        makeDeps(engine, agentId, writeFakeCli(engine, dir), activeProcesses),
      );
      const ownerRule = (body: string) => ({
        name: 'personal:owner',
        source: 'personal' as const,
        path: '',
        description: null,
        globs: [],
        alwaysApply: true,
        mode: 'always' as const,
        bytes: body.length,
        parseError: null,
        body,
      });
      const turn = async (content: string, n: number, body: string): Promise<string> => {
        setDesktopRunnerSystemPrompt(
          sessionId,
          `# You are Hub agent${SESSION_RULES_PLACEHOLDER}`,
          null,
          {
            rules: { personalRules: [ownerRule(body)], cardDescription: null },
          },
        );
        try {
          await handleChat(null, { type: 'chat', agentId, sessionId, content });
          await waitFor(() => existsSync(path.join(dir, `${n}.prompt`)));
          await waitFor(() => activeProcesses.size === 0);
          await waitFor(
            () =>
              !!(getStmts().getSession.get(sessionId) as SessionRow | undefined)?.engine_session_id,
          );
        } finally {
          clearDesktopRunnerSystemPrompt(sessionId);
        }
        return readFileSync(path.join(dir, `${n}.prompt`), 'utf8');
      };

      const first = await turn('Hello', 0, 'OWNER-RULE-A');
      // Project rules come from this machine's checkout, personal ones from the Hub.
      expect(first).toContain('BASE-RULE-BODY');
      expect(first).toContain('OWNER-RULE-A');

      const second = await turn('Carry on', 1, 'OWNER-RULE-B');
      expect(second).toContain('rules for this turn changed');
      expect(second).toContain('OWNER-RULE-B');
      expect(second).toContain('BASE-RULE-BODY');

      const third = await turn('Again', 2, 'OWNER-RULE-B');
      expect(third).not.toContain('OWNER-RULE-B');
    });

    if (engine === 'codex-cli') {
      it('keeps an @rule through a ReAct continuation without withdrawing it', async () => {
        const dir = mkdtempSync(path.join(root, `${engine}-chain-`));
        const agentId = `${prefix}-${engine}-chain-agent`;
        const sessionId = `${prefix}-${engine}-chain-session`;
        getStmts().createSession.run(sessionId, agentId, 'rules', engine, 'auto', 0, 0, 1);
        const activeProcesses = new Map<string, ActiveChatProcess>();
        const { handleChat } = createChatHandler(
          makeDeps(engine, agentId, writeFakeCli(engine, dir), activeProcesses),
        );
        const settle = async (n: number) => {
          await waitFor(() => existsSync(path.join(dir, `${n}.prompt`)));
          await waitFor(() => activeProcesses.size === 0);
          await new Promise((r) => setTimeout(r, 300));
        };

        await handleChat(null, { type: 'chat', agentId, sessionId, content: 'Hello' });
        await settle(0);
        await waitFor(
          () =>
            !!(getStmts().getSession.get(sessionId) as SessionRow | undefined)?.engine_session_id,
        );

        const block = `<agenthub:react>${JSON.stringify({
          actions: [{ tool: 'features', op: 'list' }],
        })}</agenthub:react>`;
        writeFileSync(path.join(dir, 'reply-next'), JSON.stringify(block));
        await handleChat(null, { type: 'chat', agentId, sessionId, content: 'Ship it, @release' });
        await settle(2);

        const request = readFileSync(path.join(dir, '1.prompt'), 'utf8');
        expect(request).toContain('RELEASE-RULE-BODY');
        const continuation = readFileSync(path.join(dir, '2.prompt'), 'utf8');
        // Still the @release request: the rule rides the continuation, and
        // nothing is replaced or withdrawn.
        expect(continuation).toContain('RELEASE-RULE-BODY');
        expect(continuation).not.toContain('rules for this turn changed');
        expect(continuation).not.toContain('no longer apply');
      });
    }

    it('re-sends changed rules after a launch that failed before the engine took the turn', async () => {
      const dir = mkdtempSync(path.join(root, `${engine}-fail-`));
      const agentId = `${prefix}-${engine}-fail-agent`;
      const sessionId = `${prefix}-${engine}-fail-session`;
      getStmts().createSession.run(sessionId, agentId, 'rules', engine, 'auto', 0, 0, 1);
      const activeProcesses = new Map<string, ActiveChatProcess>();
      const { handleChat } = createChatHandler(
        makeDeps(engine, agentId, writeFakeCli(engine, dir), activeProcesses),
      );
      const turn = async (content: string, n: number): Promise<string> => {
        await handleChat(null, { type: 'chat', agentId, sessionId, content });
        await waitFor(() => existsSync(path.join(dir, `${n}.prompt`)));
        await waitFor(() => activeProcesses.size === 0);
        await new Promise((r) => setTimeout(r, 300));
        return readFileSync(path.join(dir, `${n}.prompt`), 'utf8');
      };

      await turn('Hello', 0);
      await waitFor(
        () => !!(getStmts().getSession.get(sessionId) as SessionRow | undefined)?.engine_session_id,
      );

      writeFileSync(path.join(dir, 'fail-next'), '');
      const failed = await turn('Use @release', 1);
      expect(failed).toContain('RELEASE-RULE-BODY');

      const retry = await turn('Use @release again', 2);
      expect(retry).not.toContain('# You are');
      expect(retry).toContain('rules for this turn changed');
      expect(retry).toContain('RELEASE-RULE-BODY');

      const after = await turn('Still @release', 3);
      expect(after).not.toContain('RELEASE-RULE-BODY');
    });
  },
);
