import { describe, expect, it } from 'vitest';
import { isHostedTerminalEnabled } from './hosted-terminal.js';

describe('isHostedTerminalEnabled', () => {
  it('is off on a Hub server and on in the desktop app by default', () => {
    expect(isHostedTerminalEnabled({ env: {}, localBundled: false })).toBe(false);
    expect(isHostedTerminalEnabled({ env: {}, localBundled: true })).toBe(true);
  });

  it('follows AGENT_HUB_HOSTED_TERMINAL in either direction', () => {
    expect(
      isHostedTerminalEnabled({ env: { AGENT_HUB_HOSTED_TERMINAL: 'on' }, localBundled: false }),
    ).toBe(true);
    expect(
      isHostedTerminalEnabled({
        env: { AGENT_HUB_HOSTED_TERMINAL: ' TRUE ' },
        localBundled: false,
      }),
    ).toBe(true);
    expect(
      isHostedTerminalEnabled({ env: { AGENT_HUB_HOSTED_TERMINAL: 'off' }, localBundled: true }),
    ).toBe(false);
  });

  it('ignores an unrecognized value', () => {
    expect(
      isHostedTerminalEnabled({ env: { AGENT_HUB_HOSTED_TERMINAL: 'maybe' }, localBundled: false }),
    ).toBe(false);
  });
});
