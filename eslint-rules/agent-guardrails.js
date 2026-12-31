// Guardrails aimed at coding agents. Each message says what to do instead,
// because the reader is usually an agent that will otherwise copy whatever
// pattern got the lint run green.
//
// Kept out of eslint.config.js so other rule blocks can be added there without
// merge conflicts. Rule ids live in a local plugin so a later
// `no-restricted-syntax` block elsewhere cannot silently replace them.

import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createOrgLookupListener } from './org-lookup.js';

export const ZERO_DELAY_TIMER_MESSAGE =
  'Zero-delay setTimeout in a component defers work past the current render to hide a state or ordering bug, and the race returns under load. ' +
  'Find why the code is not ready yet and fix that: derive the value during render, move the work into the effect or event handler that owns the state, ' +
  'use a callback ref for DOM access, or use requestAnimationFrame when you really need the next paint. Do not raise the delay to dodge this rule.';

export const CLIENT_TO_SERVER_MESSAGE =
  'client/ and mobile/ must not import from server/: server code is Node-only and pulls server internals into the browser and React Native bundles. ' +
  'Move the type or pure helper you need into shared/ and import it via @shared/..., or get the data from the REST/WebSocket API.';

export const SHARED_TO_PACKAGE_MESSAGE =
  'shared/ is imported by server, client and mobile, so it must not import from any of them. ' +
  'Move the code you need into shared/, or pass it in as a parameter from the caller.';

export const RESTRICTED_DISABLE_MESSAGE =
  "Turning off '{{rule}}' in a comment is not allowed: the agent guardrails exist so a workaround cannot be suppressed to get a green lint run. " +
  'Remove the comment and fix the code the rule reports. If you think the rule is wrong for this case, stop and report it instead of disabling it.';

export const BLANKET_DISABLE_MESSAGE =
  'A blanket eslint-disable with no rule list also turns off the agent guardrails. ' +
  'List the specific rules you mean to disable, and fix guardrail errors in the code instead of suppressing them.';

export const REAL_CLI_IN_TEST_MESSAGE =
  'Tests must not call a spawn function on the {{bin}} CLI, mocked or not: without a mock it runs the real CLI (~250 MB, can outlive the test, has swap-thrashed the host), and with one it only calls the stub. ' +
  "Let the code under test spawn, and either mock the wrapper module (vi.mock('./heartbeat.js', ...)) or vi.mock('child_process') and assert on the args with expect(spawn).toHaveBeenCalledWith('{{bin}}', ...). " +
  'For stream behaviour, feed a MockProc with stdout/stderr/close.';

export const HARDCODED_CLI_PATH_MESSAGE =
  'Hardcoded {{bin}} CLI binary ({{value}}). Binary paths come from config so each install can point at its own: ' +
  'use the resolved config value (config.claudeBin, cursorBin, geminiBin, codexBin, grokBin, museBin). New defaults belong in pickBin() in server/config.ts.';

export const RAW_DOCKER_EXEC_MESSAGE =
  "The error of a failed execFile('docker', ...) holds the whole command line, variables included, and callers show that text in step output, chat and logs. " +
  'Use execDocker() from server/docker-cli.ts (or runDockerCommand() from server/preview/docker-run.ts): their failures hold the exit code and what Docker printed. ' +
  'Give a container secret variables by name (-e NAME) with the values in the env of the call.';

export const ORG_LOOKUP_MESSAGE =
  '{{name}}() answers for the organization that is active now, and another request can have switched it since this work began, so this can read or write the database of another organization. ' +
  'Decide the organization before the first await and keep it: call this first and pass the handle on, or run the work in stayInOrg() (runInOrg() for queued work) from server/org-work.ts and server/org-context.ts. ' +
  'withDbHandle() holds it only up to the next await. This file has {{found}} such calls and {{allowed}} allowed in scripts/org-lookup-baseline.json, which is for code that was there before the rule. Do not raise it.';

const PLUGIN_NAME = 'agent-guardrails';
const ZERO_DELAY_RULE = `${PLUGIN_NAME}/no-zero-delay-timer`;
const RESTRICTED_DISABLE_RULE = `${PLUGIN_NAME}/no-guardrail-disable`;
const REAL_CLI_RULE = `${PLUGIN_NAME}/no-real-cli-in-tests`;
const CLI_PATH_RULE = `${PLUGIN_NAME}/no-hardcoded-cli-path`;
const RAW_DOCKER_RULE = `${PLUGIN_NAME}/no-raw-docker-exec`;
const ORG_LOOKUP_RULE = `${PLUGIN_NAME}/no-org-lookup-after-await`;
export const GUARDED_RULES = [
  ZERO_DELAY_RULE,
  'no-restricted-imports',
  RESTRICTED_DISABLE_RULE,
  REAL_CLI_RULE,
  CLI_PATH_RULE,
  RAW_DOCKER_RULE,
  ORG_LOOKUP_RULE,
];

