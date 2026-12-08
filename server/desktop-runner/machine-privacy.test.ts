import { describe, expect, it } from 'vitest';
import {
  OTHER_PERSONS_COMPUTER,
  machinePrivacyMiddleware,
  mayNameMachine,
  redactForeignMachines,
  holdBackPartialName,
  sessionIdFromPath,
  isStructuralKey,
  sessionScope,
} from './machine-privacy.js';
import { viewerSerializer } from '../websocket.js';

const session = {
  id: 's1',
  owner_user_id: 'alice',
  runner_kind: 'desktop',
  runner_machine_id: 'mac-1',
  runner_machine_name: 'Alice Mac',
};
const epic = {
  id: 'e1',
  run_target_machine_id: 'mac-1',
  run_target_machine_name: 'Alice Mac',
  run_target_user_id: 'alice',
  run_target_wait: 'Waiting for Alice Mac',
  manager_waiting_for_machine: 'Alice Mac',
  manager_waiting_for_machine_user_id: 'alice',
};

describe('redactForeignMachines', () => {
  it('leaves the owner’s view and a no-user caller untouched (same object)', () => {
    const payload = { sessions: [session], epics: [epic] };
    expect(redactForeignMachines(payload, 'alice')).toBe(payload);
    expect(redactForeignMachines(payload, null)).toBe(payload);
  });

  it('withholds the machine from another user, nested anywhere in the payload', () => {
    const payload = { type: 'session_updated', session, board: { epics: [epic] } };
    const out = redactForeignMachines(payload, 'bob');
    expect(JSON.stringify(out)).not.toMatch(/mac-1|Alice Mac/);
    expect(out.session).toMatchObject({
      runner_machine_id: null,
      runner_machine_name: OTHER_PERSONS_COMPUTER,
      runner_machine_other_person: true,
    });
    expect(out.board.epics[0]).toMatchObject({
      run_target_machine_id: null,
      run_target_other_person: true,
      run_target_user_id: 'alice',
      run_target_wait: `Waiting for ${OTHER_PERSONS_COMPUTER}`,
      manager_waiting_for_machine: OTHER_PERSONS_COMPUTER,
    });
    // The input is not mutated.
    expect(session.runner_machine_id).toBe('mac-1');
  });

  it("scrubs a card's machine wait, and replaces it whole when the machine is unknown", () => {
    const card = {
      id: 'c1',
      machine_wait: 'Alice Mac is offline',
      machine_wait_user_id: 'alice',
      machine_wait_machine_id: 'mac-1',
      machine_wait_machine_name: 'Alice Mac',
    };
    expect(redactForeignMachines(card, 'alice')).toBe(card);
    expect(redactForeignMachines(card, 'bob')).toMatchObject({
      machine_wait: `${OTHER_PERSONS_COMPUTER} is offline`,
      machine_wait_machine_id: null,
      machine_wait_machine_name: null,
    });
    expect(
      redactForeignMachines({ id: 'c2', machine_wait: 'Alice Mac is offline' }, 'bob'),
    ).toEqual({
      id: 'c2',
      machine_wait: `Waiting for ${OTHER_PERSONS_COMPUTER}`,
      machine_wait_machine_id: null,
      machine_wait_machine_name: null,
    });
  });

  it('withholds a leftover machine name or id once the main field is cleared', () => {
    const handedOff = { ...session, runner_kind: null, runner_machine_id: null };
    expect(redactForeignMachines(handedOff, 'bob').runner_machine_name).toBe(
      OTHER_PERSONS_COMPUTER,
    );
    const clearedCard = {
      id: 'c3',
      machine_wait: null,
      machine_wait_user_id: 'alice',
      machine_wait_machine_id: 'mac-1',
      machine_wait_machine_name: 'Alice Mac',
    };
    expect(JSON.stringify(redactForeignMachines(clearedCard, 'bob'))).not.toMatch(
      /mac-1|Alice Mac/,
    );
    const cloudEpic = {
      id: 'e2',
      run_target_machine_id: null,
      run_target_machine_name: 'Alice Mac',
    };
    const out = redactForeignMachines(cloudEpic, 'bob');
    expect(out.run_target_machine_name).toBeNull();
    // A cloud epic is not shown as running on someone's computer.
    expect('run_target_other_person' in out).toBe(false);
    // The WebSocket pre-check sees name-only rows too.
    expect(mayNameMachine(JSON.stringify(clearedCard))).toBe(true);
    expect(mayNameMachine(JSON.stringify(handedOff))).toBe(true);
  });

  it('withholds an epic target with no recorded owner', () => {
    const out = redactForeignMachines({ ...epic, run_target_user_id: null }, 'alice');
    expect(out.run_target_machine_id).toBeNull();
  });
});

