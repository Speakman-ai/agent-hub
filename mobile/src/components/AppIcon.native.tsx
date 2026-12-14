import React from 'react';
import { resolveAppLucideIcon } from '../utils/appIconLucide';

// AppIcon renders on every frame of busy screens; one unmapped name must not flood Metro.
const warnedUnmappedNames = new Set<string>();

export function warnUnmappedIconOnce(name: string): void {
  if (warnedUnmappedNames.has(name)) return;
  warnedUnmappedNames.add(name);
  console.warn(`[AppIcon] no Lucide mapping for "${name}"`);
}

/**
 * Native app chrome icons — Lucide SVG (no font loading; Expo Go safe).
 */
export default function AppIcon({ name, size = 20, color, style, strokeWidth = 2, ...rest }: any) {
  const Icon = resolveAppLucideIcon(name);
  if (!Icon) {
    if (__DEV__) {
      warnUnmappedIconOnce(String(name));
    }
    return null;
  }
  return <Icon size={size} color={color} strokeWidth={strokeWidth} style={style} {...rest} />;
}
