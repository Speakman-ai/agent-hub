import { palette, withAlpha } from '@shared/designTokens';

// Dark theme colors matching the web app's Tailwind classes. Values the shared
// design tokens cover come from there; the rest are mobile-only shades.
export const colors = {
  // Grays (Tailwind gray scale)
  gray950: palette.gray950,
  gray900: palette.gray900,
  gray800: palette.gray800,
  gray750: '#292929',
  gray700: palette.gray700,
  gray600: palette.gray600,
  gray500: palette.gray500,
  gray400: palette.gray400,
  gray300: palette.gray300,
  gray200: palette.gray200,
  gray100: palette.gray100,
  white: palette.white,
  // Blues
  blue700: palette.blue700,
  blue600: palette.blue600,
  blue500: palette.blue500,
  blue400: palette.blue400,
  blue300: palette.blue300,
  // Emerald
  emerald800: palette.emerald800,
  emerald700: palette.emerald700,
  emerald600: palette.emerald600,
  emerald500: palette.emerald500,
  emerald400: palette.emerald400,
  emerald300: palette.emerald300,
  emerald800_50: withAlpha(palette.emerald800, 0.5),
  emerald900_50: 'rgba(6, 78, 59, 0.5)',
  // Red
  red600: palette.red600,
  red500: palette.red500,
  red400: palette.red400,
  red900_50: withAlpha(palette.red900, 0.5),
  // Yellow
  yellow400: palette.amber400,
  yellow900_50: withAlpha(palette.amber900, 0.5),
  // Purple (Claude Code)
  purple500: palette.violet500,
  purple400: palette.violet400,
  purple900_40: withAlpha(palette.violet900, 0.4),
  // Indigo
  indigo700: palette.indigo700,
  indigo600: palette.indigo600,
  indigo500: palette.indigo500,
  indigo400: palette.indigo400,
  indigo300: palette.indigo300,
  indigo900_40: 'rgba(49, 46, 129, 0.4)',
  // Sky (per-user filter chips)
  sky400: palette.sky400,
  sky300: palette.sky300,
  sky500_15: 'rgba(14, 165, 233, 0.15)',
  // Amber
  amber400: palette.amber400,
  amber900_40: withAlpha(palette.amber900, 0.4),
  // Teal (todo Session link badge)
  teal500: palette.teal500,
  teal300: palette.teal300,
  teal900_30: 'rgba(19, 78, 74, 0.3)',
  // Rose
  rose400: palette.rose400,
  rose900_40: 'rgba(136, 19, 55, 0.4)',
  // Blue (dark backgrounds)
  blue900_40: withAlpha(palette.blue900, 0.4),
  // Emerald (dark backgrounds)
  emerald900_40: 'rgba(6, 78, 59, 0.4)',
  // Gray (dark backgrounds)
  gray700_40: withAlpha(palette.gray700, 0.4),
  // Transparent
  black50: withAlpha(palette.black, 0.5),
  black60: withAlpha(palette.black, 0.6),
};