describe('per-viewer delivery', () => {
  it('sends the owner the machine and everyone else the neutral label', () => {
    const data = { type: 'session_updated', session };
    const msg = JSON.stringify(data);
    expect(mayNameMachine(msg)).toBe(true);
    const send = viewerSerializer(data, msg, () => false);
    expect(send({ userId: 'alice' })).toBe(msg);
    expect(send({ userId: 'bob' })).not.toContain('Alice Mac');
    expect(send({ userId: null, localBypass: true })).toBe(msg);
    // The desktop app's own server sends as-is.
    expect(viewerSerializer(data, msg, () => true)({ userId: 'bob' })).toBe(msg);
  });

  it('rewrites REST bodies for the caller, but not on the desktop app’s server', () => {
    const run = (isLocal: boolean, user: string) => {
      let sent: unknown;
      const res = { json: (b: unknown) => (sent = b) } as unknown as import('express').Response;
      const req = { authUserId: user } as unknown as import('express').Request;
      machinePrivacyMiddleware(() => isLocal)(req, res, () => {});
      res.json({ session });
      return JSON.stringify(sent);
    };
    expect(run(false, 'bob')).not.toContain('Alice Mac');
    expect(run(false, 'alice')).toContain('Alice Mac');
    expect(run(true, 'bob')).toContain('Alice Mac');
  });
});

