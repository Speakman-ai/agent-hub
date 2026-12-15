import { describe, it, expect } from 'vitest';
import { buildHubModePreamble, requiredHubSkillIds } from './hub-mode-prompt.js';
import {
  LEVEL_APPROVAL_REQUIRED_ERROR,
  SESSION_LEVEL_APPROVAL_ACTIONS,
} from './session-level-approval.js';

describe('hub-mode-prompt', () => {
  it('force-loads Hub skills only in hub mode', () => {
    expect(requiredHubSkillIds({ session_mode: 'hub' })).toEqual([
      'agent-hub',
      'agent-hub-kanban',
      'agent-hub-sessions',
      'agent-hub-wiki',
      'google',
    ]);
    expect(requiredHubSkillIds({ session_mode: 'consult' })).toEqual([]);
  });

  it('forbids scraping Agent Hub and unbounded spawns', () => {
    const text = buildHubModePreamble({ browserToolsEnabled: true });
    expect(text).toContain('## Server Agent');
    expect(text).toContain('do not scrape Agent Hub itself');
    expect(text).toContain('more than one');
    expect(text).toContain('GET /api/me/dashboard');
    expect(text).toContain('assistant for everything Agent Hub');
  });

  it('teaches session dispatch, mail, chat posting and ref chips', () => {
    const text = buildHubModePreamble({});
    expect(text).toContain('agenthub:forward');
    expect(text).toContain('needs one tap from the user');
    expect(text).not.toContain('sessions.sh dispatch');
    expect(text).toContain('`merge` for Auto Merge');
    expect(text).toContain('Do not build here');
    expect(text).toContain('google-mail.sh');
    expect(text).toContain('is:unread');
    expect(text).toContain('chat.sh post');
    expect(text).toContain('chat.sh dm');
    expect(text).toContain('@[<label>](card:<cardId>)');
  });

  it('sets forward card mode from the project defaultSessionMode, never a guessed manual', () => {
    const text = buildHubModePreamble({});
    expect(text).toContain("project's `defaultSessionMode` from `server.sh projects`");
    expect(text).toContain('it is `consult` for a **workflow** project');
    expect(text).toContain('Never guess `manual`');
    expect(text).toContain('leave `mode` out and the card starts at the project default');
    expect(text).toContain('"mode": "<the level they named, else the project defaultSessionMode>"');
    expect(buildHubModePreamble({ backgroundRun: true })).not.toContain('defaultSessionMode');
  });

  it('teaches relay: consult without a tap, build with one, answers come back here', () => {
    const text = buildHubModePreamble({});
    expect(text).toContain('### Relaying work to project agents');
    expect(text).toContain('relay.sh start <projectId> <agentId>');
    expect(text).toContain('relay.sh send <sessionId>');
    expect(text).toContain('no confirm needed');
    expect(text).toContain('relay.sh background');
    expect(text).toContain('launches a real build session');
    expect(text).toContain('## Relay update');
    expect(text).toContain('never has to open a project session');
  });

  it('lets the channel manage a session the user names, behind readiness and approval', () => {
    const text = buildHubModePreamble({});
    expect(text).toContain('### Managing project sessions');
    expect(text).toContain('sessions.sh set-mode <sessionId> <level>');
    expect(text).toContain('sessions.sh cancel <sessionId>');
    expect(text).toContain('finalize.sh readiness <sessionId>');
    expect(text).toContain('finalize.sh start <sessionId>');
    // Act on the exact session, and link it.
    expect(text).toContain('Act only on the session the user named');
    expect(text).toContain('@[<session name>](session:<sessionId>)');
    // Pushing or merging waits for the person.
    expect(text).toContain('"tool":"approval","op":"request"');
    expect(text).toContain('Never push, merge or delete a session yourself');
    // The old blanket refusal is gone, so the two cannot contradict.
    expect(text).not.toContain('never invoke Finalize');
    expect(text).not.toMatch(/open PRs, push, or Finalize/);
  });

  it('names the exact approval actions and target the server gate checks', () => {
    for (const text of [buildHubModePreamble({}), buildHubModePreamble({ backgroundRun: true })]) {
      for (const byLevel of Object.values(SESSION_LEVEL_APPROVAL_ACTIONS)) {
        for (const action of Object.values(byLevel)) expect(text).toContain(`\`${action}\``);
      }
      expect(text).toContain('"target":"<sessionId>"');
      expect(text).toContain(`403 \`${LEVEL_APPROVAL_REQUIRED_ERROR}\``);
      expect(text).toContain('Act only on Allow');
    }
  });

  it('gives a background run the session powers only when its brief asks', () => {
    const text = buildHubModePreamble({ backgroundRun: true });
    expect(text).toContain('### Managing project sessions');
    expect(text).toContain(
      'unless the task text explicitly asks for that action on a named session',
    );
    expect(text).toContain('finalize.sh readiness <sessionId>');
    expect(text).not.toContain('never invoke Finalize');
  });

  it('keeps the channel focus line', () => {
    const text = buildHubModePreamble({ channel: { name: 'Deploys', focus: 'Staging deploys' } });
    expect(text).toContain('### Channel: Deploys');
    expect(text).toContain('Staging deploys');
  });
});

describe('hub-mode-prompt suggested replies', () => {
  it('teaches the agenthub:suggest-replies block in the channel', () => {
    const text = buildHubModePreamble({});
    expect(text).toContain('### Suggested replies');
    expect(text).toContain('```agenthub:suggest-replies');
    expect(text).toContain('1 to 4 replies');
  });

  it('leaves it out of background runs, where nobody sees chips', () => {
    expect(buildHubModePreamble({ backgroundRun: true })).not.toContain('agenthub:suggest-replies');
  });
});
