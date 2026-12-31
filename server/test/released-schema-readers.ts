/**
 * Finds the tests that depend on `fixtures/released-schema.sql`, and run as a
 * program (`npm run check:released-schema`) runs them. The release workflow does
 * that with the schema it just wrote, before it pushes the file to main.
 *
 * Uses are followed by name, not by file: `create-hub.ts` loads the schema in one
 * function and exports helpers half the server reaches through `index.ts`.
 */
import { spawnSync } from 'child_process';
import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import ts from 'typescript';

const SCHEMA = 'released-schema.sql';
/** Importing the module is enough: it uses the schema while it loads. */
const WHOLE = '*';
/** Calls that only build a path to the schema, and do not read it. */
const PATH_CALL =
  /^((path|posix)\.)?(join|resolve|dirname|normalize|relative|fileURLToPath|pathToFileURL|URL)$/;
const TEST = /\.test\.(ts|mjs)$/;

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(full);
    return /\.(ts|mjs)$/.test(entry.name) ? [full] : [];
  });
}

function resolveImport(from: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const target = path.resolve(path.dirname(from), specifier);
  return [target.replace(/\.js$/, '.ts'), target].find((f) => existsSync(f)) ?? null;
}

function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((e) => (ts.isBindingElement(e) ? boundNames(e.name) : []));
}

function declaredNames(statement: ts.Statement): string[] {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap((d) => boundNames(d.name));
  }
  if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
    return [statement.name?.text ?? 'default'];
  }
  return ts.isExportAssignment(statement) ? ['default'] : [];
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);
}

/**
 * How importing `file` leads to the schema, given what is known of other files:
 * the names of the exports that use it when they are used, and `WHOLE` when
 * loading the module does. A function body runs when the function is called;
 * everything else at the top level runs on import. What cannot be told apart,
 * such as a callback handed to a call, counts as running on import.
 */
function schemaExports(
  file: string,
  text: string,
  known: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const local = new Set<string>();
  const found = new Set<string>();
  const usesOf = (specifier: ts.Node | undefined): ReadonlySet<string> | undefined => {
    if (!specifier || !ts.isStringLiteralLike(specifier)) return undefined;
    const target = resolveImport(file, specifier.text);
    return target ? known.get(target) : undefined;
  };

  const own: ts.Statement[] = [];
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      const uses = usesOf(statement.moduleSpecifier);
      // A type import is gone at runtime.
      if (!uses || clause?.phaseModifier === ts.SyntaxKind.TypeKeyword) continue;
      if (uses.has(WHOLE)) found.add(WHOLE);
      if (clause?.name && uses.has('default')) local.add(clause.name.text);
      const named = clause?.namedBindings;
      if (named && ts.isNamespaceImport(named)) local.add(named.name.text);
      if (named && ts.isNamedImports(named)) {
        for (const e of named.elements) {
          if (uses.has((e.propertyName ?? e.name).text)) local.add(e.name.text);
        }
      }
    } else if (ts.isExportDeclaration(statement)) {
      const uses = usesOf(statement.moduleSpecifier);
      if (!uses || statement.isTypeOnly) continue;
      if (uses.has(WHOLE)) found.add(WHOLE);
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        for (const e of clause.elements) {
          if (uses.has((e.propertyName ?? e.name).text)) found.add(e.name.text);
        }
      } else {
        for (const name of clause ? [clause.name.text] : uses) found.add(name);
      }
    } else if (!ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement)) {
      own.push(statement);
    }
  }

  const usesSchema = (node: ts.Node): boolean => {
    if (ts.isIdentifier(node) && local.has(node.text)) return true;
    if (ts.isStringLiteralLike(node) && node.text.endsWith(SCHEMA)) return true;
    if (ts.isTemplateTail(node) && node.text.endsWith(SCHEMA)) return true;
    // `import('./x.js')` and `vi.importActual('./x.js')`.
    if (ts.isCallExpression(node) && usesOf(node.arguments[0])) return true;
    return ts.forEachChild(node, (child) => usesSchema(child) || undefined) ?? false;
  };
  const runsOnImport = (node: ts.Node): boolean => {
    if (ts.isFunctionLike(node)) {
      // Its body waits for a call; a computed name does not.
      return Boolean(node.name && ts.isComputedPropertyName(node.name) && runsOnImport(node.name));
    }
    if (ts.isPropertyDeclaration(node) && !hasModifier(node, ts.SyntaxKind.StaticKeyword)) {
      return ts.isComputedPropertyName(node.name) && runsOnImport(node.name);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      return usesOf(node.arguments[0])?.has(WHOLE) ?? false;
    }
    const call =
      ts.isTaggedTemplateExpression(node) ||
      ts.isDecorator(node) ||
      ((ts.isCallExpression(node) || ts.isNewExpression(node)) &&
        !PATH_CALL.test(node.expression.getText()));
    if (call && usesSchema(node)) return true;
    return ts.forEachChild(node, (child) => runsOnImport(child) || undefined) ?? false;
  };

  const pending = new Set(own);
  for (let changed = true; changed; ) {
    changed = false;
    for (const statement of pending) {
      if (!usesSchema(statement)) continue;
      pending.delete(statement);
      changed = true;
      for (const name of declaredNames(statement)) local.add(name);
    }
  }
  // Only now are all names known that a statement can reach the schema through.
  for (const statement of own) {
    if (pending.has(statement)) continue;
    const names = declaredNames(statement);
    for (const name of names) found.add(name);
    // Named inside the file, but imported as the default.
    if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) found.add('default');
    if (names.length === 0 || runsOnImport(statement)) found.add(WHOLE);
  }
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier) continue;
    if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
    for (const e of statement.exportClause.elements) {
      if (local.has((e.propertyName ?? e.name).text)) found.add(e.name.text);
    }
  }
  return found;
}

/** Test files below `root` that use the released schema, relative to it and sorted. */
export function findSchemaTests(root: string = SERVER): string[] {
  const texts = new Map(sourceFiles(root).map((f) => [f, readFileSync(f, 'utf8')]));
  const known = new Map<string, Set<string>>();
  let queue = [...texts].filter(([, text]) => text.includes(SCHEMA)).map(([file]) => file);
  while (queue.length > 0) {
    const next = new Set<string>();
    for (const file of queue) {
      const uses = schemaExports(file, texts.get(file)!, known);
      if (uses.size === (known.get(file)?.size ?? 0)) continue;
      known.set(file, uses);
      const name = path.basename(file).replace(/\.(ts|mjs)$/, '');
      for (const [importer, text] of texts) {
        if (importer !== file && text.includes(`/${name}.`)) next.add(importer);
      }
    }
    queue = [...next];
  }
  return [...known.keys()]
    .map((f) => path.relative(root, f).split(path.sep).join('/'))
    .filter((f) => TEST.test(f))
    .sort();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tests = findSchemaTests();
  if (tests.length === 0) {
    console.error(`No test uses ${SCHEMA}: the search in ${import.meta.filename} is broken.`);
    process.exit(1);
  }
  console.log(`Tests that use ${SCHEMA}:\n${tests.map((t) => `  ${t}`).join('\n')}`);
  const vitest = path.join(SERVER, 'node_modules/vitest/vitest.mjs');
  const { status } = spawnSync(process.execPath, [vitest, 'run', ...tests], {
    cwd: SERVER,
    stdio: 'inherit',
  });
  process.exit(status ?? 1);
}