describe('machines named in text', () => {
  const machines = [
    { userId: 'alice', machineId: 'mac-1', machineName: 'Alice (Work) Mac' },
    { userId: 'alice', machineId: 'mac-2', machineName: 'PC' },
    { userId: 'alice', machineId: 'm-cloud', machineName: 'cloud' },
  ];
  const aliceSession = {
    ownerUserId: 'alice',
    machines: [
      { userId: 'alice', terms: ['mac-2', 'PC'] },
      { userId: 'alice', terms: ['m-cloud', 'cloud'] },
    ],
  };

  it("replaces the session's machines in its prose for other viewers, at any length", () => {
    const payload = {
      content: 'Finalize stopped on PC (mac-2); PCs elsewhere are fine',
      metadata: JSON.stringify({ kind: 'note', ranOn: { machine: 'PC' } }),
      ranOn: 'PC',
      phase_detail: JSON.stringify({ kind: 'waiting_for_machine', machine: 'PC' }),
      logTail: ['started on PC', 'ok'],
    };
    const out = redactForeignMachines(payload, 'bob', { machines, scope: aliceSession });
    expect(out.content).toBe(
      `Finalize stopped on ${OTHER_PERSONS_COMPUTER} (${OTHER_PERSONS_COMPUTER}); PCs elsewhere are fine`,
    );
    expect(JSON.parse(out.metadata).ranOn.machine).toBe(OTHER_PERSONS_COMPUTER);
    expect(out.ranOn).toBe(OTHER_PERSONS_COMPUTER);
    expect(JSON.parse(out.phase_detail).machine).toBe(OTHER_PERSONS_COMPUTER);
    expect(out.logTail).toEqual([`started on ${OTHER_PERSONS_COMPUTER}`, 'ok']);
    expect(redactForeignMachines(payload, 'alice', { machines, scope: aliceSession })).toBe(
      payload,
    );
  });

  it('leaves text with no session provenance alone, such as notes and wiki pages', () => {
    const note = { id: 'n1', title: 'Deploy', content: 'Deploy to cloud from the PC' };
    expect(redactForeignMachines(note, 'bob', { machines })).toBe(note);
    expect(redactForeignMachines({ pages: [note] }, 'bob', { machines, scope: null })).toEqual({
      pages: [note],
    });
  });

  it('never rewrites structured values, even inside a session that ran on "cloud"', () => {
    const payload = {
      target: { kind: 'cloud' },
      runner_kind: 'desktop',
      id: 'cloud',
      url: 'https://hub/cloud',
      owner_user_id: 'bob',
    };
    expect(redactForeignMachines(payload, 'bob', { machines, scope: aliceSession })).toBe(payload);
  });

  it('withholds machineId / machineName objects such as a preview runsOn', () => {
    const event = { type: 'agenthub_preview', runsOn: { machineId: 'mac-2', machineName: 'PC' } };
    expect(redactForeignMachines(event, 'alice', { machines })).toBe(event);
    expect(redactForeignMachines(event, 'bob', { machines }).runsOn).toEqual({
      machineId: null,
      machineName: OTHER_PERSONS_COMPUTER,
      otherPerson: true,
    });
  });

  it('finds the owner of a row without one by its machine id; unknown is someone else', () => {
    const run = { id: 'run', runner_machine_id: 'mac-2', runner_machine_name: 'PC' };
    expect(redactForeignMachines(run, 'alice', { machines })).toBe(run);
    expect(redactForeignMachines(run, 'bob', { machines })).toMatchObject({
      runner_machine_id: null,
      runner_machine_name: OTHER_PERSONS_COMPUTER,
    });
    expect(
      redactForeignMachines({ runner_machine_id: 'unknown', runner_machine_name: 'Z' }, 'alice', {
        machines: [],
      }).runner_machine_name,
    ).toBe(OTHER_PERSONS_COMPUTER);
  });

  it('scopes a row by its own session_id, wherever it appears', () => {
    const scopeOf = (id: string) => (id === 'alice-s' ? aliceSession : null);
    const payload = {
      runs: [
        { id: 'r1', session_id: 'alice-s', failure_reason: 'PC went offline' },
        { id: 'r2', session_id: 'other', failure_reason: 'PC went offline' },
      ],
    };
    const out = redactForeignMachines(payload, 'bob', { machines, scopeOf });
    expect(out.runs[0].failure_reason).toBe(`${OTHER_PERSONS_COMPUTER} went offline`);
    expect(out.runs[1].failure_reason).toBe('PC went offline');
    expect(redactForeignMachines(payload, 'alice', { machines, scopeOf })).toBe(payload);
  });

  it('pre-checks session events only for viewers who do not own the session', () => {
    const scopeOf = () => aliceSession;
    const msg = JSON.stringify({ sessionId: 's', content: 'on PC' });
    expect(mayNameMachine(msg, 'bob', scopeOf)).toBe(true);
    expect(mayNameMachine(msg, 'alice', scopeOf)).toBe(false);
    expect(mayNameMachine(msg, 'bob', () => null)).toBe(false);
    // A session row nested anywhere in the event counts too.
    const nested = JSON.stringify({
      type: 'message',
      message: { session_id: 's', content: 'on PC' },
    });
    expect(mayNameMachine(nested, 'bob', scopeOf)).toBe(true);
  });

  it('delivers a nested session message envelope without its machine to other viewers', () => {
    const data = {
      type: 'message',
      message: {
        session_id: 'alice-session',
        role: 'system',
        content: 'Waiting for PC: the manager runs there.',
        metadata: JSON.stringify({ machine: 'PC' }),
      },
    };
    const send = viewerSerializer(data, JSON.stringify(data), () => false, {
      machines,
      scopeOf: (id) => (id === 'alice-session' ? aliceSession : null),
    });
    expect(send({ userId: 'bob' })).not.toMatch(/\bPC\b/);
    expect(send({ userId: 'bob' })).toContain(`Waiting for ${OTHER_PERSONS_COMPUTER}`);
    expect(send({ userId: 'alice' })).toContain('Waiting for PC');
  });

  it('fails closed on a machine id two users reported, and trusts session provenance', () => {
    const shared = [
      { userId: 'alice', machineId: 'dup', machineName: 'Alice Mac' },
      { userId: 'bob', machineId: 'dup', machineName: 'Bob Mac' },
    ];
    const runsOn = { machineId: 'dup', machineName: 'Alice Mac' };
    // No provenance: the id alone cannot say whose it is, so nobody sees the name.
    expect(
      redactForeignMachines({ runsOn }, 'bob', { machines: shared, scopeOf: null }).runsOn,
    ).toMatchObject({ machineId: null, machineName: OTHER_PERSONS_COMPUTER });
    // An event about Alice's session: Alice's machine, hidden from Bob, shown to Alice.
    const event = { type: 'agenthub_preview', sessionId: 'alice-s', runsOn };
    const aliceScope = () => ({
      ownerUserId: 'alice',
      machines: [{ userId: 'alice', terms: ['dup', 'Alice Mac'] }],
    });
    const send = viewerSerializer(event, JSON.stringify(event), () => false, {
      machines: shared,
      scopeOf: aliceScope,
    });
    expect(send({ userId: 'bob' })).not.toContain('Alice Mac');
    expect(send({ userId: 'alice' })).toContain('Alice Mac');
    // A Finalize row of Alice's session read by Bob.
    const run = {
      session_id: 'alice-s',
      runner_machine_id: 'dup',
      runner_machine_name: 'Alice Mac',
    };
    expect(
      redactForeignMachines(run, 'bob', { machines: shared, scopeOf: aliceScope }),
    ).toMatchObject({ runner_machine_id: null, runner_machine_name: OTHER_PERSONS_COMPUTER });
    expect(redactForeignMachines(run, 'alice', { machines: shared, scopeOf: aliceScope })).toBe(
      run,
    );
  });

  it('delivers a preview broadcast with the machine only to its owner', () => {
    const data = {
      type: 'agenthub_preview',
      sessionId: 's-preview',
      runsOn: { machineId: 'mac-2', machineName: 'PC' },
      logTail: ['listening on PC'],
    };
    const send = viewerSerializer(data, JSON.stringify(data), () => false, {
      machines,
      scopeOf: () => aliceSession,
    });
    expect(send({ userId: 'alice' })).toContain('"PC"');
    const theirs = send({ userId: 'bob' });
    expect(theirs).not.toMatch(/\bPC\b|mac-2/);
  });
});

