/** Emits tool requests, then repeats the host's actual results on continuation. */
export function browserDialogReply(prompt) {
  const observed = prompt.search(/^## (?:Preview|Browser)(?::| tool)/m);
  if (observed >= 0)
    return `Tool results:\n${prompt
      .slice(observed)
      .split('\n## ReAct Observation')[0]
      .split('\nContinue your previous answer')[0]
      .replace(/<agenthub:react>[\s\S]*?<\/agenthub:react>/g, '')}`;
  const command = /dialog sample (accept|dismiss|unanswered|prompt|alert|leave|ordinary|blocked)/i
    .exec(prompt)?.[1]
    ?.toLowerCase();
  if (!command) return null;
  const tool = command === 'blocked' ? 'browser' : 'preview';
  const action = (op, args = {}) => ({ tool, op, ...args });
  const actions = [];
  if (command !== 'ordinary')
    actions.push(
      tool === 'preview'
        ? action('navigate', { route: '/' })
        : action('navigate', { url: 'https://example.com/agent-hub-dialogs' }),
    );
  if (['accept', 'dismiss', 'unanswered'].includes(command))
    actions.push(
      action('click', {
        target: '#confirm',
        ...(command === 'unanswered' ? {} : { dialog: command }),
      }),
    );
  else if (command === 'prompt')
    actions.push(
      action('click', {
        target: '#prompt',
        dialog: 'accept',
        dialogText: 'Text supplied by the agent',
      }),
    );
  else if (command === 'alert')
    actions.push(action('click', { target: '#alert', dialog: 'accept' }));
  else if (command === 'leave')
    actions.push(
      action('type', { target: '#dirty', text: 'Unsaved edit' }),
      action('click', { target: '#next', dialog: 'accept' }),
    );
  else if (command === 'blocked')
    actions.push(action('click', { target: '#blocked', dialog: 'accept' }));
  else actions.push(action('click', { target: '#ordinary' }));
  return `<agenthub:react>${JSON.stringify({ actions })}</agenthub:react>`;
}

if (process.argv[1]?.endsWith('fake-browser-dialogs.mjs')) {
  const reply = browserDialogReply(process.argv[2] ?? '');
  if (reply === null) process.exitCode = 1;
  else {
    console.log(
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } }),
    );
    console.log(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: reply,
        session_id: 'preview-fixture-cli',
        total_cost_usd: 0,
      }),
    );
  }
}
