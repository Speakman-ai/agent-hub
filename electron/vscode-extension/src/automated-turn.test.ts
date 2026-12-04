import { automatedTurnStatus } from './automated-turn.js';

describe('automatedTurnStatus', () => {
  it('hides with no turn', () => {
    expect(automatedTurnStatus(null, 0)).toBeNull();
  });

  it('names the source and elapsed time, and offers Stop', () => {
    expect(
      automatedTurnStatus({ source: 'Epic manager', startedAt: 0, stopping: false }, 5 * 60_000),
    ).toEqual({
      text: '$(robot) Epic manager running',
      tooltip:
        'Agent Hub: an automated turn (Epic manager) is running on this session, 5 min. Click to stop it.',
    });
  });

  it('says stopping once pressed, and keeps Hub text literal', () => {
    expect(automatedTurnStatus({ source: '$(x)', startedAt: 0, stopping: true }, 0)?.text).toBe(
      '$(loading~spin) $​(x) stopping',
    );
  });
});
