import typography from '@tailwindcss/typography';
import { colors, fonts, palette } from '../shared/designTokens.ts';

const stack = (value) => value.split(/,\s*/);

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx,ts,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        gray: {
          850: palette.gray850,
        },
        gh: { ...colors },
      },
      fontFamily: {
        sans: stack(fonts.sans),
        mono: stack(fonts.mono),
      },
    },
  },
  plugins: [typography],
};
