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

  it('maps No Guardrails to flash and a stale autopilot value to the default icon', () => {
    expect(sessionControlAppIcon('autopilot')).toBe('construct-outline');
    expect(sessionControlAppIcon('no-guardrails')).toBe('flash');
  });
});
