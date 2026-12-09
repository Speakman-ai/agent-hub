import { describe, expect, it, vi } from 'vitest';
import { openHubProject } from './openHubProject';

describe('openHubProject', () => {
  it('opens the chat of the project already shown, as on the start screen after a fallback', () => {
    const openChat = vi.fn();
    const switchProject = vi.fn();
    // No local project: the start screen shows, and the shown project resolves
    // to the signed-out Hub project the person then signs in to.
    openHubProject('billing', { shownProjectId: 'billing', openChat, switchProject });
    expect(openChat).toHaveBeenCalledWith('billing');
    expect(switchProject).not.toHaveBeenCalled();
  });

  it('switches to a project that is not shown', () => {
    const openChat = vi.fn();
    const switchProject = vi.fn();
    openHubProject('billing', { shownProjectId: 'scripts', openChat, switchProject });
    expect(switchProject).toHaveBeenCalledWith('billing');
    expect(openChat).not.toHaveBeenCalled();
  });
});