describe('streamed text', () => {
  const scope = {
    ownerUserId: 'alice',
    machines: [{ userId: 'alice', terms: ['mac-1', 'Alice Secret MacBook'] }],
  };
  const scopeOf = () => scope;
  // The envelope chat.ts broadcasts for each assistant_text delta.
  const stream = (chunk: string, content: string) => ({
    type: 'stream',
    messageId: 'm1',
    sessionId: 'alice-s',
    agentId: 'dev',
    agentName: 'Dev',
    agentColor: null,
    chunk,
    content,
    engine: 'claude-code',
    model: 'm',
  });

  it('never shows a machine name split across stream events, even in part', () => {
    const pieces = ['Building on Al', 'ice Sec', 'ret MacBook now', '.'];
    let content = '';
    const seen: string[] = [];
    for (const piece of pieces) {
      content += piece;
      const data = stream(piece, content);
      const send = viewerSerializer(data, JSON.stringify(data), () => false, { scopeOf });
      const out = JSON.parse(send({ userId: 'bob' }));
      expect(out.chunk).toBe('');
      seen.push(out.content);
      // The owner gets every piece as is.
      expect(JSON.parse(send({ userId: 'alice' }))).toEqual(data);
    }
    expect(seen).toEqual([
      'Building on ',
      'Building on ',
      `Building on ${OTHER_PERSONS_COMPUTER} now`,
      `Building on ${OTHER_PERSONS_COMPUTER} now.`,
    ]);
    for (const text of seen) expect(text).not.toMatch(/Al|Secret|MacBook/);
  });

  it('withholds partial and thinking frames and scrubs the final frame', () => {
    const frame = (event: Record<string, unknown>) => ({
      type: 'session-event',
      sessionId: 'alice-s',
      messageId: 'm1',
      seq: 1,
      event,
    });
    const send = (event: Record<string, unknown>) =>
      JSON.parse(
        viewerSerializer(frame(event), JSON.stringify(frame(event)), () => false, { scopeOf })({
          userId: 'bob',
        }),
      ).event;
    expect(send({ type: 'assistant_text', text: 'on Alice Se', partial: true }).text).toBe('');
    expect(send({ type: 'thinking', text: 'cret MacBook is slow' }).text).toBe('');
    expect(
      send({ type: 'assistant_text', text: 'Built on Alice Secret MacBook.', partial: false }).text,
    ).toBe(`Built on ${OTHER_PERSONS_COMPUTER}.`);
  });

  it('holds back only a trailing word start that could begin a name', () => {
    expect(holdBackPartialName('run on Al', ['Alice Mac'])).toBe('run on ');
    expect(holdBackPartialName('run on Alice M', ['Alice Mac'])).toBe('run on ');
    expect(holdBackPartialName('Social', ['Alice Mac'])).toBe('Social');
    expect(holdBackPartialName('done.', ['Alice Mac'])).toBe('done.');
  });
});

