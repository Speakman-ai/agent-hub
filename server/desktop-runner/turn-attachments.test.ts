import { describe, it, expect, vi } from 'vitest';
import {
  loadTurnAttachments,
  missedAttachmentsNotice,
  packTurnAttachments,
  turnAttachmentRefs,
} from './turn-attachments.js';
import {
  parseHubToRunnerFrame,
  RUNNER_FRAME_MAX_CHARS,
  TURN_ATTACHMENTS_MAX,
} from '../../shared/utils/desktopRunnerProtocol.js';

const baseTurn = {
  type: 'turn',
  turnId: 't1',
  sessionId: 's1',
  remoteProjectId: 'proj',
  agentId: 'proj-dev',
  engine: 'claude-code',
  model: null,
  message: 'hi',
  systemPrompt: 'SYSTEM',
};

describe('turnAttachmentRefs', () => {
  it('keeps uploaded attachment objects and skips bare strings', () => {
    expect(
      turnAttachmentRefs([
        'legacy.png',
        { filename: 'a.png', originalName: 'Shot.png', contentType: 'image/png', url: '/x' },
        { originalName: 'no filename' },
      ]),
    ).toEqual([{ filename: 'a.png', originalName: 'Shot.png', contentType: 'image/png' }]);
    expect(turnAttachmentRefs(undefined)).toEqual([]);
  });
});

describe('loadTurnAttachments and packTurnAttachments', () => {
  const bytes = Buffer.from('0123456789');

  it('packs files in order until the room runs out and names the rest', async () => {
    const loaded = await loadTurnAttachments(
      [
        { filename: 'a.png' },
        { filename: 'gone.png', originalName: 'Gone.png' },
        { filename: 'b.png' },
      ],
      async (f) => (f === 'gone.png' ? null : bytes),
    );
    const packed = packTurnAttachments(loaded, 200);
    expect(packed.attachments.map((a) => a.filename)).toEqual(['a.png']);
    expect(packed.missed).toEqual([
      { name: 'Gone.png', reason: 'unreadable' },
      { name: 'b.png', reason: 'too_large' },
    ]);
  });

  it('refuses a filename the runner would reject, without reading it', async () => {
    const read = vi.fn(async () => bytes);
    const loaded = await loadTurnAttachments(
      [{ filename: '../etc/passwd' }, { filename: 'ok.png' }],
      read,
    );
    expect(read).toHaveBeenCalledTimes(1);
    const packed = packTurnAttachments(loaded, 1_000_000);
    expect(packed.missed).toEqual([{ name: '../etc/passwd', reason: 'unreadable' }]);
    const parsed = parseHubToRunnerFrame({ ...baseTurn, attachments: packed.attachments });
    expect(parsed.ok).toBe(true);
  });

  it('stops at the per-turn file limit without reading the rest', async () => {
    const refs = Array.from({ length: TURN_ATTACHMENTS_MAX + 1 }, (_, i) => ({
      filename: `f${i}.png`,
    }));
    const read = vi.fn(async () => bytes);
    const packed = packTurnAttachments(await loadTurnAttachments(refs, read), 1_000_000);
    expect(read).toHaveBeenCalledTimes(TURN_ATTACHMENTS_MAX);
    expect(packed.attachments).toHaveLength(TURN_ATTACHMENTS_MAX);
    expect(packed.missed).toEqual([{ name: `f${TURN_ATTACHMENTS_MAX}.png`, reason: 'too_many' }]);
  });

  it('does not read past what one frame can carry', async () => {
    // Each fits a frame alone; together they fill more than one.
    const part = Buffer.alloc(Math.floor(RUNNER_FRAME_MAX_CHARS * 0.55 * 0.75));
    const read = vi.fn(async () => part);
    const loaded = await loadTurnAttachments(
      [{ filename: 'a.png' }, { filename: 'b.png' }, { filename: 'c.png' }],
      read,
    );
    expect(read).toHaveBeenCalledTimes(2);
    expect(loaded.map((l) => (l.bytes ? 'read' : l.reason))).toEqual(['read', 'read', 'too_large']);
    const packed = packTurnAttachments(loaded, RUNNER_FRAME_MAX_CHARS);
    expect(packed.attachments.map((a) => a.filename)).toEqual(['a.png']);
  });
});

describe('turn frame attachments', () => {
  it('rejects a path in an attachment filename', () => {
    const parsed = parseHubToRunnerFrame({
      ...baseTurn,
      attachments: [{ filename: '../x.png', data: 'AAAA' }],
    });
    expect(parsed.ok).toBe(false);
  });

  it('rejects attachment data that is not base64', () => {
    const parsed = parseHubToRunnerFrame({
      ...baseTurn,
      attachments: [{ filename: 'x.png', data: 'not base64!' }],
    });
    expect(parsed.ok).toBe(false);
  });
});

describe('missedAttachmentsNotice', () => {
  it('is empty when every file arrived', () => {
    expect(missedAttachmentsNotice([])).toBe('');
  });
});
