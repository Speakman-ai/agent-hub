/**
 * Epics a picker may offer. Done epics belong on the epics list and board
 * page only, so every other picker drops them. An epic named in `keepIds`
 * stays even when Done: it is the value the field already holds, and hiding
 * it would make the picker read as "None".
 */
export function isEpicDone(epic: unknown): boolean {
  return !!epic && typeof epic === 'object' && (epic as { state?: unknown }).state === 'done';
}

export function pickableEpics<T>(
  epics: readonly T[] | null | undefined,
  keepIds?: Iterable<string | null | undefined> | string | null,
): T[] {
  if (!Array.isArray(epics)) return [];
  const keep = new Set<string>();
  if (typeof keepIds === 'string') keep.add(keepIds);
  else if (keepIds) for (const id of keepIds) if (id) keep.add(id);
  return epics.filter((epic) => {
    if (!isEpicDone(epic)) return true;
    const id = (epic as { id?: unknown }).id;
    return typeof id === 'string' && keep.has(id);
  });
}
