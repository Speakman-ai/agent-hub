import { describe, expect, it } from 'vitest';
import { agentLiveViewUrl } from './agent-live-view.js';

describe('agentLiveViewUrl', () => {
  it('sits next to the app page and drops its route', () => {
    expect(agentLiveViewUrl('http://localhost:3051/?x=1#/chat', 's 1')).toBe(
      'http://localhost:3051/?agentBrowser=s+1',
    );
  });

  it('needs a web page', () => {
    expect(agentLiveViewUrl('file:///error.html', 's-1')).toBeNull();
    expect(agentLiveViewUrl('', 's-1')).toBeNull();
  });
});
