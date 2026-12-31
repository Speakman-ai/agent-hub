// Which calls of `getDb`, `getStmts`, `currentDbHandle` and `getActiveOrgId` run after the
// function they are in has waited. Each answers for the organization that is active when it is
// called, and any request can switch that during an await.
//
// What this does not see, by design (it reads one function at a time and no types):
// - a lookup inside a helper the function calls, such as a store that calls getDb() itself.
//   That is the more common case, so a store takes the database as an argument;
// - project lookups (`findProject`, `saveProjects`), which follow the active organization too;
// - callbacks that are stored and called later: object members, named functions, event
//   listeners. Repeating timers are not reported either, because each round is new work that
//   has to ask which organization is active;
// - whether an earlier await of a branch really ran, beyond branches that return or throw.

const LOOKUPS = new Map([
  ['getDb', 'db'],
  ['getStmts', 'db'],
  ['currentDbHandle', 'db'],
  ['getActiveOrgId', 'orgs'],
]);
/** Hold the organization over every await of their callback. */
const PINS = new Set(['stayInOrg', 'runInOrg']);
/** Holds it for the synchronous part of its callback only. */
const SYNC_PIN = 'withDbHandle';
const LATER_FNS = new Set(['setTimeout', 'setImmediate', 'queueMicrotask', 'nextTick']);
/** Each round is new work, which has to ask which organization is active. */
const REPEATING_FNS = new Set(['setInterval', 'hubJobInterval']);
const PROMISE_METHODS = new Set(['then', 'catch', 'finally']);
const LOOPS = new Set([
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'WhileStatement',
  'DoWhileStatement',
]);

const isFunction = (node) =>
  node.type === 'FunctionDeclaration' ||
  node.type === 'FunctionExpression' ||
  node.type === 'ArrowFunctionExpression';

const contains = (outer, inner) =>
  outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1];

function calleeName({ callee }) {
  if (callee.type === 'Identifier') return callee.name;
  return callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : null;
}

function enclosingFunction(node) {
  let at = node.parent;
  while (at && !isFunction(at)) at = at.parent;
  return at;
}

/** Nothing after this statement runs, unless a `catch` or `finally` does. */
function leaves(statement) {
  if (!statement) return false;
  switch (statement.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
      return true;
    case 'BlockStatement':
      return leaves(statement.body.at(-1));
    case 'IfStatement':
      return leaves(statement.consequent) && leaves(statement.alternate);
    default:
      return false;
  }
}

/** Whether `at` can run after the await `waited` of the same function. */
function runsAfter(waited, at) {
  const path = [];
  let common = waited;
  while (!contains(common, at)) {
    path.push(common);
    common = common.parent;
  }
  // A lookup in what is awaited comes first.
  if (common === waited) return waited.type === 'ForOfStatement' && contains(waited.body, at);
  const branch = path.at(-1);

  // In a loop, the next round comes after it, wherever in the body it is.
  for (let loop = common; loop && !isFunction(loop); loop = loop.parent) {
    if (!LOOPS.has(loop.type)) continue;
    const once = [
      loop.init,
      loop.type.startsWith('ForI') || loop.type === 'ForOfStatement' ? loop.right : null,
    ];
    if (once.some((n) => n && (contains(n, at) || contains(n, waited)))) continue;
    if (!path.some((n) => inLeavingBranch(n))) return true;
  }
  if (waited.range[1] > at.range[0]) return false;
  if (common.type === 'TryStatement') {
    // `finally` runs before a return or throw of the other two leaves the function.
    const { finalizer } = common;
    if (branch === common.block || (finalizer && contains(finalizer, at))) return true;
  }
  if (common.type === 'IfStatement' || common.type === 'ConditionalExpression') {
    return branch === common.test;
  }
  if (common.type === 'SwitchStatement' && branch.type === 'SwitchCase') {
    const last = branch.consequent.at(-1);
    const end = last?.type === 'BlockStatement' ? last.body.at(-1) : last;
    if (end?.type === 'BreakStatement' || leaves(end)) return false;
  }
  return !path.some((n) => inLeavingBranch(n));
}

