// Guardrails aimed at coding agents. Each message says what to do instead,
// because the reader is usually an agent that will otherwise copy whatever
// pattern got the lint run green.
//
// Kept out of eslint.config.js so other rule blocks can be added there without
// merge conflicts. Rule ids live in a local plugin so a later
// `no-restricted-syntax` block elsewhere cannot silently replace them.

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

const PLUGIN_NAME = 'agent-guardrails';
const ZERO_DELAY_RULE = `${PLUGIN_NAME}/no-zero-delay-timer`;
const RESTRICTED_DISABLE_RULE = `${PLUGIN_NAME}/no-guardrail-disable`;
export const GUARDED_RULES = [ZERO_DELAY_RULE, 'no-restricted-imports', RESTRICTED_DISABLE_RULE];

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
  },
};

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
    files: ['client/src/**/*.{ts,tsx}', 'mobile/src/**/*.{ts,tsx}', 'shared/**/*.ts'],
    plugins: { [PLUGIN_NAME]: agentGuardrailsPlugin },
    rules: { [RESTRICTED_DISABLE_RULE]: 'error' },
  },
];
