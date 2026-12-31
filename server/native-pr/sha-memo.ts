/**
 * Remembers answers that depend only on commit SHAs, which never change, so a
 * page that is read again starts no git for branches that did not move.
 * Failures are not remembered.
 */
const MAX_ENTRIES = 5_000;

export interface ShaMemo<T> {
  get(key: readonly string[], compute: () => Promise<T>): Promise<T>;
  clear(): void;
}

export interface ShaMemoOptions<T> {
  maxEntries?: number;
  keep?: (value: T) => boolean;
  /** With `maxSize`: the total size of the answers kept. Larger ones are not kept. */
  sizeOf?: (value: T) => number;
  maxSize?: number;
}

export function createShaMemo<T>(opts: ShaMemoOptions<T> = {}): ShaMemo<T> {
  const maxEntries = opts.maxEntries ?? MAX_ENTRIES;
  const maxSize = opts.maxSize ?? Infinity;
  const entries = new Map<string, { value: Promise<T>; size: number }>();
  let total = 0;

  const drop = (key: string): void => {
    total -= entries.get(key)?.size ?? 0;
    entries.delete(key);
  };
  const trim = (): void => {
    for (const key of entries.keys()) {
      if (entries.size <= maxEntries && total <= maxSize) return;
      drop(key);
    }
  };

  return {
    get(parts, compute) {
      const key = JSON.stringify(parts);
      const known = entries.get(key);
      if (known) {
        entries.delete(key);
        entries.set(key, known);
        return known.value;
      }
      const entry = { value: compute(), size: 0 };
      entries.set(key, entry);
      trim();
      entry.value.then(
        (value) => {
          if (entries.get(key) !== entry) return;
          const size = opts.sizeOf?.(value) ?? 0;
          if (size > maxSize || (opts.keep && !opts.keep(value))) return drop(key);
          entry.size = size;
          total += size;
          trim();
        },
        () => {
          if (entries.get(key) === entry) drop(key);
        },
      );
      return entry.value;
    },
    clear() {
      entries.clear();
      total = 0;
    },
  };
}
