import { GATEWAY_PERSON_FIELD } from './ws-person-sender.js';
import { locateChatMarkdownCode } from './hub-chat-markdown.js';
import {
  decodeRuleRefId,
  encodeRuleRefId,
  formatHubChatRefToken,
  parseHubChatRefTokens,
} from '../shared/utils/hubChatRefTokens.js';

/** Most rules one message may name. */
export const MAX_MANUAL_RULES = 20;
const MAX_RULE_NAME = 200;

/** A client's `manualRules`: distinct non-empty strings, capped; anything else is dropped. */
export function normalizeManualRules(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== 'string') continue;
    const name = v.trim();
    if (!name || name.length > MAX_RULE_NAME || out.includes(name)) continue;
    out.push(name);
    if (out.length >= MAX_MANUAL_RULES) break;
  }
  return out;
}

/**
 * The message text with every rule in `manualRules` present as a `rule:`
 * token: names the text does not already carry are appended. The stored
 * message is then the one carrier of the turn's picked rules, through the
 * queue, queue edits, the desktop runner, ReAct continuations and history,
 * and the rules resolver reads them from it (`manualRuleNames`).
 */
export function foldManualRulesIntoContent(content: string, manualRules: unknown): string {
  const names = normalizeManualRules(manualRules);
  if (names.length === 0) return content;
  const present = new Set(
    parseHubChatRefTokens(content, locateChatMarkdownCode)
      .filter((t) => t.kind === 'rule')
      .map((t) => decodeRuleRefId(t.targetId)),
  );
  const tokens = names
    .filter((name) => !present.has(name))
    .map((name) => formatHubChatRefToken(name, 'rule', encodeRuleRefId(name)))
    .filter((t): t is string => t !== null);
  if (tokens.length === 0) return content;
  const sep = content.trim() === '' ? '' : content.endsWith('\n') ? '\n' : '\n\n';
  return `${content}${sep}${tokens.join(' ')}`;
}

/**
 * The fields a client WebSocket `chat` frame may carry into `handleChat`.
 *
 * Every underscore-prefixed `ChatMessage` field is server-only: in-process
 * callers (queue drain, autonomous dispatch, multi-agent rounds, pollers,
 * Finalize) set them by calling `handleChat` directly, never through the
 * socket. A client naming one could pass its message off as a dequeued turn,
 * automation, or a message typed on another machine, so all of them are
 * dropped here, along with `extraEnv` (env injected into the spawned CLI).
 *
 * The one client input that maps onto an internal field is the id of a
 * queued message to run now: it only applies with `interrupt: true`, where
 * `handleChat` moves that row to the front of the same session's queue.
 */
export function clientChatFrameForHandleChat(
  msg: Record<string, unknown>,
): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(msg)) {
    if (key.startsWith('_') || key === 'extraEnv' || key === 'interruptQueuedMessageId') continue;
    if (key === GATEWAY_PERSON_FIELD) continue;
    safe[key] = value;
  }
  if ('manualRules' in safe) {
    delete safe.manualRules;
    if (typeof safe.content === 'string') {
      safe.content = foldManualRulesIntoContent(safe.content, msg.manualRules);
    }
  }
  if (msg.interrupt === true) {
    // Older app builds send the id under the internal name.
    const queuedId = msg.interruptQueuedMessageId ?? msg._existingMsgId;
    if (typeof queuedId === 'string' && queuedId) safe._existingMsgId = queuedId;
  }
  return safe;
}
