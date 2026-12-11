/**
 * Local sessions being moved to their Hub, keyed by the id the Hub gives them.
 *
 * While the move runs, the Hub hands the new session off like any session
 * that ran on this machine, so it asks the runner to push that id's branch.
 * The runner has no row or worktree for the new id; this says which Local
 * session and folder answer for it. Entries live only while the move's
 * request to the Hub is out.
 */
export interface HandoffAlias {
  localSessionId: string;
  folder: string;
}

const aliases = new Map<string, HandoffAlias>();

export function setHandoffAlias(hubSessionId: string, alias: HandoffAlias): void {
  aliases.set(hubSessionId, alias);
}

export function handoffAliasFor(hubSessionId: string): HandoffAlias | null {
  return aliases.get(hubSessionId) ?? null;
}

export function clearHandoffAlias(hubSessionId: string): void {
  aliases.delete(hubSessionId);
}
