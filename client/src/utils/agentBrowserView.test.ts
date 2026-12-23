import { describe, expect, it } from 'vitest';
import { agentBrowserViewSession } from './agentBrowserView';

describe('agentBrowserViewSession', () => {
  it('names the session only on the live view page', () => {
    expect(agentBrowserViewSession('?agentBrowser=s-1')).toBe('s-1');
    expect(agentBrowserViewSession('?agentBrowser=')).toBeNull();
    expect(agentBrowserViewSession('')).toBeNull();
  });
});
