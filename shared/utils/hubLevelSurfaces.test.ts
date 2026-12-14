import { describe, expect, it } from 'vitest';
import { HUB_LEVEL_API_PATH_RE, hubLevelEventApplies } from './hubLevelSurfaces';

describe('hubLevelEventApplies', () => {
  const HUB_A = 'https://a.example.com';
  it('applies Hub-level events only from the shown source', () => {
    const fromA = { type: 'notification_created', hubScope: HUB_A };
    const local = { type: 'notification_created' };
    expect(hubLevelEventApplies(fromA, HUB_A)).toBe(true);
    expect(hubLevelEventApplies(fromA, 'https://b.example.com')).toBe(false);
    expect(hubLevelEventApplies(fromA, 'local')).toBe(false);
    expect(hubLevelEventApplies(local, 'local')).toBe(true);
    expect(hubLevelEventApplies(local, HUB_A)).toBe(false);
  });

  it('leaves every other event alone', () => {
    expect(hubLevelEventApplies({ type: 'kanban_update', hubScope: HUB_A }, 'local')).toBe(true);
    expect(hubLevelEventApplies({ type: 'message' }, HUB_A)).toBe(true);
  });
});

describe('HUB_LEVEL_API_PATH_RE', () => {
  it('matches Hub-level paths only at the API root', () => {
    expect(HUB_LEVEL_API_PATH_RE.test('/api/me/reminders')).toBe(true);
    expect(HUB_LEVEL_API_PATH_RE.test('/api/sessions/s/preview/proxy/api/chat')).toBe(false);
    expect(HUB_LEVEL_API_PATH_RE.test('/api/auth/google/callback')).toBe(false);
    expect(HUB_LEVEL_API_PATH_RE.test('/api/transcribe')).toBe(true);
    expect(HUB_LEVEL_API_PATH_RE.test('/api/transcribe-batch')).toBe(false);
  });
});
