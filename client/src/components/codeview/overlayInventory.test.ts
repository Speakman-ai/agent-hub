// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

// Portals that move part of a page into a layout slot rather than paint a popup.
const LAYOUT_SLOT_PORTALS = new Set([
  // The web Code view's Changes rail, rendered into the app's left sidebar.
  'components/codeview/WebDiffView.tsx',
]);

it('every portal overlay registers its painted root with workbenchOverlay', () => {
  const portals: string[] = [];
  const missing: string[] = [];
  for (const file of files(root).filter((p) => /\.tsx?$/.test(p) && !p.includes('.test.'))) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        /(?:^|\.)createPortal$/.test(node.expression.getText(source))
      ) {
        portals.push(relative(root, file));
        const content = node.arguments[0];
        const opening =
          content &&
          (ts.isJsxElement(content)
            ? content.openingElement
            : ts.isJsxSelfClosingElement(content)
              ? content
              : null);
        if (
          !LAYOUT_SLOT_PORTALS.has(relative(root, file)) &&
          !opening?.attributes.properties.some(
            (attr) =>
              ts.isJsxSpreadAttribute(attr) &&
              attr.expression.getText(source) === 'workbenchOverlay',
          )
        ) {
          missing.push(
            `${relative(root, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(portals.length).toBeGreaterThanOrEqual(5);
  expect(
    missing,
    'Portal roots must spread workbenchOverlay so native views cannot cover them',
  ).toEqual([]);
});

it.each([
  'AgentSwitcher.tsx',
  'TopBar.tsx',
  'OnDemandReviewBranchMenu.tsx',
  'CodeRefPicker.tsx',
  'MessageInput.tsx',
  'SessionActionsMenu.tsx',
  'SessionFolderControls.tsx',
  'HubChatRefs.tsx',
  'ShortcutsHelpModal.tsx',
  'NetworkAccessNotice.tsx',
  'codeview/TitleBarMenu.tsx',
  'codeview/CodeViewFrame.tsx',
  'finalize/FinalizeButton.tsx',
  'finalize/FinalizeStepLogModal.tsx',
])('registers the inline overlay in %s', (file) => {
  expect(readFileSync(join(root, 'components', file), 'utf8')).toContain('{...workbenchOverlay}');
});

it('registers each toast, not the empty space between toasts', () => {
  const app = readFileSync(join(root, 'App.tsx'), 'utf8');
  expect(app.slice(app.indexOf('function Toast('))).toContain('{...workbenchOverlay}');
});
