/**
 * Dictionaries keyed by names that come from outside the code: placeholder
 * names, credential request fields, skill credential keys. A plain object
 * answers `constructor`, `toString` and friends from Object.prototype and
 * treats `__proto__` as its prototype, so a valid name could read an
 * inherited value or lose its own. Build these with `nameDict` and read them
 * with `ownValue`, which only sees the object's own entries.
 */
export function nameDict<T>(entries?: Iterable<readonly [string, T]>): Record<string, T> {
  const d = Object.create(null) as Record<string, T>;
  if (entries) for (const [k, v] of entries) d[k] = v;
  return d;
}

export function ownValue<T>(
  d: Readonly<Record<string, T>> | null | undefined,
  key: string,
): T | undefined {
  return d && Object.prototype.hasOwnProperty.call(d, key) ? d[key] : undefined;
}
