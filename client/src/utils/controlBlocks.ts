/**
 * Client-side mirror of the server's assistant control-block stripper.
 *
 * Implementation lives in `shared/utils/stripAssistantControlBlocks.js` so
 * web, mobile, and server stay aligned. Display also drops the
 * `agenthub:suggest-replies` block, which the server keeps in stored content
 * so the transcript can turn it into reply chips.
 */
import { stripAssistantControlBlocks as stripShared } from '@shared/utils/stripAssistantControlBlocks';
import { stripSuggestedReplies } from '@shared/utils/suggestedReplies';

export function stripAssistantControlBlocks(
  text: string | null | undefined,
): string | null | undefined {
  return stripSuggestedReplies(stripShared(text));
}
