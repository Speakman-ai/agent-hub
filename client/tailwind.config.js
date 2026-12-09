import typography from '@tailwindcss/typography';
import tailwindColors from 'tailwindcss/colors';
import plugin from 'tailwindcss/plugin';
import {
  colors,
  fonts,
  grayScaleSteps,
  lightColors,
  lightGrays,
  palette,
} from '../shared/designTokens.ts';
import {
  WHITE_VAR,
  grayVar,
  hueVar,
  proseColors,
  semanticVar,
  themeBaseStyles,
  varColor,
} from './src/theme/themeCss.ts';

const stack = (value) => value.split(/,\s*/);

const HUE_FAMILIES = [
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'purple',
  'fuchsia',
  'pink',
  'rose',
];

const darkGrays = Object.fromEntries(grayScaleSteps.map((s) => [s, palette[`gray${s}`]]));
const hues = Object.fromEntries(HUE_FAMILIES.map((f) => [f, { ...tailwindColors[f] }]));

/** Every gray family name renders the token gray, so nothing in the app is blue-gray. */
const grayScale = Object.fromEntries(grayScaleSteps.map((s) => [s, varColor(grayVar(s))]));

export const themeTokens = {
  darkGrays,
  lightGrays,
  hues,
  darkSemantic: colors,
  lightSemantic: lightColors,
};

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx,ts,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        white: varColor(WHITE_VAR),
        gray: grayScale,
        slate: grayScale,
        zinc: grayScale,
        neutral: grayScale,
        stone: grayScale,
        ...Object.fromEntries(
          HUE_FAMILIES.map((f) => [
            f,
            Object.fromEntries(Object.keys(hues[f]).map((s) => [s, varColor(hueVar(f, s))])),
          ]),
        ),
        gh: Object.fromEntries(Object.keys(colors).map((k) => [k, varColor(semanticVar(k))])),
      },
      typography: {
        DEFAULT: { css: proseColors() },
      },
      fontFamily: {
        sans: stack(fonts.sans),
        mono: stack(fonts.mono),
      },
    },
  },
  plugins: [
    typography,
    plugin(({ addBase }) => {
      addBase(themeBaseStyles(themeTokens));
    }),
  ],
};