/** This is a branch that ends the function, so what follows it did not take it. */
function inLeavingBranch(node) {
  const { parent } = node;
  if (parent.type === 'IfStatement' && node !== parent.test) return leaves(node);
  return parent.type === 'CatchClause' && node === parent.body && leaves(node);
}

/** The name of an import, by what the module exports it as. */
function importedLookup(sourceCode, node) {
  if (node.callee.type !== 'Identifier') return null;
  const { name } = node.callee;
  for (let scope = sourceCode.getScope(node); scope; scope = scope.upper) {
    const def = scope.set.get(name)?.defs[0];
    if (!def) continue;
    let source;
    let exported;
    if (def.type === 'ImportBinding' && def.node.type === 'ImportSpecifier') {
      source = def.parent.source.value;
      exported = def.node.imported.name;
    } else if (def.type === 'Variable' && def.node.id?.type === 'ObjectPattern') {
      const init = def.node.init?.type === 'AwaitExpression' ? def.node.init.argument : null;
      source = init?.type === 'ImportExpression' ? init.source.value : null;
      exported = def.node.id.properties.find((p) => p.value?.name === name)?.key.name;
    }
    const module = LOOKUPS.get(exported);
    return module && new RegExp(`(?:^|/)${module}\\.js$`).test(source ?? '') ? exported : null;
  }
  return null;
}

/** `getDb() !== org.db`: asks whether another organization became active, and uses nothing of it. */
function isComparedOnly(call) {
  const { parent } = call;
  const isPart = parent.type === 'MemberExpression' && parent.object === call;
  const value = isPart ? parent : call;
  return value.parent.type === 'BinaryExpression' && /^[!=]==$/.test(value.parent.operator);
}

/** The name of the function this one is an argument of. */
function receiverName(fn) {
  const { parent } = fn;
  return parent.type === 'CallExpression' && parent.arguments.includes(fn)
    ? calleeName(parent)
    : null;
}

/**
 * Inside `stayInOrg` or `runInOrg`, however deep: Node keeps the organization in the timers,
 * promise callbacks and async functions started there. `outsideOrg` leaves it again.
 */
function isPinned(call) {
  for (let fn = enclosingFunction(call); fn; fn = enclosingFunction(fn)) {
    const name = receiverName(fn);
    if (PINS.has(name)) return true;
    if (name === 'outsideOrg') return false;
  }
  return false;
}

/** The lookups in this file that can answer for another organization than the work began in. */
export function createOrgLookupListener(sourceCode, onDone) {
  const awaits = new Map();
  const lookups = [];
  const addAwait = (node) => {
    const fn = enclosingFunction(node);
    if (fn) awaits.set(fn, [...(awaits.get(fn) ?? []), node]);
  };

  function isLate(call) {
    if (isPinned(call)) return false;
    let at = call;
    for (let fn = enclosingFunction(at); fn; fn = enclosingFunction(fn)) {
      const { parent } = fn;
      const isArgument = parent.type === 'CallExpression' && parent.arguments.includes(fn);
      const name = receiverName(fn);
      // A default value is worked out before the body runs.
      const inBody = contains(fn.body, at);
      if (inBody && (awaits.get(fn) ?? []).some((waited) => runsAfter(waited, at))) return true;
      if (name === SYNC_PIN || REPEATING_FNS.has(name)) return false;
      const isMember = isArgument && parent.callee.type === 'MemberExpression';
      if (LATER_FNS.has(name) || (isMember && PROMISE_METHODS.has(name))) return true;
      // Called on the spot, as by `map` or `transaction`: judge it where it stands.
      const isCalled = parent.type === 'CallExpression' && parent.callee === fn;
      if (!isArgument && !isCalled) return false;
      at = fn;
    }
    return false;
  }

  return {
    AwaitExpression: addAwait,
    'ForOfStatement[await=true]': addAwait,
    CallExpression(node) {
      const name = importedLookup(sourceCode, node);
      if (name && !isComparedOnly(node)) lookups.push({ node, name });
    },
    'Program:exit': () => onDone(lookups.filter(({ node }) => isLate(node))),
  };
}
