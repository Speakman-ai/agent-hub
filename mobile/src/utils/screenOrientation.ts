/**
 * The app is made for portrait on phones; only a video may be turned. iPads
 * always follow the way they are held. Android's manifest already says
 * portrait, but an iPhone has to be told at the start, since its Info.plist
 * must list every orientation the app ever uses.
 */
import { Platform } from 'react-native';

const isPhone = () =>
  Platform.OS === 'android' || (Platform.OS === 'ios' && !(Platform as { isPad?: boolean }).isPad);

async function lock(to: 'PORTRAIT_UP' | 'DEFAULT'): Promise<void> {
  try {
    const { lockAsync, OrientationLock } = await import('expo-screen-orientation');
    await lockAsync(OrientationLock[to]);
  } catch {
    /* The system may refuse. Every screen still works in the other orientation. */
  }
}

export function keepPhoneInPortrait(): void {
  if (isPhone() && Platform.OS === 'ios') void lock('PORTRAIT_UP');
}

/** Follow the phone until the returned function is called. */
export function allowRotation(): () => void {
  if (!isPhone()) return () => {};
  const allowed = lock('DEFAULT');
  return () => void allowed.then(() => lock('PORTRAIT_UP'));
}
