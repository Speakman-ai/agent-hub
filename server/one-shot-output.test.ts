/**
 * Each pair was recorded from one run of the real CLI in both modes against a
 * local stand-in for the model API, shortened to the fields that are read. The
 * Cursor pairs are written from the CLI's own headless source.
 */
import { describe, expect, it } from 'vitest';
import type { SupportedEngine } from './engine-availability.js';
import { createPlainOutput } from './one-shot-output.js';

function read(engine: SupportedEngine, lines: Array<string | object>) {
  const plain = createPlainOutput(engine)!;
  for (const line of lines) plain.line(typeof line === 'string' ? line : JSON.stringify(line));
  return { stdout: plain.stdout(), stderr: plain.stderr() };
}

const say = (text: string) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const TOOL = { type: 'tool_call', subtype: 'started', call_id: 'c1' };
const DONE = { type: 'result', subtype: 'success', is_error: false, result: 'all of the text' };

describe('Claude Code', () => {
  const result = (fields: object) => ({ type: 'result', is_error: false, ...fields });

  it.each([
    [
      'a reply keeps its whitespace',
      [result({ subtype: 'success', result: 'Second block é.  \n\n' })],
      'Second block é.  \n\n',
    ],
    ['an empty reply', [result({ subtype: 'success', result: '' })], '\n'],
    [
      'an API error is printed as the reply',
      [result({ subtype: 'success', is_error: true, result: 'Credit balance is too low' })],
      'Credit balance is too low\n',
    ],
    [
      'a run out of turns',
      [
        result({
          subtype: 'error_max_turns',
          is_error: true,
          errors: ['Reached maximum number of turns (1)'],
        }),
      ],
      'Error: Reached max turns (1)\n',
    ],
    [
      'a run that broke',
      [result({ subtype: 'error_during_execution', is_error: true, errors: ['boom'] })],
      'Execution error\n',
    ],
    [
      'every message, as printed with verbose in the settings',
      [
        JSON.stringify([
          { type: 'system', subtype: 'init' },
          result({ subtype: 'success', result: 'Hi' }),
        ]),
      ],
      'Hi\n',
    ],
    [
      'lines that are not the result',
      ['a notice', '{"some":"json"}', result({ subtype: 'success', result: 'Hi' })],
      'a notice\n{"some":"json"}\nHi\n',
    ],
  ])('%s', (_name, lines, stdout) => {
    expect(read('claude-code', lines)).toEqual({ stdout, stderr: '' });
  });

  it('returns a reply that is itself JSON as it is', () => {
    const reply = '{"type":"result","result":"inner"}';
    expect(read('claude-code', [result({ subtype: 'success', result: reply })]).stdout).toBe(
      `${reply}\n`,
    );
  });
});

describe('Cursor', () => {
  it('prints only the text after the last tool call', () => {
    const lines = [
      { type: 'system', subtype: 'init', model: 'Auto' },
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'the prompt' }] } },
      say('Let me look.'),
      TOOL,
      { type: 'tool_call', subtype: 'completed', call_id: 'c1' },
      { type: 'thinking', subtype: 'delta', text: 'hm' },
      say('Done: '),
      say('yes.'),
      DONE,
    ];
    expect(read('cursor-agent', lines)).toEqual({ stdout: 'Done: yes.\n', stderr: '' });
  });

  it('prints nothing on stdout when the run did not finish', () => {
    expect(read('cursor-agent', [say('Half an ans')]).stdout).toBe('');
  });

  it('starts the reply over when a retry does', () => {
    const lines = [
      say('Half'),
      { type: 'retry', subtype: 'starting', attempt: 1, is_resume: false },
      { type: 'connection', subtype: 'reconnecting', attempt: 2, endpoint_url: 'https://api' },
      say('Whole'),
      DONE,
    ];
    expect(read('cursor-agent', lines)).toEqual({
      stdout: 'Whole\n',
      stderr: 'Retry attempt 1...\nConnection lost, reconnecting to https://api (attempt 2)...\n',
    });
  });
});

describe('Grok', () => {
  it('prints all text of the run', () => {
    const lines = [
      { type: 'available_commands', tools: ['read_file'] },
      { type: 'thought', data: 'thinking' },
      { type: 'text', data: 'Narration first.' },
      { type: 'tool_call', toolCallId: 't', status: 'pending' },
      { type: 'tool_call_update', toolCallId: 't', status: 'completed' },
      { type: 'text', data: '  Final one.\n' },
      { type: 'text', data: 'Second block é.  \n\n' },
      { type: 'end', stopReason: 'end_turn', usage: { input_tokens: 200 } },
    ];
    expect(read('grok-cli', lines)).toEqual({
      stdout: 'Narration first.  Final one.\nSecond block é.  \n\n',
      stderr: '',
    });
  });

  it('keeps the text before an error, and the line only plain mode prints', () => {
    const message = 'Internal error: "empty response from model (no_visible_content)"';
    expect(
      read('grok-cli', [
        { type: 'text', data: 'Half' },
        { type: 'error', message },
      ]),
    ).toEqual({ stdout: 'Half', stderr: `${message}\n` });
  });

  it('reads the JSON-RPC chunks of older builds', () => {
    const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi' } };
    expect(
      read('grok-cli', [{ jsonrpc: '2.0', method: 'session/update', params: { update } }]).stdout,
    ).toBe('Hi');
  });
});

it('leaves the engines whose output does not change alone', () => {
  for (const engine of ['codex-cli', 'gemini-cli', 'muse-code'] as const) {
    expect(createPlainOutput(engine)).toBeNull();
  }
});
