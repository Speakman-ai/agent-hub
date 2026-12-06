import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  EDITOR_LAYOUT,
  SOURCE_RULES,
  checkRule,
  editorLayoutRules,
  parseEditorLayout,
} from '../../editor-build/scripts/removed.mjs';
import { layout } from '../../shared/designTokens.ts';

const recorded = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../editor-build/editor-layout.json'), 'utf8'),
);

// Excerpts of the pinned VS Code sources the rules read.
const TABS = 'lib/vscode/src/vs/workbench/browser/parts/editor/editorTabsControl.ts';
const PART = 'lib/vscode/src/vs/workbench/browser/part.ts';
const upstreamTabs = (normal) =>
  `\tprivate static readonly EDITOR_TAB_HEIGHT = {\n\t\tnormal: ${normal} as const,\n\t\tcompact: 22 as const,\n`;
const upstreamPart = (title) =>
  `class PartLayout {\n\n\tprivate static readonly HEADER_HEIGHT = 35;\n\tprivate static readonly TITLE_HEIGHT = ${title};\n\tprivate static readonly FOOTER_HEIGHT = 35;\n`;

describe('the editor layout record', () => {
  it('matches the shared tab strip token', () => {
    expect(EDITOR_LAYOUT).toEqual(recorded);
    expect(layout.tabStrip).toBe(EDITOR_LAYOUT.editorTabHeight);
    expect(layout.tabStrip).toBe(EDITOR_LAYOUT.partTitleHeight);
  });

  it('is checked against the fetched sources by check-source', () => {
    const files = SOURCE_RULES.map((r) => r.file);
    expect(files).toContain(TABS);
    expect(files).toContain(PART);
  });

  it('passes the pinned upstream and fails when a height moves', () => {
    const [tabs, part] = editorLayoutRules(EDITOR_LAYOUT);
    expect(checkRule(tabs, upstreamTabs(EDITOR_LAYOUT.editorTabHeight))).toEqual([]);
    expect(checkRule(part, upstreamPart(EDITOR_LAYOUT.partTitleHeight))).toEqual([]);

    const moved = checkRule(tabs, upstreamTabs(36));
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatch(/EDITOR_TAB_HEIGHT\.normal is no longer 35/);
    expect(moved[0]).toMatch(/editor-build\/editor-layout\.json and layout\.tabStrip/);
    expect(checkRule(part, upstreamPart(36))[0]).toMatch(/TITLE_HEIGHT is no longer 35/);
    // 350 must not pass for 35.
    expect(checkRule(part, upstreamPart(350))).toHaveLength(1);
    expect(checkRule(tabs, upstreamTabs(350))).toHaveLength(1);
  });

  it('refuses a record without positive integer heights', () => {
    expect(() => parseEditorLayout('{"editorTabHeight":35}')).toThrow(/partTitleHeight/);
    expect(() => parseEditorLayout('{"editorTabHeight":0,"partTitleHeight":35}')).toThrow(
      /editorTabHeight/,
    );
  });
});
