/** Paths the session changed that its base also changed, sorted and unique. */
export function overlapOf(baseChanged: string[], branchChanged: string[]): string[] {
  const upstream = new Set(baseChanged);
  return [...new Set(branchChanged)].filter((p) => upstream.has(p)).sort();
}