function isTimerCallee(callee) {
  if (callee.type === 'Identifier') return callee.name === 'setTimeout';
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier' &&
    callee.property.name === 'setTimeout' &&
    callee.object.type === 'Identifier' &&
    ['window', 'globalThis', 'global', 'self'].includes(callee.object.name)
  );
}

function isZeroLiteral(node) {
  return node.type === 'Literal' && node.value === 0;
}

const noZeroDelayTimer = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow setTimeout with a literal 0 or missing delay in component files',
    },
    schema: [],
    messages: { zeroDelay: ZERO_DELAY_TIMER_MESSAGE },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!isTimerCallee(node.callee)) return;
        const delay = node.arguments[1];
        if (node.arguments.length < 2 || isZeroLiteral(delay)) {
          context.report({ node, messageId: 'zeroDelay' });
        }
      },
    };
  },
};

// Same list as the runtime guard in server/test/setup.ts.
const CLI_NAMES = 'claude|claude-code|cursor-agent|gemini|codex|grok|muse';
const CLI_COMMAND_RE = new RegExp(`^(?:\\S*/)?(${CLI_NAMES})(?:\\.exe)?(?:\\s|$)`, 'i');
const CLI_ABS_PATH_RE = new RegExp(`^(?:~|/)\\S*/(${CLI_NAMES})(?:\\.exe)?$`, 'i');
const SPAWN_FNS = new Set([
  'spawn',
  'spawnSync',
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'fork',
  'execa',
  'execaSync',
]);
const SPAWN_MODULES = new Set(['child_process', 'node:child_process', 'execa']);

/** The string a literal or expression-free template holds, else null. */
function staticString(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

/** `require('m')` or `import('m')`, optionally awaited: returns 'm'. */
function loadedModule(init) {
  let node = init;
  if (node?.type === 'AwaitExpression') node = node.argument;
  if (node?.type === 'ImportExpression') return { module: staticString(node.source), node };
  if (
    node?.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'require'
  ) {
    return { module: staticString(node.arguments[0]), node };
  }
  return null;
}

/**
 * Where a name in scope comes from: the module it was loaded from, and
 * whether the binding is the module object itself (`import * as cp`,
 * `const cp = require(...)`) or one export of it. Null for anything else,
 * such as a local helper that happens to be called `spawn`.
 */
function moduleBinding(sourceCode, node, name) {
  let scope = sourceCode.getScope(node);
  let variable = null;
  while (scope && !variable) {
    variable = scope.set.get(name) ?? null;
    scope = scope.upper;
  }
  const def = variable?.defs[0];
  if (!def) return null;
  if (def.type === 'ImportBinding') {
    const decl = def.parent;
    const exported =
      def.node.type === 'ImportSpecifier'
        ? (def.node.imported.name ?? def.node.imported.value)
        : def.node.type === 'ImportDefaultSpecifier' && decl.source.value === 'execa'
          ? 'execa'
          : null;
    return { module: decl.source.value, exported };
  }
  if (def.type === 'Variable' && def.node.type === 'VariableDeclarator') {
    const loaded = loadedModule(def.node.init);
    if (!loaded?.module) return null;
    if (def.node.id.type === 'Identifier') {
      return { module: loaded.module, exported: null };
    }
    if (def.node.id.type === 'ObjectPattern') {
      const prop = def.node.id.properties.find(
        (p) => p.type === 'Property' && p.value.type === 'Identifier' && p.value.name === name,
      );
      const key = prop && !prop.computed ? (prop.key.name ?? prop.key.value) : null;
      if (!key) return null;
      return { module: loaded.module, exported: key };
    }
  }
  return null;
}

/**
 * The spawn-module binding a call goes through: `spawn(...)` imported from
 * child_process, or `cp.spawn(...)` on the module object. Null when the
 * callee does not come from child_process or execa.
 */
function spawnCallBinding(sourceCode, node) {
  const callee = node.callee;
  if (callee.type === 'Identifier') {
    const b = moduleBinding(sourceCode, node, callee.name);
    return b && SPAWN_MODULES.has(b.module) && SPAWN_FNS.has(b.exported ?? '') ? b : null;
  }
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier' &&
    callee.object.type === 'Identifier' &&
    SPAWN_FNS.has(callee.property.name)
  ) {
    const b = moduleBinding(sourceCode, node, callee.object.name);
    return b && SPAWN_MODULES.has(b.module) && b.exported === null ? b : null;
  }
  return null;
}

