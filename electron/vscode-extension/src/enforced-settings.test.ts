import { ENFORCED_SETTINGS_ENV } from '../../code-mode-editor-protocol.js';
import {
  enforcedSettingsMessage,
  noticeEnforcedSettings,
  overriddenSettings,
} from './enforced-settings.js';

function store(initial?: string) {
  let value = initial;
  return {
    read: vi.fn(async () => value),
    write: vi.fn(async (v: string) => {
      value = v;
    }),
  };
}

describe('enforced settings notice', () => {
  it('reads the overridden keys from the env', () => {
    expect(overriddenSettings({ [ENFORCED_SETTINGS_ENV]: ' b, a ,' })).toEqual(['a', 'b']);
    expect(overriddenSettings({})).toEqual([]);
  });

  it('shows once per set of keys', async () => {
    const env = { [ENFORCED_SETTINGS_ENV]: 'chat.disableAIFeatures' };
    const seen = store();
    const show = vi.fn();
    expect(await noticeEnforcedSettings(env, seen, show)).toBe(true);
    expect(show).toHaveBeenCalledWith(enforcedSettingsMessage(['chat.disableAIFeatures']));
    expect(await noticeEnforcedSettings(env, seen, show)).toBe(false);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it('stays quiet with nothing overridden', async () => {
    const show = vi.fn();
    const seen = store();
    expect(await noticeEnforcedSettings({}, seen, show)).toBe(false);
    expect(seen.write).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it('still shows when the marker cannot be read', async () => {
    const show = vi.fn();
    const seen = { read: vi.fn().mockRejectedValue(new Error('ENOENT')), write: vi.fn() };
    seen.write.mockResolvedValue(undefined);
    expect(await noticeEnforcedSettings({ [ENFORCED_SETTINGS_ENV]: 'x' }, seen, show)).toBe(true);
  });
});
