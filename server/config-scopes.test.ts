import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { CONFIG_KEY_SCOPES, FILE_CONFIG_KEY_SCOPES } from './config-scopes.js';
import { PatchConfigRequestSchema } from './routes/config.openapi.js';

function source(name: string) {
  return ts.createSourceFile(
    name,
    readFileSync(new URL(name, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
}

describe('settings ownership', () => {
  it('assigns every AppConfig key, including optional keys, exactly once', () => {
    const file = source('./types.ts');
    const app = file.statements.find(
      (n): n is ts.InterfaceDeclaration =>
        ts.isInterfaceDeclaration(n) && n.name.text === 'AppConfig',
    )!;
    expect(Object.keys(CONFIG_KEY_SCOPES).sort()).toEqual(
      app.members.map((m) => m.name!.getText(file)).sort(),
    );
  });

  it('covers config.json inputs and the PATCH schema without a default catch-all', () => {
    const file = source('./config.ts');
    const keys = new Set(Object.keys(PatchConfigRequestSchema.shape));
    const walk = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node) && node.expression.getText(file) === 'fileConfig')
        keys.add(node.name.text);
      if (
        ts.isCallExpression(node) &&
        ['resolve', 'resolveInt', 'pickBin'].includes(node.expression.getText(file))
      ) {
        const arg = node.arguments[node.expression.getText(file) === 'pickBin' ? 2 : 1];
        if (arg && ts.isStringLiteral(arg)) keys.add(arg.text);
      }
      ts.forEachChild(node, walk);
    };
    walk(file);
    expect([...keys].filter((key) => !Object.hasOwn(FILE_CONFIG_KEY_SCOPES, key))).toEqual([]);
  });
});
