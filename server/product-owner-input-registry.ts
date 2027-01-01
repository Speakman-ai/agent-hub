/**
 * What the product owner of a self-running project reads before it plans. Each input is
 * registered by the module that owns the figures; `product-owner-inputs.ts` reads
 * whatever is registered and hands it to the planner in this order.
 *
 * To add one, call {@link registerProductInput} at the top level of a module and import
 * that module in `product-owner-inputs.ts`. A key that is taken throws.
 *
 * An input reads what the Hub already stores. It gives counts and short summaries: no
 * recording, log line or customer message, and nothing that names a visitor or customer.
 * The gatherer masks what looks like a secret or an address and cuts long texts, as a
 * second line of defence and not as a licence.
 */
import type { DbHandle } from './db.js';
import type { SetupStatusDeps } from './project-setup-status.js';
import type { Project } from './types.js';

export interface ProductInputContext {
  project: Project;
  /** The org the project is in, active when `read` is called but not after an await. */
  org: DbHandle;
  /** Epoch ms. */
  now: number;
  deps: SetupStatusDeps;
}

export interface ProductInput<T = unknown> {
  /** snake_case and stable. */
  key: string;
  title: string;
  /** Inputs are listed from low to high. */
  order: number;
  read: (ctx: ProductInputContext) => T | Promise<T>;
  /** Short markdown for the planner. Empty: there is nothing to say, so it is left out. */
  render: (data: T, ctx: ProductInputContext) => string;
}

const inputs = new Map<string, ProductInput>();

/** Returns a function that removes the input again. */
export function registerProductInput<T>(input: ProductInput<T>): () => void {
  if (!/^[a-z][a-z0-9_]*$/.test(input.key)) {
    throw new Error(`product input "${input.key}" is not snake_case`);
  }
  if (inputs.has(input.key)) throw new Error(`product input "${input.key}" is registered already`);
  const entry = input as ProductInput;
  inputs.set(input.key, entry);
  return () => {
    if (inputs.get(input.key) === entry) inputs.delete(input.key);
  };
}

export const productInputs = (): ProductInput[] =>
  [...inputs.values()].sort((a, b) => a.order - b.order);
