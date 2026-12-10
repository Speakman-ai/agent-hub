/**
 * The files a user attached to a desktop-run turn's message.
 *
 * The machine runs the turn in its own folder and cannot read the Hub's
 * uploads, so the bytes travel inline in the turn frame. The runner socket
 * caps a frame's size, so files are packed in order until the room runs out;
 * every file left out is named in the message, so the agent says it cannot
 * see it instead of answering as if nothing was attached.
 */
import {
  isTurnAttachmentFilename,
  RUNNER_FRAME_MAX_CHARS,
  TURN_ATTACHMENTS_MAX,
  type TurnAttachment,
} from '../../shared/utils/desktopRunnerProtocol.js';

export interface TurnAttachmentRef {
  filename: string;
  originalName?: string | null;
  contentType?: string | null;
}

export interface PackedTurnAttachments {
  attachments: TurnAttachment[];
  /** Files that were not packed, with why. */
  missed: { name: string; reason: 'too_large' | 'unreadable' | 'too_many' }[];
}

/** The attachment refs in a chat message's `images`, which may hold bare strings. */
export function turnAttachmentRefs(images: unknown): TurnAttachmentRef[] {
  if (!Array.isArray(images)) return [];
  const refs: TurnAttachmentRef[] = [];
  for (const img of images) {
    if (!img || typeof img !== 'object') continue;
    const { filename, originalName, contentType } = img as Record<string, unknown>;
    if (typeof filename !== 'string' || !filename) continue;
    refs.push({
      filename,
      originalName: typeof originalName === 'string' ? originalName.slice(0, 512) : null,
      contentType: typeof contentType === 'string' ? contentType.slice(0, 255) : null,
    });
  }
  return refs;
}

function displayName(ref: TurnAttachmentRef): string {
  return ref.originalName?.trim() || ref.filename;
}

/** Base64 length of `bytes` bytes, plus the JSON around one entry. */
function entryChars(ref: TurnAttachmentRef, bytes: number): number {
  const meta = JSON.stringify([ref.filename, ref.originalName ?? '', ref.contentType ?? '']);
  return Math.ceil(bytes / 3) * 4 + meta.length + 96;
}

type MissReason = PackedTurnAttachments['missed'][number]['reason'];

/** An attachment read on the Hub: its bytes, or why it has none. */
export type LoadedTurnAttachment =
  | { ref: TurnAttachmentRef; bytes: Buffer }
  | { ref: TurnAttachmentRef; bytes: null; reason: MissReason };

/**
 * Read each attachment's bytes. This is the only async step of sending
 * attachments, so the caller runs it before its launch gate: once the gate
 * passes, the turn is packed and sent without yielding. Reading stops at what
 * one frame could carry; a read that throws or finds nothing is unreadable.
 */
export async function loadTurnAttachments(
  refs: TurnAttachmentRef[],
  read: (filename: string) => Promise<Buffer | null>,
): Promise<LoadedTurnAttachment[]> {
  const loaded: LoadedTurnAttachment[] = [];
  let readBytes = 0;
  let kept = 0;
  for (const ref of refs) {
    if (kept >= TURN_ATTACHMENTS_MAX) {
      loaded.push({ ref, bytes: null, reason: 'too_many' });
      continue;
    }
    // The runner refuses the whole frame over one bad name.
    if (!isTurnAttachmentFilename(ref.filename)) {
      loaded.push({ ref, bytes: null, reason: 'unreadable' });
      continue;
    }
    if (entryChars(ref, readBytes) > RUNNER_FRAME_MAX_CHARS) {
      loaded.push({ ref, bytes: null, reason: 'too_large' });
      continue;
    }
    let bytes: Buffer | null = null;
    try {
      bytes = await read(ref.filename);
    } catch {
      bytes = null;
    }
    if (!bytes) {
      loaded.push({ ref, bytes: null, reason: 'unreadable' });
      continue;
    }
    if (entryChars(ref, bytes.length) > RUNNER_FRAME_MAX_CHARS) {
      loaded.push({ ref, bytes: null, reason: 'too_large' });
      continue;
    }
    readBytes += bytes.length;
    kept += 1;
    loaded.push({ ref, bytes });
  }
  return loaded;
}

/** Base64 the loaded attachments in order while the total stays within `roomChars`. */
export function packTurnAttachments(
  loaded: LoadedTurnAttachment[],
  roomChars: number,
): PackedTurnAttachments {
  const attachments: TurnAttachment[] = [];
  const missed: PackedTurnAttachments['missed'] = [];
  let room = roomChars;
  for (const item of loaded) {
    const { ref } = item;
    if (item.bytes === null) {
      missed.push({ name: displayName(ref), reason: item.reason });
      continue;
    }
    const need = entryChars(ref, item.bytes.length);
    if (need > room) {
      missed.push({ name: displayName(ref), reason: 'too_large' });
      continue;
    }
    room -= need;
    attachments.push({
      filename: ref.filename,
      ...(ref.originalName ? { originalName: ref.originalName } : {}),
      ...(ref.contentType ? { contentType: ref.contentType } : {}),
      data: item.bytes.toString('base64'),
    });
  }
  return { attachments, missed };
}

const REASON_TEXT: Record<MissReason, string> = {
  too_large: 'too large to send to this computer',
  unreadable: 'could not be read on the Hub',
  too_many: 'over the limit of files one message can carry',
};

/** How many missed files the notice names; the rest are counted. */
const NOTICE_MAX_NAMES = 20;
const NOTICE_NAME_MAX_CHARS = 120;
/**
 * Room to reserve in the frame for the notice before packing. The notice is
 * bounded by the name cap and count above; names are doubled here for JSON
 * escaping of quotes and backslashes.
 */
export const MISSED_NOTICE_RESERVE_CHARS =
  NOTICE_MAX_NAMES * (NOTICE_NAME_MAX_CHARS * 2 + 64) + 1024;

function noticeName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return clean.length > NOTICE_NAME_MAX_CHARS
    ? `${clean.slice(0, NOTICE_NAME_MAX_CHARS - 3)}...`
    : clean;
}

/**
 * The note added to the turn's message for files the agent will not find, or
 * '' when every file arrived. Never longer than `MISSED_NOTICE_RESERVE_CHARS`
 * once JSON encoded.
 */
export function missedAttachmentsNotice(
  missed: PackedTurnAttachments['missed'],
  appTooOld = false,
): string {
  if (missed.length === 0) return '';
  const shown = missed.slice(0, NOTICE_MAX_NAMES);
  const more =
    missed.length > shown.length ? ` and ${missed.length - shown.length} more files` : '';
  if (appTooOld) {
    const names = shown.map((m) => `"${noticeName(m.name)}"`).join(', ');
    return (
      `\n\n[The user attached ${names}${more}, but the Agent Hub app on this computer is too old to ` +
      'receive attachments. Tell the user you cannot see them and that updating the desktop app fixes this.]'
    );
  }
  const lines = shown.map((m) => `"${noticeName(m.name)}" (${REASON_TEXT[m.reason]})`).join(', ');
  return `\n\n[The user attached files that did not reach this computer: ${lines}${more}. Tell the user you cannot see them.]`;
}
