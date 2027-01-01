// Which calls of `getDb`, `getStmts`, `currentDbHandle`, `getActiveOrgId` and `orgBroadcast` may
// run after the function they are in has waited. Each answers for the organization that is active when it is
// called, and any request can switch that during an await.
//
// The principle: a lookup is reported whenever control may reach it from a wait (`await`,
// `for await`, `await using`, `yield`) in the same function, and when unsure it is reported.
// What may follow what comes from ESLint's code path analysis, not from the shape of the source:
// https://eslint.org/docs/v9.x/extend/code-path-analysis
// ESLint draws an exception only from the first expression of a `try` that can throw, and takes a
// `break` or `continue` past the `finally` it runs through. `guards` below adds those ways.
//
// What this does not see, by design (it reads one function at a time and no types):
// - a lookup inside a helper the function calls, such as a store that calls getDb() itself.
//   That is the more common case, so a store takes the database as an argument;
// - project lookups (`findProject`, `saveProjects`), which follow the active organization too;
// - a plain `broadcast(...)`, which is handed in and tells whoever has the Hub open;
// - callbacks that are stored and called later: object members, named functions, event
//   listeners. Repeating timers are not reported either, because each round is new work that
//   has to ask which organization is active;
// - the top level of a module, which runs once, while the module loads.

