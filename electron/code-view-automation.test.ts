import { codeViewAutomation } from './code-view-automation.js';
import type { AutomatedTurn } from './automated-turns.js';
const ref = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's' };
const turn: AutomatedTurn = {
  hubUrl: ref.hubUrl,
  remoteProjectId: 'p',
  sessionId: 's',
  turnId: 't',
  sessionName: 'Session',
  agentId: 'a',
  source: 'poller',
  startedAt: 1,
  stopping: false,
};
it('reads and stops local automation with no loaded editor', () => {
  const stop = vi.fn(() => true);
  expect(codeViewAutomation(ref, false, [turn], stop)).toEqual({
    ok: true,
    state: { source: 'Poller', stopping: false },
  });
  expect(stop).not.toHaveBeenCalled();
  expect(codeViewAutomation(ref, true, [turn], stop)).toEqual({
    ok: true,
    state: { source: 'Poller', stopping: true },
  });
  expect(stop).toHaveBeenCalledWith(ref.hubUrl, 't');
  stop.mockReturnValue(false);
  expect(codeViewAutomation(ref, true, [turn], stop)).toMatchObject({ ok: false });
});
it('never displays or stops a turn from another Hub, project or session', () => {
  const stop = vi.fn(() => true);
  for (const other of [
    { ...ref, hubUrl: 'https://other.test' },
    { ...ref, projectId: 'other' },
    { ...ref, sessionId: 'other' },
  ]) {
    expect(codeViewAutomation(other, true, [turn], stop)).toEqual({ ok: true, state: null });
  }
  expect(stop).not.toHaveBeenCalled();
});
