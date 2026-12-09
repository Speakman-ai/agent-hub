/**
 * Copy the saved values of `keys` from a project settings PATCH response into
 * the project list. Screens that save project settings call this through
 * AppContext so every reader (and the next mount of a control) sees the saved
 * value instead of the record loaded before the save. Keys the response does
 * not carry are left as they were. Returns the same array when nothing changed.
 */
export function mergeProjectFields<T extends { id?: unknown }>(
  projects: T[],
  projectId: string,
  updated: unknown,
  keys: readonly string[],
): T[] {
  if (!Array.isArray(projects) || !updated || typeof updated !== 'object') return projects;
  const source = updated as Record<string, unknown>;
  const present = keys.filter((k) => source[k] !== undefined);
  if (present.length === 0) return projects;
  let changed = false;
  const next = projects.map((p) => {
    if (!p || p.id !== projectId) return p;
    changed = true;
    const copy: Record<string, unknown> = { ...p };
    for (const k of present) copy[k] = source[k];
    return copy as T;
  });
  return changed ? next : projects;
}