describe('sessionIdFromPath', () => {
  it('names the session of a session path, null for an unknown one, undefined otherwise', () => {
    expect(sessionIdFromPath('/api/sessions/s%201/messages')).toBe('s 1');
    expect(sessionIdFromPath('/api/messages/no-such-message/events')).toBeNull();
    expect(sessionIdFromPath('/api/finalize-runs/no-such-run/check-suggestions')).toBeNull();
    expect(sessionIdFromPath('/api/projects/p/finalize/no-such-run/cancel')).toBeNull();
    expect(sessionIdFromPath('/api/tasks/no-such-task')).toBeNull();
    expect(sessionIdFromPath('/api/projects/p/notes')).toBeUndefined();
    expect(sessionIdFromPath('/api/chat/messages/m1')).toBeUndefined();
  });
});

describe('shapes no rule lists', () => {
  const scope = {
    ownerUserId: 'alice',
    machines: [{ userId: 'alice', terms: ['mac-1', 'Alice Secret MacBook'] }],
  };

  it("withholds a poller's machine and skip reason from other viewers", () => {
    // The event SessionPollerScheduler broadcasts for a desktop-run session's poller.
    const data = {
      type: 'session_poller_updated',
      sessionId: 'alice-s',
      poller: {
        id: 'p1',
        sessionId: 'alice-s',
        status: 'active',
        task: 'Check dev',
        lastSkipReason: 'Alice Secret MacBook is offline',
        machine: { name: 'Alice Secret MacBook', online: true },
      },
    };
    const send = viewerSerializer(data, JSON.stringify(data), () => false, {
      scopeOf: () => scope,
    });
    const theirs = JSON.parse(send({ userId: 'bob' }));
    expect(JSON.stringify(theirs)).not.toContain('Alice Secret MacBook');
    expect(theirs.poller.machine).toEqual({ name: OTHER_PERSONS_COMPUTER, online: true });
    expect(theirs.poller.status).toBe('active');
    expect(JSON.parse(send({ userId: 'alice' }))).toEqual(data);
  });

  it('keeps a runner status event whole for its owner when another user reports the same id', () => {
    const machines = [
      { userId: 'alice', machineId: 'dup', machineName: 'Alice Mac' },
      { userId: 'bob', machineId: 'dup', machineName: 'Bob Mac' },
    ];
    // As attachDesktopRunnerStatusBroadcast sends it, to its owner only.
    const data = {
      type: 'desktop_runner_status',
      ownerUserId: 'alice',
      machineId: 'dup',
      machineName: 'Alice Mac',
      online: true,
    };
    const send = viewerSerializer(data, JSON.stringify(data), () => false, {
      machines,
      scopeOf: () => null,
    });
    expect(JSON.parse(send({ userId: 'alice' }))).toEqual(data);
    expect(send({ userId: 'bob' })).not.toContain('Alice Mac');
  });

  it('leaves values under structural keys alone', () => {
    expect(isStructuralKey('kind')).toBe(true);
    expect(isStructuralKey('runner_kind')).toBe(true);
    expect(isStructuralKey('machineId')).toBe(true);
    expect(isStructuralKey('created_at')).toBe(true);
    expect(isStructuralKey('name')).toBe(false);
    expect(isStructuralKey('lastSkipReason')).toBe(false);
  });
});

