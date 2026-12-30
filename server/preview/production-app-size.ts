/**
 * The sizes a production app can have. An app's size is what it reserves on a host
 * and what its containers are held to (`production-app-container.ts`), so nothing
 * is promised twice. Costs are split by the same numbers.
 */

export interface ProductionResources {
  /** Cores. Steps of 0.25, so that sums stay exact. */
  cpus: number;
  memoryMib: number;
  diskGib: number;
}

export const PRODUCTION_APP_SIZES = {
  small: { cpus: 0.5, memoryMib: 1024, diskGib: 10 },
  medium: { cpus: 1, memoryMib: 2048, diskGib: 20 },
  large: { cpus: 2, memoryMib: 4096, diskGib: 40 },
} as const satisfies Record<string, ProductionResources>;

export type ProductionAppSize = keyof typeof PRODUCTION_APP_SIZES;

export const DEFAULT_PRODUCTION_APP_SIZE: ProductionAppSize = 'small';

export function isProductionAppSize(value: unknown): value is ProductionAppSize {
  return typeof value === 'string' && Object.hasOwn(PRODUCTION_APP_SIZES, value);
}

/** Every size, smallest first. */
export function listProductionAppSizes(): Array<{ name: ProductionAppSize } & ProductionResources> {
  return (Object.keys(PRODUCTION_APP_SIZES) as ProductionAppSize[]).map((name) => ({
    name,
    ...PRODUCTION_APP_SIZES[name],
  }));
}

/** What a host says it offers, from JSON or a parsed body. Null when it is not complete. */
export function parseProductionResources(raw: unknown): ProductionResources | null {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const { cpus, memoryMib, diskGib } = (value ?? {}) as Partial<ProductionResources>;
  const ok = [cpus, memoryMib, diskGib].every((n) => Number.isFinite(n) && (n as number) > 0);
  return ok ? { cpus: cpus!, memoryMib: memoryMib!, diskGib: diskGib! } : null;
}

export function fitsIn(need: ProductionResources, room: ProductionResources): boolean {
  return need.cpus <= room.cpus && need.memoryMib <= room.memoryMib && need.diskGib <= room.diskGib;
}

/**
 * Throws when an app's containers together may use more than its size. Whoever runs
 * an app of several containers asks this once with the limits of all of them.
 */
export function assertWithinAppSize(
  size: ProductionAppSize,
  containers: readonly ProductionResources[],
): void {
  const total = containers.reduce(
    (sum, c) => ({
      cpus: sum.cpus + c.cpus,
      memoryMib: sum.memoryMib + c.memoryMib,
      diskGib: sum.diskGib + c.diskGib,
    }),
    { cpus: 0, memoryMib: 0, diskGib: 0 },
  );
  if (containers.some((c) => !(c.cpus > 0 && c.memoryMib > 0 && c.diskGib > 0))) {
    throw new Error('Every container of an app needs a CPU, memory and disk limit.');
  }
  if (!fitsIn(total, PRODUCTION_APP_SIZES[size])) {
    throw new Error(`The containers of this app need more than its size (${size}).`);
  }
}
