/**
 * Hub channels: a user's named hub-assistant threads. Each channel is one hub
 * session plus metadata; the main channel, Everything, is the user's original
 * hub session (see `ensureMainHubChannel`). Proactive messages land in
 * Everything; work started from a channel reports back to that channel.
 */
import { HUB_CHANNEL_LIMITS, MAIN_HUB_CHANNEL_NAME } from '../shared/utils/hub.js';
import {
  createHubChannelSession,
  ensureMainHubChannel,
  stopHubSessionProcess,
  type HubSessionArgs,
} from './hub-assistant.js';
import {
  archiveHubChannel,
  getHubChannelBySession,
  getOwnedHubChannel,
  hubChannelActivity,
  insertHubChannel,
  listLiveHubChannels,
  markHubChannelRead,
  updateHubChannel,
} from './hub-channels-store.js';
import { computeSessionNeedsInput } from './session-needs-input.js';
import type { HubChannelRow, Stmts } from './types.js';
import type { NeedsInputKind } from '../shared/utils/sessionState.js';

export interface HubChannelView {
  id: string;
  sessionId: string;
  name: string;
  focus: string | null;
  isMain: boolean;
  createdAt: string;
  lastMessageAt: string;
  unreadCount: number;
  needsInput: boolean;
  needsInputKind: NeedsInputKind | null;
}

export class HubChannelError extends Error {
  constructor(
    public readonly status: 400 | 404,
    message: string,
  ) {
    super(message);
  }
}

/** SQLite `datetime('now')` text to ISO 8601 UTC; other formats pass through. */
function sqliteToIso(value: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
}

function toView(stmts: Stmts, row: HubChannelRow): HubChannelView {
  const activity = hubChannelActivity(row);
  const kind = computeSessionNeedsInput(stmts, row.session_id);
  return {
    id: row.id,
    sessionId: row.session_id,
    name: row.name,
    focus: row.focus,
    isMain: row.is_main === 1,
    createdAt: sqliteToIso(row.created_at),
    lastMessageAt: sqliteToIso(activity.lastMessageAt ?? row.created_at),
    unreadCount: activity.unreadCount,
    needsInput: kind !== null,
    needsInputKind: kind,
  };
}

function cleanName(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HubChannelError(400, 'name is required');
  }
  const name = raw.trim();
  if (name.length > HUB_CHANNEL_LIMITS.name) {
    throw new HubChannelError(400, `name must be at most ${HUB_CHANNEL_LIMITS.name} characters`);
  }
  if (name.toLowerCase() === MAIN_HUB_CHANNEL_NAME.toLowerCase()) {
    throw new HubChannelError(400, `"${MAIN_HUB_CHANNEL_NAME}" is reserved for the main channel`);
  }
  return name;
}

function cleanFocus(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw new HubChannelError(400, 'focus must be a string');
  const focus = raw.trim();
  if (focus.length > HUB_CHANNEL_LIMITS.focus) {
    throw new HubChannelError(400, `focus must be at most ${HUB_CHANNEL_LIMITS.focus} characters`);
  }
  return focus || null;
}

function owned(userId: string, id: string): HubChannelRow {
  const row = getOwnedHubChannel(userId, id);
  if (!row) throw new HubChannelError(404, 'Channel not found');
  return row;
}

/** Main first, then most recent activity. Creates Everything on first call. */
export function listHubChannels(args: HubSessionArgs): HubChannelView[] {
  ensureMainHubChannel(args);
  const views = listLiveHubChannels(args.userId).map((row) => toView(args.stmts, row));
  return views.sort((a, b) => {
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
    return b.lastMessageAt.localeCompare(a.lastMessageAt);
  });
}

export function createHubChannel(
  args: HubSessionArgs & { name: unknown; focus?: unknown },
): HubChannelView {
  const name = cleanName(args.name);
  const focus = cleanFocus(args.focus);
  ensureMainHubChannel(args);
  const session = createHubChannelSession({ ...args, name });
  const row = insertHubChannel({ ownerUserId: args.userId, sessionId: session.id, name, focus });
  return toView(args.stmts, row);
}

export function updateHubChannelFields(
  args: HubSessionArgs & { id: string; body: Record<string, unknown> },
): HubChannelView {
  ensureMainHubChannel(args);
  const row = owned(args.userId, args.id);
  const { body } = args;
  if (body.isMain !== undefined && body.isMain !== (row.is_main === 1)) {
    throw new HubChannelError(400, 'The main channel cannot be changed');
  }
  const patch: { name?: string; focus?: string | null } = {};
  if (body.name !== undefined) {
    if (row.is_main === 1) {
      if (body.name !== row.name) {
        throw new HubChannelError(400, `${MAIN_HUB_CHANNEL_NAME} cannot be renamed`);
      }
    } else {
      patch.name = cleanName(body.name);
    }
  }
  if (body.focus !== undefined) patch.focus = cleanFocus(body.focus);
  updateHubChannel(row.id, patch);
  if (patch.name !== undefined) args.stmts.updateSessionName.run(patch.name, row.session_id);
  return toView(args.stmts, owned(args.userId, row.id));
}

export function archiveOwnedHubChannel(
  args: HubSessionArgs & {
    id: string;
    activeProcesses?: Map<string, { kill: (signal?: NodeJS.Signals) => void }>;
  },
): void {
  ensureMainHubChannel(args);
  const row = owned(args.userId, args.id);
  if (row.is_main === 1) {
    throw new HubChannelError(400, `${MAIN_HUB_CHANNEL_NAME} cannot be archived`);
  }
  stopHubSessionProcess(args.activeProcesses, row.session_id);
  archiveHubChannel(row.id);
}

export function markOwnedHubChannelRead(args: HubSessionArgs & { id: string }): HubChannelView {
  ensureMainHubChannel(args);
  const row = owned(args.userId, args.id);
  markHubChannelRead(row.id);
  return toView(args.stmts, owned(args.userId, row.id));
}

/** Name and focus of the live channel a hub session backs, for its prompt. */
export function hubChannelForSession(
  sessionId: string,
): { name: string; focus: string | null } | null {
  try {
    const row = getHubChannelBySession(sessionId);
    return row && !row.archived_at ? { name: row.name, focus: row.focus } : null;
  } catch {
    return null;
  }
}
