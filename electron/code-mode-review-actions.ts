/**
 * Main's side of the review actions in the Code mode editor: replying to and
 * disputing a reviewer finding on the session's Hub, and reading a file as it
 * was in the reviewed commit so the extension can move a finding's line onto
 * the file as it is now.
 *
 * Hub calls use the key main already holds for that Hub; the extension only
 * sees the outcome. A Hub that answers with an error has its message passed
 * back as-is, so the editor shows why it refused.
 */
import type { EditorBridgeTarget } from './code-mode-editor-bridge.js';
import {
  FINDING_REPLY_MAX,
  SHIP_FINDING_REPLY_KINDS,
  SHIP_FINDING_REPLY_OUTCOMES,
  type ShipFindingReply,
  type ShipFindingReplyKind,
  type ShipFindingReplyOutcome,
  type TurnFileContent,
} from './code-mode-editor-protocol.js';
import { readCommitFile } from './code-mode-turn-snapshot.js';

export type ReviewActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: 'refused' | 'unavailable' | 'no-window' | 'no-turn';
      message: string;
    };

export type PostFindingReply = (
  target: EditorBridgeTarget,
  findingId: string,
  kind: ShipFindingReplyKind,
  body: string,
) => Promise<ReviewActionResult<ShipFindingReply>>;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Posts a reply (or a dispute) on one finding to the session's Hub. */
export function createHubFindingReplies(deps: {
  getKey(hubUrl: string): string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): PostFindingReply {
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  return async (target, findingId, kind, body) => {
    const url = `${target.hubUrl.replace(/\/+$/, '')}/api/sessions/${encodeURIComponent(
      target.sessionId,
    )}/finalize-findings/${encodeURIComponent(findingId)}/replies`;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-API-Key': deps.getKey(target.hubUrl),
        },
        body: JSON.stringify({ body, kind }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return {
        ok: false,
        error: 'unavailable',
        message: `Could not reach the Hub: ${errorText(err)}`,
      };
    }
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const message =
        json && typeof json.message === 'string' && json.message
          ? json.message.slice(0, 1000)
          : `The Hub refused the reply (HTTP ${res.status}).`;
      return { ok: false, error: res.status >= 500 ? 'unavailable' : 'refused', message };
    }
    const reply = mapReply(json?.reply);
    return reply
      ? { ok: true, value: reply }
      : { ok: false, error: 'unavailable', message: 'The Hub answered without the reply.' };
  };
}

function mapReply(raw: unknown): ShipFindingReply | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const kind = (SHIP_FINDING_REPLY_KINDS as readonly string[]).includes(r.kind as string)
    ? (r.kind as ShipFindingReplyKind)
    : null;
  if (typeof r.id !== 'string' || !r.id || r.id.length > 128 || !kind) return null;
  if (typeof r.body !== 'string' || !r.body || r.body.length > FINDING_REPLY_MAX) return null;
  if (typeof r.createdAt !== 'number' || !Number.isFinite(r.createdAt)) return null;
  const at = new Date(r.createdAt);
  if (Number.isNaN(at.getTime())) return null;
  return {
    id: r.id,
    kind,
    body: r.body,
    author: typeof r.author === 'string' ? r.author.slice(0, 256) : '',
    createdAt: at.toISOString(),
    ...((SHIP_FINDING_REPLY_OUTCOMES as readonly string[]).includes(r.outcome as string)
      ? { outcome: r.outcome as ShipFindingReplyOutcome }
      : {}),
  };
}

export interface ReviewActionsDeps {
  postReply: PostFindingReply;
  /** The session's local folder; null when its window is closed. */
  folderOf(sessionId: string): string | null;
  /** A reply landed: poll the Hub now so the ship state carries it. */
  onReplied?(sessionId: string): void;
  readCommitFile?: typeof readCommitFile;
}

export function createReviewActions(deps: ReviewActionsDeps) {
  const read = deps.readCommitFile ?? readCommitFile;

  async function reply(
    target: EditorBridgeTarget,
    findingId: string,
    kind: ShipFindingReplyKind,
    body: string,
  ): Promise<ReviewActionResult<ShipFindingReply>> {
    const result = await deps.postReply(target, findingId, kind, body);
    if (result.ok) deps.onReplied?.(target.sessionId);
    return result;
  }

  async function reviewedFile(
    sessionId: string,
    commit: string,
    relPath: string,
  ): Promise<ReviewActionResult<TurnFileContent>> {
    const folder = deps.folderOf(sessionId);
    if (!folder) {
      return {
        ok: false,
        error: 'no-window',
        message: 'The Code mode window for this session is closed.',
      };
    }
    try {
      const file = await read(folder, commit, relPath);
      return file
        ? { ok: true, value: file }
        : { ok: false, error: 'no-turn', message: 'The reviewed commit is not in this folder.' };
    } catch (err) {
      return {
        ok: false,
        error: 'unavailable',
        message: `Could not read the reviewed file: ${errorText(err)}`,
      };
    }
  }

  return { reply, reviewedFile };
}

export type ReviewActions = ReturnType<typeof createReviewActions>;
