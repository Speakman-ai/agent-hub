import { describe, expect, it } from 'vitest';
import { sessionControlAppIcon } from './sessionControlIcons';

describe('sessionControlAppIcon', () => {
  it('maps Consult to the mobile AppIcon singular chat bubble name', () => {
    const iconName = sessionControlAppIcon('consult');

    expect(iconName).toBe('chatbubble-outline');
  });

  it('falls back to the default icon for the retired VM (isolated) mode', () => {
    expect(sessionControlAppIcon('isolated')).toBe('construct-outline');
  });

  it('maps Autopilot to rocket-outline', () => {
    expect(sessionControlAppIcon('autopilot')).toBe('rocket-outline');
    expect(sessionControlAppIcon('no-guardrails')).toBe('flash');
  });
});
