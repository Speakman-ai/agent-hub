/**
 * Work that belongs to one organization and goes on while another becomes
 * active. Inside {@link runInOrg}, also after an await, `getDb`, `getStmts` and
 * `getActiveOrgId` answer for that organization.
 *
 * Nothing is pinned outside of it. `withDbHandle` does the same for one
 * synchronous call.
 */
import { AsyncLocalStorage } from 'async_hooks';
import type { DbHandle } from './db.js';

export interface OrgContext {
  orgId: string;
  handle: DbHandle;
}

const context = new AsyncLocalStorage<OrgContext>();

export const pinnedOrg = (): OrgContext | undefined => context.getStore();

export const runInOrg = <T>(org: OrgContext, fn: () => T): T => context.run(org, fn);

/** For what is about the organization people see now. */
export const outsideOrg = <T>(fn: () => T): T => context.exit(fn);

/** Keep the organization in a callback that something outside of it calls. */
export const keepOrg = <A extends unknown[], R>(fn: (...args: A) => R): ((...args: A) => R) =>
  AsyncLocalStorage.bind(fn);
