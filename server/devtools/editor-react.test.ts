import { describe, expect, it, vi } from 'vitest';
import { parseReActBlock } from '../chat.js';
import type { DevtoolsResult } from '../../shared/utils/devtoolsTool.js';
import { EDITOR_PROMPT_SECTION, runEditorReActStep } from './editor-react.js';

const parse = (action: Record<string, unknown>) =>
  parseReActBlock(JSON.stringify({ actions: [{ tool: 'editor', ...action }] }));

describe('editor tool', () => {
  it('parses an open action and rejects malformed ones', () => {
    expect(parse({ op: 'open', path: 'src/a.ts', line: 12 })).toEqual({
      actions: [{ tool: 'editor', op: 'open', editor: { op: 'open', path: 'src/a.ts', line: 12 } }],
    });
    for (const bad of [
      { op: 'close', path: 'a.ts' },
      { op: 'open' },
      { op: 'open', path: 'a.ts', line: 0 },
      { op: 'open', path: 'a.ts', column: '3' },
    ]) {
      expect(parse(bad)).toMatchObject({ error: 'malformed' });
    }
  });

  it('sends the file to the desktop app and reports where it opened', async () => {
    const drive = vi.fn(
      async (): Promise<DevtoolsResult> => ({ ok: true, tab: null, data: { op: 'open_file' } }),
    );
    const out = await runEditorReActStep(
      's-1',
      { op: 'open', path: 'src/a.ts', line: 12 },
      { drive },
    );
    expect(drive).toHaveBeenCalledWith('s-1', { op: 'open_file', path: 'src/a.ts', line: 12 });
    expect(out).toMatchObject({ hostExit: 0 });
    expect(out.markdown).toContain('src/a.ts:12');
  });

  it('reports a refusal, and a session outside the desktop app', async () => {
    const refused = await runEditorReActStep(
      's-1',
      { op: 'open', path: '../x' },
      {
        drive: async () => ({ ok: false, op: 'open_file', code: 'failed', error: 'outside' }),
      },
    );
    expect(refused).toMatchObject({ hostExit: 1, hostDetail: 'failed' });
    expect(refused.markdown).toContain('outside');
    expect(await runEditorReActStep('s-1', { op: 'open', path: 'a' }, null)).toMatchObject({
      hostExit: 1,
      hostDetail: 'not_here',
    });
  });

  it('tells the agent that the editor is this one, with an example that parses', () => {
    expect(EDITOR_PROMPT_SECTION).toContain('Do not launch Cursor, VS Code');
    const block = /<agenthub:react>(.*?)<\/agenthub:react>/.exec(EDITOR_PROMPT_SECTION)![1];
    expect(parseReActBlock(block)).toMatchObject({ actions: [{ tool: 'editor', op: 'open' }] });
  });
});
