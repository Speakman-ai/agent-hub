import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { mockState, resetVscodeMock, window as mockWindow } from '../test/vscode-mock.js';
import { registerUnsavedFiles, unsavedFileNames } from './unsaved-files.js';

const folder = '/work/session';

function doc(scheme: string, fsPath: string, isDirty: boolean) {
  return {
    uri: scheme === 'file' ? vscode.Uri.file(fsPath) : vscode.Uri.from({ scheme, path: fsPath }),
    isDirty,
  };
}

describe('unsaved files for the update restart', () => {
  beforeEach(() => {
    resetVscodeMock();
    vi.mocked(vscode.workspace.saveAll).mockClear();
  });

  it('names unsaved files relative to the worktree, others by file name', () => {
    expect(
      unsavedFileNames(
        [
          doc('file', `${folder}/src/a.ts`, true),
          doc('file', `${folder}/b.ts`, false),
          doc('file', '/elsewhere/notes.md', true),
          doc('untitled', 'Untitled-1', true),
        ],
        folder,
      ),
    ).toEqual(['src/a.ts', 'notes.md', 'Untitled-1']);
  });

  it('reports unsaved files without saving when not asked to', async () => {
    mockState.textDocuments.push(doc('file', `${folder}/a.ts`, true));
    const send = vi.fn(async () => ({ ok: true as const }));
    await registerUnsavedFiles({ send, folder }).onQuery({ queryId: 'q1', save: false });
    expect(vscode.workspace.saveAll).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({
      type: 'unsavedAnswer',
      answer: { queryId: 'q1', files: ['a.ts'] },
    });
  });

  it('saves everything it can, then reports what is still unsaved', async () => {
    mockState.textDocuments.push(
      doc('file', `${folder}/a.ts`, true),
      doc('untitled', 'Untitled-1', true),
    );
    const send = vi.fn(async () => ({ ok: true as const }));
    await registerUnsavedFiles({ send, folder }).onQuery({ queryId: 'q2', save: true });
    expect(vscode.workspace.saveAll).toHaveBeenCalledWith(false);
    expect(send).toHaveBeenCalledWith({
      type: 'unsavedAnswer',
      answer: { queryId: 'q2', files: ['Untitled-1'] },
    });
  });

  it('on close or quit, saves untitled files too through their Save As dialogs', async () => {
    mockState.textDocuments.push(doc('untitled', 'Untitled-1', true));
    const send = vi.fn(async () => ({ ok: true as const }));
    await registerUnsavedFiles({ send, folder }).onQuery({
      queryId: 'q5',
      save: true,
      untitled: true,
    });
    expect(vscode.workspace.saveAll).toHaveBeenCalledWith(true);
  });

  it('reports a dirty custom editor that has no text document or notebook', async () => {
    const custom = vscode.Uri.file(`${folder}/assets/logo.png`);
    mockWindow.tabGroups.all = [
      {
        tabs: [
          { input: { uri: custom, viewType: 'imageEditor' }, isDirty: true },
          { input: { uri: vscode.Uri.file(`${folder}/clean.png`) }, isDirty: false },
          { input: {}, isDirty: true },
        ],
      },
    ];
    try {
      const send = vi.fn(async () => ({ ok: true as const }));
      await registerUnsavedFiles({ send, folder }).onQuery({ queryId: 'q6', save: false });
      expect(send).toHaveBeenCalledWith({
        type: 'unsavedAnswer',
        answer: { queryId: 'q6', files: ['assets/logo.png'] },
      });
    } finally {
      mockWindow.tabGroups.all = [];
    }
  });

  it('lists a file open as text once, even with its tab dirty too', async () => {
    const uri = vscode.Uri.file(`${folder}/a.ts`);
    mockState.textDocuments.push({ uri, isDirty: true });
    mockWindow.tabGroups.all = [{ tabs: [{ input: { uri }, isDirty: true }] }];
    try {
      const send = vi.fn(async () => ({ ok: true as const }));
      await registerUnsavedFiles({ send, folder }).onQuery({ queryId: 'q7', save: false });
      expect(send).toHaveBeenCalledWith({
        type: 'unsavedAnswer',
        answer: { queryId: 'q7', files: ['a.ts'] },
      });
    } finally {
      mockWindow.tabGroups.all = [];
    }
  });

  it('reports a notebook with only notebook-level edits, once, and saves it', async () => {
    mockState.notebookDocuments.push(doc('file', `${folder}/analysis.ipynb`, true));
    // A clean cell of that notebook, and a dirty one that must not be listed separately.
    mockState.textDocuments.push(
      doc('vscode-notebook-cell', `${folder}/analysis.ipynb`, false),
      doc('vscode-notebook-cell', `${folder}/analysis.ipynb`, true),
    );
    const send = vi.fn(async () => ({ ok: true as const }));
    const unsaved = registerUnsavedFiles({ send, folder });
    await unsaved.onQuery({ queryId: 'q3', save: false });
    expect(send).toHaveBeenLastCalledWith({
      type: 'unsavedAnswer',
      answer: { queryId: 'q3', files: ['analysis.ipynb'] },
    });
    await unsaved.onQuery({ queryId: 'q4', save: true });
    expect(send).toHaveBeenLastCalledWith({
      type: 'unsavedAnswer',
      answer: { queryId: 'q4', files: [] },
    });
  });
});
