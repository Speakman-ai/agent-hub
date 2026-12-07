import { parseEditorBridgeEvent } from './code-mode-editor-protocol.js';

const base = 'a'.repeat(40);
const event = (extra: Record<string, unknown>) => ({
  id: 'e1',
  type: 'openDiff',
  root: '/wt',
  path: 'src/a.ts',
  base,
  ...extra,
});

describe('openDiff bridge event', () => {
  it('passes a diff against the disk and between two commits', () => {
    expect(parseEditorBridgeEvent(event({}))).toEqual(event({}));
    expect(parseEditorBridgeEvent(event({ disk: '/wt/src/a.ts' }))).toEqual(
      event({ disk: '/wt/src/a.ts' }),
    );
    const head = 'b'.repeat(40);
    expect(parseEditorBridgeEvent(event({ head, oldPath: 'src/old.ts' }))).toEqual(
      event({ head, oldPath: 'src/old.ts' }),
    );
  });

  it('refuses paths that leave the worktree and refs that are not full SHAs', () => {
    for (const bad of [
      { path: '../x' },
      { path: '/etc/passwd' },
      { path: 'a//b' },
      { oldPath: 'a/../../b' },
      { base: 'HEAD' },
      { base: 'abc1234' },
      { head: 'main' },
      { root: '' },
      { disk: '' },
      { disk: '/wt/a.ts', head: 'b'.repeat(40) },
    ]) {
      expect(parseEditorBridgeEvent(event(bad))).toBeNull();
    }
  });
});
