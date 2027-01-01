import path from 'node:path';
import ts from 'typescript';

/**
 * Absolute paths `source` builds from its own location:
 * `path.join(__dirname, '..', 'x')`, `new URL('../x', import.meta.url)`, and the
 * same through constants of that file. `file` is where the source runs, which for
 * a bundle or a Docker image is not where it sits in the repo. The result has the
 * same length and order for every `file`, so two calls can be compared by index.
 */
export function ownLocationPaths(source: string, file: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const constants = new Map<string, string>();
  const found: string[] = [];

  const evaluate = (node: ts.Expression): string | null => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) return constants.get(node.text) ?? null;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
      return evaluate(node.expression);
    }
    if (ts.isPropertyAccessExpression(node)) {
      const text = node.getText(sf);
      if (text === 'import.meta.url' || text === 'import.meta.filename') return file;
      if (text === 'import.meta.dirname') return path.dirname(file);
      return /\.(href|pathname)$/.test(text) ? evaluate(node.expression) : null;
    }
    if (ts.isNewExpression(node) && node.expression.getText(sf) === 'URL') {
      const [target, base] = (node.arguments ?? []).map(evaluate);
      return target && base && path.isAbsolute(base)
        ? path.resolve(path.dirname(base), target)
        : null;
    }
    if (!ts.isCallExpression(node)) return null;
    const name = node.expression.getText(sf).split('.').pop();
    const args = node.arguments.map(evaluate);
    if (name === 'fileURLToPath') return args[0] ?? null;
    if (name === 'dirname') return args[0] ? path.dirname(args[0]) : null;
    if (name !== 'join' && name !== 'resolve') return null;
    if (!args[0] || !path.isAbsolute(args[0])) return null;
    // Stop at the first part only known at runtime: its folder is what must ship.
    const unknown = args.indexOf(null);
    const known = (unknown === -1 ? args : args.slice(0, unknown)) as string[];
    return path.resolve(...known);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const value = evaluate(node.initializer);
      if (value) constants.set(node.name.text, value);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const value = evaluate(node);
      if (value && path.isAbsolute(value)) found.push(value);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}