/** The CLI a spawn-module call runs when its command is a literal, else null. */
function spawnedCli(sourceCode, node) {
  const binding = spawnCallBinding(sourceCode, node);
  if (!binding) return null;
  const command = staticString(node.arguments[0]);
  if (command === null) return null;
  const bin = CLI_COMMAND_RE.exec(command.trim())?.[1];
  return bin ? { bin } : null;
}

// Deliberately no reasoning about vi.mock / vi.doMock. Whether a mock really
// replaced the export a call reaches (spy mocks, importOriginal passthroughs,
// mockRestore, conditional or uncalled doMock) cannot be settled from source,
// and every attempt left a way to exempt a real spawn. A test has no reason to
// call a spawn function on a CLI name itself: with a mock that call only hits
// the stub, without one it runs the CLI. The code under test spawns; the test
// asserts on the mock (expect(spawn).toHaveBeenCalledWith('claude', ...)),
// which is not a spawn call and passes.
const noRealCliInTests = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow tests that call a spawn function on an agent CLI name' },
    schema: [],
    messages: { realCli: REAL_CLI_IN_TEST_MESSAGE },
  },
  create(context) {
    return {
      CallExpression(node) {
        const bin = spawnedCli(context.sourceCode, node)?.bin;
        if (bin) context.report({ node, messageId: 'realCli', data: { bin } });
      },
    };
  },
};

const noHardcodedCliPath = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow hardcoded agent CLI binary paths outside server/config.ts' },
    schema: [],
    messages: { hardcoded: HARDCODED_CLI_PATH_MESSAGE },
  },
  create(context) {
    const check = (node, value) => {
      const bin = CLI_ABS_PATH_RE.exec(value)?.[1];
      if (bin) context.report({ node, messageId: 'hardcoded', data: { bin, value } });
    };
    return {
      Literal(node) {
        if (typeof node.value === 'string') check(node, node.value);
      },
      TemplateLiteral(node) {
        const value = staticString(node);
        if (value !== null) check(node, value);
      },
      CallExpression(node) {
        const bin = spawnedCli(context.sourceCode, node)?.bin;
        if (bin) {
          context.report({
            node,
            messageId: 'hardcoded',
            data: { bin, value: staticString(node.arguments[0]) },
          });
        }
      },
    };
  },
};

// By name, so a promisified `execFileAsync` counts too. `spawn` is fine: its errors
// do not hold the command in their message.
const EXEC_FN_RE = /^exec(?:File)?(?:Sync|Async|P|Promise)?$/;

const noRawDockerExec = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow exec functions on docker, whose errors hold the command line' },
    schema: [],
    messages: { rawDocker: RAW_DOCKER_EXEC_MESSAGE },
  },
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node;
        // `x.exec()` is nearly always a regular expression; `cp.execFile()` is not.
        const isMember = callee.type === 'MemberExpression';
        const name = isMember ? callee.property.name : callee.name;
        if (!EXEC_FN_RE.test(name ?? '') || (isMember && name === 'exec')) return;
        const first = node.arguments[0];
        const command =
          first?.type === 'TemplateLiteral' ? first.quasis[0].value.cooked : staticString(first);
        if (/^docker(?:\s|$)/.test(command ?? '')) {
          context.report({ node, messageId: 'rawDocker' });
        }
      },
    };
  },
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Per file, how many such lookups it may have. A file that is not listed may have none. */
export const orgLookupBaseline = () =>
  JSON.parse(readFileSync(path.join(root, 'scripts', 'org-lookup-baseline.json'), 'utf8')).files;

const noOrgLookupAfterAwait = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow looking up the active organization or its database after an await. See org-lookup.js for what it cannot see',
    },
    schema: [
      {
        type: 'object',
        properties: { ignoreBaseline: { type: 'boolean' } },
        additionalProperties: false,
      },
    ],
    messages: { late: ORG_LOOKUP_MESSAGE },
  },
  create(context) {
    const file = path.relative(root, context.filename).split(path.sep).join('/');
    return createOrgLookupListener(context.sourceCode, (late) => {
      if (late.length === 0) return;
      const allowed = context.options[0]?.ignoreBaseline
        ? 0
        : (orgLookupBaseline()[file]?.allowed ?? 0);
      if (late.length <= allowed) return;
      for (const { node, name } of late) {
        const data = { name, allowed, found: late.length };
        context.report({ node, messageId: 'late', data });
      }
    });
  },
};

