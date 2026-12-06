import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { designTokenCssVariables, layout } from '../shared/designTokens.js';
import {
  BROWSER_ADDRESS_BAR_HEIGHT,
  DIVIDER_WIDTH,
  FLOW_BAR_HEIGHT,
  FLOW_PROMPT_ROW_HEIGHT,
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

  it('aligns tabs without a focus border consuming layout space', () => {
    expect(rule('#browser-chrome').get('border-top')).toBeUndefined();
    expect(rule('#browser-bar').get('height')).toBe('var(--ah-tab-strip-height)');
    expect(BROWSER_ADDRESS_BAR_HEIGHT).toBe(layout.tabStrip);
    expect(BROWSER_CHROME_HEIGHT).toBe(2 * layout.tabStrip);
    expect(rule('#browser-chrome').get('height')).toBe('calc(2 * var(--ah-tab-strip-height))');
  });

  it('uses one hairline between panes and full-height flow rows', () => {
    expect(DIVIDER_WIDTH).toBe(layout.divider);
    expect(FLOW_BAR_HEIGHT).toBe(2 * layout.tabStrip);
    expect(FLOW_PROMPT_ROW_HEIGHT).toBe(layout.tabStrip);
    expect(rule('.flow-row').get('height')).toBe('var(--ah-tab-strip-height)');
    expect(rule('.flow-field').get('height')).toBe('var(--ah-tab-strip-height)');
    expect(rule('#problems-head').get('height')).toBe('var(--ah-tab-strip-height)');
  });
});