const LOOKUPS = new Map([
  ['getDb', 'db'],
  ['getStmts', 'db'],
  ['currentDbHandle', 'db'],
  ['getActiveOrgId', 'orgs'],
  // Unpinned it compares the active organization with itself, and so tells any.
  ['orgBroadcast', 'org-work'],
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
/** What takes a value apart into a pattern. */
const PATTERN_OWNERS = new Set(['VariableDeclarator', 'AssignmentExpression']);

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

/** The loop, `switch` or labeled statement that a `break` or `continue` is about. */
function jumpTarget(node) {
  for (let at = node.parent; at; at = at.parent) {
    if (node.label) {
      if (at.type === 'LabeledStatement' && at.label.name === node.label.name) return at;
    } else if (LOOPS.has(at.type)) {
      return at;
    } else if (node.type === 'BreakStatement' && at.type === 'SwitchStatement') {
      return at;
    }
  }
  return null;
}

/** The function, or the static block or field of a class, whose code path a node is on. */
function enclosingUnit(node) {
  for (let at = node; at.parent; at = at.parent) {
    const { parent } = at;
    if (isFunction(parent) || parent.type === 'StaticBlock') return parent;
    if (parent.type === 'PropertyDefinition' && parent.value === at) return parent;
  }
  return null;
}

/**
 * The node after which this one has run. A default in a destructuring pattern stands before
 * the value that is taken apart, but runs after it.
 */
function evaluatedWith(node) {
  const unit = enclosingUnit(node);
  let result = node;
  for (let at = node; at.parent && at.parent !== unit; at = at.parent) {
    const { parent } = at;
    const target = parent.type === 'VariableDeclarator' ? parent.id : parent.left;
    const isPattern = target?.type === 'ObjectPattern' || target?.type === 'ArrayPattern';
    if (isPattern && target === at && PATTERN_OWNERS.has(parent.type)) result = parent;
  }
  return result;
}

/** Follows the code paths of a file, and answers which places in it may run after a wait. */
function createWaitTracker() {
  /** Where each node that can hold a lookup ends: its code path, segments and turn. */
  const places = new Map();
  let path = null;
  let turn = 0;

  const enterSegment = (segment) => {
    path.live.add(segment);
    for (const guard of path.guards) guard.recording?.add(segment);
  };
  const leaveSegment = (segment) => path.live.delete(segment);
  const wait = () => {
    turn += 1;
    for (const segment of path.live) {
      if (!path.waits.has(segment)) path.waits.set(segment, turn);
    }
  };
  const place = (node) => {
    turn += 1;
    places.set(node, { node, path, segments: [...path.live], turn });
  };
  /**
   * A `catch` or `finally`. Whatever happens in the segments of `from`, `target` may run next.
   * `continues` tells whether what follows the target may run after that too: it does after a
   * `catch`, and after a `finally` only if a jump in it drops the exception. `ways` holds the
   * segments of the jumps that run the `finally` on their way out, `during` its own segments.
   */
  const guard = (target, continues) => {
    if (!target) return;
    const from = new Set(path.live);
    const entry = { target, continues, from, into: [], during: new Set(), ways: [] };
    path.guards.push({ ...entry, recording: from });
  };
  const guardOf = (target) => path.guards.find((g) => g.target === target);
  const stopRecording = (target) => {
    if (target) guardOf(target).recording = null;
  };
  const isDead = (segments) => segments.every((segment) => !segment.reachable);
  const arrive = (target) => {
    const g = guardOf(target);
    // A `finally` that only a jump leads to is dead code to ESLint, which then draws no ways
    // through it. Nothing in this function can be ruled out then.
    if (target.type === 'BlockStatement' && isDead([...path.live])) path.isUnclear = true;
    g.into = [...path.live];
    g.during = new Set(path.live);
    g.recording = g.during;
  };
  const jump = (node) => {
    const to = jumpTarget(node);
    for (const g of path.guards) {
      if (contains(g.target, node)) {
        if (contains(g.target, to)) continue;
        g.continues = true;
        // ESLint keeps a `finally` twice, for going on and for leaving, and can lose the jump
        // of the second.
        path.jumps.push([...path.live]);
      } else if (contains(g.target.parent, node) && !contains(g.target.parent, to)) {
        g.ways.push(...path.live);
      }
    }
  };

  /** The segments that may start after a wait, and the `catch` and `finally` that may. */
  function followWaits({ waits, guards, jumps }) {
    const late = new Set();
    const pending = [...waits.keys()];
    while (pending.length > 0) {
      const segment = pending.pop();
      const next = [...segment.nextSegments];
      for (const g of guards) {
        if (g.continues && g.from.has(segment)) next.push(...g.into);
        if (g.during.has(segment)) next.push(...g.ways.flatMap((way) => way.nextSegments));
      }
      for (const jumping of jumps) {
        if (jumping.includes(segment)) next.push(...jumping.flatMap((s) => s.nextSegments));
      }
      for (const to of next) {
        if (late.has(to)) continue;
        late.add(to);
        pending.push(to);
      }
    }
    const isAfter = (segment) => late.has(segment) || waits.has(segment);
    const targets = guards.filter((g) => [...g.from].some(isAfter)).map((g) => g.target);
    return { late, targets };
  }

  return {
    mayRunAfterWait(at) {
      const { node, path: on, segments, turn: ends } = places.get(at);
      if (on.waits.size === 0) return false;
      if (on.isUnclear || isDead(segments)) return true;
      on.followed ??= followWaits(on);
      return (
        segments.some((s) => on.followed.late.has(s) || on.waits.get(s) < ends) ||
        on.followed.targets.some((target) => contains(target, node))
      );
    },
    listener: {
      onCodePathStart() {
        path = { upper: path, live: new Set(), waits: new Map(), guards: [], jumps: [] };
      },
      onCodePathEnd() {
        path = path.upper;
      },
      onCodePathSegmentStart: enterSegment,
      onUnreachableCodePathSegmentStart: enterSegment,
      onCodePathSegmentEnd: leaveSegment,
      onUnreachableCodePathSegmentEnd: leaveSegment,

      'AwaitExpression:exit': wait,
      'YieldExpression:exit': wait,
      // Waits when its block ends. Taken from here on, which includes every way out of the block.
      'VariableDeclaration[kind="await using"]:exit': wait,
      // Waits before each round, and once more to learn that there is none.
      'ForOfStatement[await=true] > *.left': wait,
      'ForOfStatement[await=true]:exit': wait,

      'TryStatement > BlockStatement.block'({ parent }) {
        guard(parent.handler, true);
        guard(parent.finalizer, false);
      },
      'TryStatement > BlockStatement.block:exit'({ parent }) {
        stopRecording(parent.handler ?? parent.finalizer);
      },
      CatchClause: arrive,
      'CatchClause:exit'(node) {
        stopRecording(node);
        stopRecording(node.parent.finalizer);
      },
      'TryStatement > BlockStatement.finalizer': arrive,
      'TryStatement > BlockStatement.finalizer:exit': stopRecording,
      BreakStatement: jump,
      ContinueStatement: jump,

      ':matches(CallExpression, NewExpression, VariableDeclarator, AssignmentExpression):exit':
        place,
      ':matches(ClassDeclaration, ClassExpression):exit': place,
    },
  };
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
  const waits = createWaitTracker();
  const lookups = [];

  function isLate(call) {
    if (isPinned(call)) return false;
    let at = evaluatedWith(call);
    for (;;) {
      const unit = enclosingUnit(at);
      if (!unit) return false;
      if (waits.mayRunAfterWait(at)) return true;
      const { parent } = unit;
      if (!isFunction(unit)) {
        // Judged where the class stands.
        at = evaluatedWith(parent.parent);
        continue;
      }
      const isCall = parent.type === 'CallExpression' || parent.type === 'NewExpression';
      const isArgument = isCall && parent.arguments.includes(unit);
      const name = receiverName(unit);
      if (name === SYNC_PIN || REPEATING_FNS.has(name)) return false;
      const isMember = isArgument && parent.callee.type === 'MemberExpression';
      if (LATER_FNS.has(name) || (isMember && PROMISE_METHODS.has(name))) return true;
      // Called on the spot, as by `map`, `transaction` or `new Promise`: judge it where it stands.
      if (!isArgument && !(isCall && parent.callee === unit)) return false;
      at = evaluatedWith(parent);
    }
  }

  return {
    ...waits.listener,
    CallExpression(node) {
      const name = importedLookup(sourceCode, node);
      if (name && !isComparedOnly(node)) lookups.push({ node, name });
    },
    'Program:exit': () => onDone(lookups.filter(({ node }) => isLate(node))),
  };
}
