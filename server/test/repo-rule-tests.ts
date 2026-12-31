/**
 * Recognises a test that holds a rule over the files of this checkout: one that
 * lists a folder of it (`readdir`, a glob, `git ls-files`, `git grep`), itself or
 * through a module it imports from `test/` or `scripts/`. Such a test can fail on
 * a file another branch adds, although git merges the two cleanly.
 */
import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import ts from 'typescript';

const TEST = /\.test\.(tsx?|mjs|jsx?)$/;
const PATH_CALL =
  /^(join|resolve|dirname|normalize|relative|fileURLToPath|URL|realpathSync|String)$/;
const LIST_CALL = /^(readdir|readdirSync|opendir|opendirSync|glob|globSync)$/;
const RUN_CALL = /^(exec|execFile|spawn)/;
const ITERATE = /^(map|flatMap|filter|forEach|some|every)$/;

function parse(file: string, text: string): ts.SourceFile {
  const kind = /x$/.test(file) ? ts.ScriptKind.TSX : undefined;
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
}

function calleeName(call: ts.CallExpression | ts.NewExpression): string {
  return call.expression.getText().split('.').pop()!;
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function resolveImport(from: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const target = path.resolve(path.dirname(from), specifier);
  const candidates = [target.replace(/\.js$/, '.ts'), target, `${target}.ts`];
  return candidates.find((f) => /\.\w+$/.test(f) && existsSync(f)) ?? null;
}

function importsOf(source: ts.SourceFile): Array<{ module: string; names: Map<string, string> }> {
  return source.statements.filter(ts.isImportDeclaration).flatMap((statement) => {
    const module = resolveImport(
      source.fileName,
      (statement.moduleSpecifier as ts.StringLiteral).text,
    );
    if (!module) return [];
    const named = statement.importClause?.namedBindings;
    const elements = named && ts.isNamedImports(named) ? named.elements : [];
    return [
      {
        module,
        names: new Map(elements.map((e) => [e.name.text, (e.propertyName ?? e.name).text])),
      },
    ];
  });
}

/**
 * Names in the file that hold a path in the checkout: built from where the file
 * itself is or from the working directory. By name only, whatever the scope.
 */
function checkoutPaths(source: ts.SourceFile, followImports: boolean) {
  const names = new Set<string>();
  const isPath = (node: ts.Node | undefined): boolean => {
    if (!node) return false;
    if (ts.isIdentifier(node)) {
      return names.has(node.text) || node.text === '__dirname' || node.text === '__filename';
    }
    if (ts.isPropertyAccessExpression(node)) {
      return (
        /^import\.meta\.(url|dirname|filename)$/.test(node.getText()) ||
        (/^(pathname|href)$/.test(node.name.text) && isPath(node.expression))
      );
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      if (node.expression.getText() === 'process.cwd') return true;
      return PATH_CALL.test(calleeName(node)) && (node.arguments ?? []).some(isPath);
    }
    if (ts.isTemplateExpression(node)) return node.templateSpans.some((s) => isPath(s.expression));
    if (ts.isBinaryExpression(node)) return isPath(node.left) || isPath(node.right);
    if (ts.isArrayLiteralExpression(node)) return node.elements.some(isPath);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSpreadElement(node)
    ) {
      return isPath(node.expression);
    }
    return false;
  };

  if (followImports) {
    for (const { module, names: imported } of importsOf(source)) {
      if (imported.size === 0) continue;
      const theirs = checkoutPaths(parse(module, readFileSync(module, 'utf8')), false).names;
      for (const [local, name] of imported) if (theirs.has(name)) names.add(local);
    }
  }

  const functions = new Map<string, ts.SignatureDeclaration>();
  walk(source, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const { initializer } = node;
      if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
        functions.set(node.name.text, initializer);
      }
    }
  });
  const add = (name: ts.Node | undefined): void => {
    if (name && ts.isIdentifier(name)) names.add(name.text);
  };
  for (let size = -1; size !== names.size; ) {
    size = names.size;
    walk(source, (node) => {
      if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && isPath(node.initializer)) {
        add(node.name);
      }
      if (ts.isForOfStatement(node) && isPath(node.expression)) {
        const { initializer } = node;
        if (ts.isVariableDeclarationList(initializer)) add(initializer.declarations[0]?.name);
      }
      if (!ts.isCallExpression(node)) return;
      const called = functions.get(node.expression.getText());
      node.arguments.forEach((argument, i) => {
        if (isPath(argument)) add(called?.parameters[i]?.name);
      });
      const [callback] = node.arguments;
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ITERATE.test(node.expression.name.text) &&
        isPath(node.expression.expression) &&
        callback &&
        ts.isArrowFunction(callback)
      ) {
        add(callback.parameters[0]?.name);
      }
    });
  }
  return { names, isPath, functions };
}

/** Lines of `text` that list files of the checkout. */
export function checkoutListings(file: string, text: string): number[] {
  if (!/readdir|opendir|glob\(|globSync|ls-files|['"`]grep['"`]/.test(text)) return [];
  const source = parse(file, text);
  const { isPath, functions } = checkoutPaths(source, true);
  const cwdOf = (node: ts.Node): ts.Expression | undefined => {
    let cwd: ts.Expression | undefined;
    walk(node, (n) => {
      if (ts.isPropertyAssignment(n) && n.name.getText() === 'cwd') cwd = n.initializer;
    });
    return cwd;
  };
  const lines = new Set<number>();
  walk(source, (node) => {
    if (!ts.isCallExpression(node)) return;
    const name = calleeName(node);
    const lists = (): boolean => {
      if (node.expression.getText() === 'import.meta.glob') return true;
      if (LIST_CALL.test(name)) return isPath(node.arguments[0]) || isPath(cwdOf(node));
      const git = node.arguments.some(
        (a) =>
          ts.isArrayLiteralExpression(a) &&
          a.elements.some((e) => ts.isStringLiteralLike(e) && /^(ls-files|grep)$/.test(e.text)),
      );
      if (!git) return false;
      const helper = functions.get(node.expression.getText());
      if (!helper && !RUN_CALL.test(name)) return false;
      const cwd = cwdOf(node) ?? (helper && cwdOf(helper));
      return cwd ? isPath(cwd) : !helper;
    };
    if (lists()) lines.add(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
  });
  return [...lines];
}

/** Whether the test in `file` lists the checkout at `root`, itself or through a helper. */
export function holdsRepoRule(
  root: string,
  file: string,
  text = readFileSync(file, 'utf8'),
): boolean {
  if (checkoutListings(file, text).length > 0) return true;
  return ts
    .preProcessFile(text)
    .importedFiles.map((i) => resolveImport(file, i.fileName))
    .filter((f) => f !== null)
    .filter((f) => /^(scripts|[^/]+\/test)\//.test(path.relative(root, f)) && !TEST.test(f))
    .some(helperLists);
}

const helpers = new Map<string, boolean>();
function helperLists(file: string): boolean {
  const known = helpers.get(file);
  if (known !== undefined) return known;
  const lists = checkoutListings(file, readFileSync(file, 'utf8')).length > 0;
  helpers.set(file, lists);
  return lists;
}

/** Every test in the checkout at `root` that holds such a rule, relative and sorted. */
export function repoRuleTests(root: string): string[] {
  return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter((f) => TEST.test(f) && existsSync(path.join(root, f)))
    .filter((f) => holdsRepoRule(root, path.join(root, f)))
    .sort();
}
