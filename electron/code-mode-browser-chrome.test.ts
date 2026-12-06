import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { designTokenCssVariables, layout } from '../shared/designTokens.js';
import {
  BROWSER_ADDRESS_BAR_HEIGHT,
  BROWSER_CHROME_FOCUS_BORDER,
  BROWSER_CHROME_HEIGHT,
} from './code-mode-layout.js';

const html = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'code-mode-shell.html'),
  'utf8',
);

/** Declarations of the shell stylesheet's rule for exactly `selector`. */
function rule(selector: string): Map<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(html);
  if (!m) throw new Error(`no rule for ${selector} in code-mode-shell.html`);
  const decls = new Map<string, string>();
  for (const d of m[1].split(';')) {
    const i = d.indexOf(':');
    if (i > 0) decls.set(d.slice(0, i).trim(), d.slice(i + 1).trim());
  }
  return decls;
}

describe('browser chrome height', () => {
  it('draws the tab row at the shared tab strip height', () => {
    expect(rule('#browser-tabs-row').get('height')).toBe('var(--ah-tab-strip-height)');
    expect(new Map(designTokenCssVariables()).get('--ah-tab-strip-height')).toBe(
      `${layout.tabStrip}px`,
    );
  });

  it('adds up to BROWSER_CHROME_HEIGHT, so the browser view sits right under it', () => {
    expect(rule('#browser-bar').get('height')).toBe(`${BROWSER_ADDRESS_BAR_HEIGHT}px`);
    expect(rule('#browser-chrome').get('border-top')).toMatch(
      new RegExp(`^${BROWSER_CHROME_FOCUS_BORDER}px solid`),
    );
    expect(BROWSER_CHROME_HEIGHT).toBe(
      BROWSER_CHROME_FOCUS_BORDER + layout.tabStrip + BROWSER_ADDRESS_BAR_HEIGHT,
    );
    expect(rule('#browser-chrome').get('height')).toBe(`${BROWSER_CHROME_HEIGHT}px`);
  });

  it('matches the editor tab strip', () => {
    expect(layout.tabStrip).toBe(35);
    expect(BROWSER_CHROME_HEIGHT).toBe(77);
  });
});
