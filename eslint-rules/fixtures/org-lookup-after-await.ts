import { currentDbHandle, getDb, getStmts as statements, withDbHandle } from '../db.js';
import { outsideOrg, runInOrg } from '../org-context.js';
import { orgBroadcast, stayInOrg } from '../org-work.js';
import { getActiveOrgId } from '../orgs.js';
declare const git: () => Promise<string>;
declare const org: { orgId: string; handle: ReturnType<typeof currentDbHandle> };
declare const rows: string[];

export async function late(flag: boolean) {
  const before = getDb();
  await git();
  getDb();
  rows.map(() => statements());
  before.transaction(() => currentDbHandle())();
  if (flag) return getActiveOrgId();
  // Holds it up to the next await only.
  return withDbHandle(org.handle, async () => {
    getDb();
    await git();
    return getDb();
  });
}
export async function loops() {
  for (const row of rows) {
    getDb().prepare(row);
    await git();
  }
  for await (const row of rows) getDb().prepare(row);
}
export async function caught() {
  try {
    return await git();
  } catch {
    return getDb();
  }
}
export function callbacks() {
  setTimeout(() => getDb(), 1000);
  void git().then(() => getActiveOrgId());
}
export async function loaded() {
  const { getDb: open } = await import('../db.js');
  await git();
  return open();
}
export async function left() {
  await stayInOrg(() =>
    outsideOrg(async () => {
      await git();
      return getDb();
    }),
  );
}
export async function cleanedUp() {
  try {
    rows.pop();
  } catch {
    await git();
    return;
  } finally {
    getDb();
  }
  try {
    rows.pop();
  } catch (err) {
    await git();
    throw err;
  } finally {
    getDb();
  }
}
export async function told(broadcast: (event: object) => void) {
  await stayInOrg(async () => {
    await git();
    orgBroadcast(broadcast)({});
  });
  orgBroadcast(broadcast)({});
}

// Fine from here on.
export async function notReached() {
  try {
    rows.pop();
  } catch {
    await git();
    return null;
  }
  return getDb();
}
export async function nested() {
  await git();
  stayInOrg(() => {
    setTimeout(() => getDb(), 10);
    void git().then(() => getActiveOrgId());
  });
  await stayInOrg(async () => {
    await Promise.all(
      rows.map(async () => {
        await git();
        getDb();
      }),
    );
  });
  await runInOrg(org, async () => {
    for (const row of rows) {
      await git();
      withDbHandle(org.handle, () => getDb().prepare(row));
      setTimeout(async () => {
        await git();
        statements();
      }, 10);
    }
  });
}
export async function kept(flag: boolean, own = currentDbHandle()) {
  const { db } = currentDbHandle();
  if (flag) {
    await git();
    return db;
  }
  const active = getActiveOrgId();
  await git().then(() => stayInOrg(() => getDb()));
  await runInOrg(org, async () => {
    await git();
    return getDb();
  });
  withDbHandle(org.handle, () => getDb());
  // Asks whether another one became active.
  if (getDb() !== db || currentDbHandle().db !== own.db || getActiveOrgId() !== active) return db;
  // Each round of a repeating timer is new work.
  setInterval(() => getDb(), 1000);
  return { later: () => getDb() };
}
export const awaited = async () => rows.concat(await Promise.resolve(getDb().name));
export async function other() {
  const getDb = () => 'not the one of db.js';
  await git();
  return getDb();
}
