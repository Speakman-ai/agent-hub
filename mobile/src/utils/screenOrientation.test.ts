import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  platform: { OS: 'ios', isPad: false } as { OS: string; isPad?: boolean },
  lockAsync: vi.fn(async (_: string) => {}),
}));
vi.mock('react-native', () => ({ Platform: h.platform }));
vi.mock('expo-screen-orientation', () => ({
  lockAsync: h.lockAsync,
  OrientationLock: { PORTRAIT_UP: 'portrait', DEFAULT: 'any' },
}));
const { allowRotation, keepPhoneInPortrait } = await import('./screenOrientation');

const locks = async () => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  return h.lockAsync.mock.calls.map(([to]) => to);
};
beforeEach(() => {
  h.lockAsync.mockClear();
  Object.assign(h.platform, { OS: 'ios', isPad: false });
});

describe('screen orientation', () => {
  it('keeps an iPhone in portrait except while rotation is allowed', async () => {
    keepPhoneInPortrait();
    expect(await locks()).toEqual(['portrait']);
    const end = allowRotation();
    end();
    expect(await locks()).toEqual(['portrait', 'any', 'portrait']);
  });

  it('leaves Android to its manifest until rotation is allowed', async () => {
    h.platform.OS = 'android';
    keepPhoneInPortrait();
    expect(await locks()).toEqual([]);
    allowRotation()();
    expect(await locks()).toEqual(['any', 'portrait']);
  });

  it('never touches an iPad, which always rotates', async () => {
    h.platform.isPad = true;
    keepPhoneInPortrait();
    allowRotation()();
    expect(await locks()).toEqual([]);
  });

  it('goes on when the system refuses', async () => {
    h.lockAsync.mockRejectedValueOnce(new Error('no'));
    allowRotation()();
    expect(await locks()).toEqual(['any', 'portrait']);
  });
});
