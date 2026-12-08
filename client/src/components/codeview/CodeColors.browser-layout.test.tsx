import { afterAll, beforeAll, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { render, waitFor } from '@testing-library/react';
import { chromium, type Browser } from '@playwright/test';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import loadConfig from 'tailwindcss/loadConfig';
import { DiffView, DiffModeEnum } from '@git-diff-view/react';
import { syntax } from '@shared/designTokens';
import { scopedHighlightJsCss } from '@shared/syntaxHighlight';
import { CodeEditor } from './CodeEditor';
import { diffRenderFor } from './webDiffModel';

let browser: Browser;
let css: string;
const SOURCE = `import { run } from './run';\n// keep it short\nexport const answer: number = 42;\nconst label = "done";\n`;
const DIFF = `--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n import { run } from './run';\n-export const answer = 41;\n+export const answer: number = 42;\n const label = "done";\n`;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  const tw = (
    await postcss([tailwindcss(loadConfig(`${process.cwd()}/tailwind.config.js`))]).process(
      '@tailwind base; @tailwind components; @tailwind utilities;',
      { from: undefined },
    )
  ).css;
  css = [
    tw,
    readFileSync(`${process.cwd()}/src/styles/syntax-highlight.css`, 'utf8'),
    readFileSync(`${process.cwd()}/node_modules/@git-diff-view/react/styles/diff-view.css`, 'utf8'),
  ].join('\n');
}, 30_000);
afterAll(async () => {
  await browser?.close();
});

const rgb = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

it('draws the editor text colored and exactly under the textarea', async () => {
  const view = render(
    <div style={{ width: 600, height: 300, display: 'flex', flexDirection: 'column' }}>
      <CodeEditor ariaLabel="Edit a.ts" language="typescript" value={SOURCE} onChange={() => {}} />
    </div>,
  );
  const page = await browser.newPage({ viewport: { width: 640, height: 340 } });
  try {
    await page.setContent(
      `<html class="dark"><style>${css}</style>${view.container.innerHTML}</html>`,
    );
    await page.evaluate((text) => {
      (document.querySelector('textarea') as HTMLTextAreaElement).value = text;
    }, SOURCE);
    const pre = page.getByTestId('code-editor-highlight');
    const box = page.getByLabel('Edit a.ts');
    expect(await pre.boundingBox()).toEqual(await box.boundingBox());
    const metrics = (sel: string) =>
      page.$eval(sel, (el) => {
        const s = getComputedStyle(el);
        return [s.fontFamily, s.fontSize, s.lineHeight, s.padding, s.whiteSpace, s.tabSize];
      });
    expect(await metrics('textarea')).toEqual(await metrics('pre'));
    expect(await page.$eval('textarea', (el) => getComputedStyle(el).color)).toBe(
      'rgba(0, 0, 0, 0)',
    );
    const color = (sel: string) => page.$eval(sel, (el) => getComputedStyle(el).color);
    expect(await color('pre .hljs-keyword')).toBe(rgb(syntax.keyword));
    expect(await color('pre .hljs-string')).toBe(rgb(syntax.string));
    expect(await color('pre .hljs-comment')).toBe(rgb(syntax.comment));
    await page.screenshot({ path: '/tmp/code-editor-colors.png' });
  } finally {
    view.unmount();
    await page.close();
  }
});

it('colors the diff by the file language in both modes', async () => {
  const ctx = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = (() => ({
    font: '',
    measureText: (t: string) => ({ width: t.length * 7 }),
  })) as never;
  try {
    const render0 = diffRenderFor(
      { kind: 'change', path: 'src/a.ts', status: 'modified' },
      {
        path: 'src/a.ts',
        binary: false,
        tooLarge: false,
        unifiedDiff: DIFF,
      },
    );
    if (render0.kind !== 'diff') throw new Error('expected a diff');
    for (const mode of [DiffModeEnum.Split, DiffModeEnum.Unified]) {
      const view = render(
        <DiffView
          data={render0.data}
          diffViewMode={mode}
          diffViewTheme="dark"
          diffViewHighlight
          diffViewWrap={false}
          diffViewFontSize={12}
        />,
      );
      await waitFor(() => expect(view.container.querySelector('.hljs-keyword')).toBeTruthy());
      const page = await browser.newPage({ viewport: { width: 900, height: 300 } });
      try {
        // Same wrapper and scoped palette WebDiffView renders around the diff.
        const scoped = scopedHighlightJsCss(
          '.web-diff-syntax .diff-tailwindcss-wrapper[data-theme="dark"] .diff-line-syntax-raw',
        );
        await page.setContent(
          `<html class="dark"><style>${css}</style><body class="bg-gray-950"><div class="web-diff-syntax"><style>${scoped}</style>${view.container.innerHTML}</div></body></html>`,
        );
        const color = (sel: string) => page.$eval(sel, (el) => getComputedStyle(el).color);
        expect(await color('.diff-line-syntax-raw .hljs-keyword')).toBe(rgb(syntax.keyword));
        expect(await color('.diff-line-syntax-raw .hljs-string')).toBe(rgb(syntax.string));
        expect(await color('.diff-line-syntax-raw .hljs-number')).toBe(rgb(syntax.number));
        expect(await color('.diff-line-syntax-raw')).toBe(rgb(syntax.plain));
        await page.screenshot({ path: `/tmp/diff-colors-${mode}.png` });
      } finally {
        view.unmount();
        await page.close();
      }
    }
  } finally {
    HTMLCanvasElement.prototype.getContext = ctx;
  }
});