// `eslint-disable[-line|-next-line] a, b -- why` or `eslint a: off`.
const DIRECTIVE_RE = /^\s*(eslint-disable(?:-next-line|-line)?|eslint)(?:\s+([\s\S]*))?$/;

function directiveRuleIds(label, body) {
  const withoutReason = (body ?? '').split(/(?:^|\s)--(?:\s|$)/)[0];
  if (label === 'eslint') {
    return [...withoutReason.matchAll(/([@\w/-]+)\s*:/g)].map((m) => m[1]);
  }
  return withoutReason
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const noGuardrailDisable = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow eslint-disable and inline config comments that turn off agent guardrails',
    },
    schema: [],
    messages: { restricted: RESTRICTED_DISABLE_MESSAGE, blanket: BLANKET_DISABLE_MESSAGE },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          const match = DIRECTIVE_RE.exec(comment.value);
          if (!match) continue;
          const [, label, body] = match;
          if (comment.type === 'Line' && !label.endsWith('line')) continue;
          const ruleIds = directiveRuleIds(label, body);
          if (label !== 'eslint' && ruleIds.length === 0) {
            context.report({ loc: comment.loc, messageId: 'blanket' });
            continue;
          }
          for (const rule of ruleIds) {
            if (GUARDED_RULES.includes(rule)) {
              context.report({ loc: comment.loc, messageId: 'restricted', data: { rule } });
            }
          }
        }
      },
    };
  },
};

export const agentGuardrailsPlugin = {
  meta: { name: PLUGIN_NAME },
  rules: {
    'no-zero-delay-timer': noZeroDelayTimer,
    'no-guardrail-disable': noGuardrailDisable,
    'no-real-cli-in-tests': noRealCliInTests,
    'no-hardcoded-cli-path': noHardcodedCliPath,
    'no-raw-docker-exec': noRawDockerExec,
    'no-org-lookup-after-await': noOrgLookupAfterAwait,
  },
};

const SERVER_TEST_FILES = ['server/**/*.test.ts', 'server/test/**/*.ts'];

/** Every file some guardrail rule applies to. The strict pass lints these. */
export const GUARDRAIL_FILES = [
  'client/src/**/*.{ts,tsx}',
  'mobile/src/**/*.{ts,tsx}',
  'shared/**/*.ts',
  'server/**/*.ts',
];

const UP_TO = (dirs) => `^(?:\\.\\./)+(?:${dirs})(?:/|$)`;

/** Flat-config blocks. Spread into eslint.config.js before the prettier config. */
export const agentGuardrails = [
  {
    files: ['client/src/**/*.tsx', 'mobile/src/**/*.tsx'],
    ignores: ['**/*.test.tsx'],
    plugins: { [PLUGIN_NAME]: agentGuardrailsPlugin },
    rules: { [ZERO_DELAY_RULE]: 'error' },
  },
  {
    files: ['client/src/**/*.{ts,tsx}', 'mobile/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [{ regex: UP_TO('server'), message: CLIENT_TO_SERVER_MESSAGE }] },
      ],
    },
  },
  {
    files: ['shared/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [{ regex: UP_TO('server|client|mobile'), message: SHARED_TO_PACKAGE_MESSAGE }],
        },
      ],
    },
  },
  {
    files: SERVER_TEST_FILES,
    plugins: { [PLUGIN_NAME]: agentGuardrailsPlugin },
    rules: { [REAL_CLI_RULE]: 'error' },
  },
  {
    files: ['server/**/*.ts'],
    ignores: [...SERVER_TEST_FILES, 'server/config.ts'],
    plugins: { [PLUGIN_NAME]: agentGuardrailsPlugin },
    rules: { [CLI_PATH_RULE]: 'error' },
  },
  {
    files: ['server/**/*.ts'],
    ignores: [...SERVER_TEST_FILES, 'server/docker-cli.ts'],
    plugins: { [PLUGIN_NAME]: agentGuardrailsPlugin },
    rules: { [RAW_DOCKER_RULE]: 'error' },
  },
  {
    files: ['server/**/*.ts'],
    // Seeds of a disposable Hub, which has one organization.
    ignores: [...SERVER_TEST_FILES, 'server/preview-fixture/**'],
    plugins: { [PLUGIN_NAME]: agentGuardrailsPlugin },
    rules: { [ORG_LOOKUP_RULE]: 'error' },
  },
  {
    files: GUARDRAIL_FILES,
    plugins: { [PLUGIN_NAME]: agentGuardrailsPlugin },
    rules: { [RESTRICTED_DISABLE_RULE]: 'error' },
  },
];