describe('session provenance in nested objects', () => {
  const alice = { ownerUserId: 'alice', machines: [{ userId: 'alice', terms: ['Alice Mac'] }] };
  const scopeOf = (id: string) => (id === 'a' ? alice : null);

  it('scopes an object by the one session its nested objects name', () => {
    const n = {
      title: 'Waiting for Alice Mac',
      body: 'Alice Mac is offline',
      data: { sessionId: 'a' },
    };
    const out = redactForeignMachines(n, 'bob', { machines: [], scopeOf });
    expect(out.title).toBe(`Waiting for ${OTHER_PERSONS_COMPUTER}`);
    expect(out.body).toBe(`${OTHER_PERSONS_COMPUTER} is offline`);
  });

  it('does not scope a container by sessions inside its lists, or by two different sessions', () => {
    const list = { note: 'Alice Mac', rows: [{ sessionId: 'a', text: 'Alice Mac' }] };
    const out = redactForeignMachines(list, 'bob', { machines: [], scopeOf });
    expect(out.note).toBe('Alice Mac');
    expect(out.rows[0].text).toBe(OTHER_PERSONS_COMPUTER);
    const two = { note: 'Alice Mac', x: { sessionId: 'a' }, y: { sessionId: 'b' } };
    expect(redactForeignMachines(two, 'bob', { machines: [], scopeOf }).note).toBe('Alice Mac');
  });
});

describe('caches per database', () => {
  // The tables machine-privacy reads, as two organizations' databases with
  // the same session id and the same version counter.
  async function orgDb(owner: string, machine: string) {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, owner_user_id TEXT, runner_machine_id TEXT,
        runner_machine_name TEXT, linked_epic_id TEXT, worker_card_id TEXT);
      CREATE TABLE finalize_runs (session_id TEXT, runner_machine_id TEXT, runner_machine_name TEXT);
      CREATE TABLE kanban_epics (id TEXT, manager_session_id TEXT, run_target_user_id TEXT,
        run_target_machine_id TEXT, run_target_machine_name TEXT);
      CREATE TABLE kanban_cards (id TEXT, epic_id TEXT, machine_wait_user_id TEXT,
        machine_wait_machine_id TEXT, machine_wait_machine_name TEXT);
      CREATE TABLE session_epic_links (session_id TEXT, epic_id TEXT);
      CREATE TABLE machine_mentions (scope_kind TEXT, scope_id TEXT, user_id TEXT,
        machine_id TEXT, machine_name TEXT);
      CREATE TABLE machine_privacy_version (v INTEGER NOT NULL);
      INSERT INTO machine_privacy_version VALUES (7);
    `);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, NULL, NULL)').run(
      'same-id',
      owner,
      `${machine}-id`,
      machine,
    );
    return db as unknown as Parameters<typeof sessionScope>[1];
  }

  it("never answers for one organization's database from another's cache", async () => {
    const a = await orgDb('alice', 'Alice Mac');
    const b = await orgDb('bob', 'Bob Mac');
    expect(sessionScope('same-id', a)?.ownerUserId).toBe('alice');
    expect(sessionScope('same-id', b)?.ownerUserId).toBe('bob');
    expect(sessionScope('same-id', a)?.machines[0].terms).toContain('Alice Mac');
    expect(sessionScope('same-id', b)?.machines[0].terms).toContain('Bob Mac');
  });
});

describe('stored JSON strings', () => {
  const scope = {
    ownerUserId: 'alice',
    machines: [{ userId: 'alice', terms: ['Alice Secret MacBook'] }],
  };

  it('withholds a stored partial event holding only a piece of a name', () => {
    const row = {
      sessionId: 'a',
      payload: JSON.stringify({ type: 'assistant_text', text: 'on Alice Sec', partial: true }),
    };
    const out = redactForeignMachines(row, 'bob', { machines: [], scopeOf: () => scope });
    expect(JSON.parse(out.payload).text).toBe('');
  });

  it('applies the machine rules inside a JSON string with no session at all', () => {
    const machines = [{ userId: 'alice', machineId: 'mac-1', machineName: 'Alice Mac' }];
    const row = {
      metadata: JSON.stringify({ runsOn: { machineId: 'mac-1', machineName: 'Alice Mac' } }),
    };
    const out = redactForeignMachines(row, 'bob', { machines, scopeOf: null });
    expect(JSON.parse(out.metadata).runsOn.machineName).toBe(OTHER_PERSONS_COMPUTER);
    expect(mayNameMachine(JSON.stringify(row))).toBe(true);
    expect(redactForeignMachines(row, 'alice', { machines, scopeOf: null })).toBe(row);
  });
});
