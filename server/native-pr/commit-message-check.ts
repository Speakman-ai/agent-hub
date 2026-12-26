/**
 * The last step before the Hub writes a commit message to a repo. The message
 * is composed at merge time (PR title and body, which can quote a card), so no
 * check that ran on the branch has seen it.
 */
import {
  BANNED_TOKENS_PATH,
  findBannedTokens,
  parseBannedTokens,
  redactBannedTokens,
} from '../banned-tokens.js';
import { redactCommitMessage } from '../commit-message-redaction.js';
import { git } from './git-read.js';

export type CheckedMessage =
  | { ok: true; message: string; /** Labels of the redacted tokens. */ redacted: string[] }
  | { ok: false; detail: string };

/**
 * Apply the Hub's `commitRedactions`, then the repo's own banned-token list as
 * it stands in `treeOid`, the tree the commit records: the list the repo's
 * tests will use on that commit. The list applies whether or not the Hub has
 * any `commitRedactions`, and only to the repo that defines it.
 *
 * Hits are redacted, not refused: most merges run unattended, and the text at
 * fault is prose nobody needs to rewrite for the change to land. An unreadable
 * list, or a hit the placeholder does not clear, is refused.
 */
export async function checkCommitMessage(
  repoPath: string,
  treeOid: string,
  rawMessage: string,
): Promise<CheckedMessage> {
  const message = redactCommitMessage(rawMessage);
  // ls-tree tells "no list" (empty output) from a failed read (throws).
  if (
    !(await git(repoPath, ['ls-tree', '--full-tree', treeOid, '--', BANNED_TOKENS_PATH])).trim()
  ) {
    return { ok: true, message, redacted: [] };
  }
  const raw = await git(repoPath, ['cat-file', 'blob', `${treeOid}:${BANNED_TOKENS_PATH}`]);
  let banned;
  try {
    banned = parseBannedTokens(raw);
  } catch (err: unknown) {
    return {
      ok: false,
      detail: `cannot check the commit message: ${BANNED_TOKENS_PATH} is invalid (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  const { text, labels } = redactBannedTokens(message, banned);
  const left = findBannedTokens(text, banned);
  if (left.length > 0) {
    return {
      ok: false,
      detail: `the commit message contains text banned by ${BANNED_TOKENS_PATH} (${left.join(', ')}); edit the pull request title or description`,
    };
  }
  if (labels.length > 0) {
    console.warn(`[native-pr] redacted ${labels.join(', ')} from a commit message in ${repoPath}`);
  }
  return { ok: true, message: text, redacted: labels };
}
