import { getDb } from '../db.js';
declare const wait: () => Promise<{ db?: unknown }>;
declare const work: () => void;
declare const flag: boolean;
declare const rows: string[];
declare const kind: string;

// A line that ends in `late` is reported, and no other line is.
export async function throwCaughtOutside() {
  try {
    if (flag) {
      await wait();
      throw new Error();
    }
  } catch {}
  getDb(); // late
}
export async function throwCaughtTwoLevelsOut() {
  try {
    try {
      await wait();
      throw new Error();
    } finally {
      work();
    }
  } catch {
    work();
  }
  getDb(); // late
}
export async function rejectedWaitBeforeReturn() {
  try {
    if (flag) return await wait();
  } catch {
    getDb(); // late
  }
  return getDb(); // late
}
export async function returnInTryWithCodeAfter() {
  try {
    await wait();
    work();
    return;
  } catch {
    work();
  }
  getDb(); // late
}
export async function finallyAfterReturn() {
  try {
    if (flag) {
      await wait();
      return;
    }
  } finally {
    getDb(); // late
  }
  getDb();
}
export async function finallyAfterCatchWaits() {
  try {
    work();
  } catch {
    await wait();
    return;
  } finally {
    getDb(); // late
  }
  getDb();
}
export async function finallyAfterBreak() {
  while (flag) {
    try {
      await wait();
      break;
    } finally {
      getDb(); // late
    }
  }
}
export async function finallyWaitsOnTheWayOut() {
  while (flag) {
    try {
      work();
      if (flag) break;
      return;
    } finally {
      await wait();
    }
  }
  getDb(); // late
}
export async function finallyReachedByJumpOnly() {
  for (const row of rows) {
    try {
      break;
    } finally {
      await wait();
    }
  }
  getDb(); // late
}
export async function finallyContinuesTheLoop() {
  while (flag) {
    getDb(); // late
    try {
      await wait();
      throw new Error();
    } finally {
      if (flag) continue;
    }
  }
}
export async function finallyDropsTheReturn() {
  out: {
    try {
      await wait();
      return;
    } finally {
      break out;
    }
  }
  getDb(); // late
}
export async function finallyDropsTheRejection() {
  out: {
    try {
      while (true) await wait();
    } finally {
      break out;
    }
  }
  getDb(); // late
}
export async function catchBeforeItsOwnWait() {
  try {
    work();
  } catch {
    getDb();
    await wait();
  }
}
export async function laterRound() {
  for (let i = 0; i < 2; i += 1) {
    if (flag) getDb(); // late
    await wait();
  }
}
export async function laterRoundInHead() {
  for (
    getDb();
    getDb(); // late
    getDb() // late
  ) {
    await wait();
  }
}
export async function laterRoundByContinue() {
  outer: for (const row of rows) {
    getDb().prepare(row); // late
    for (;;) {
      if (flag) {
        await wait();
        continue outer;
      }
    }
  }
}
export async function laterRoundThroughCatch() {
  while (flag) {
    try {
      getDb(); // late
      await wait();
      throw new Error();
    } catch {}
  }
}
export async function noLaterRound() {
  for (const row of rows) {
    getDb().prepare(row);
    if (flag) {
      await wait();
      break;
    }
  }
  getDb(); // late
}
export async function labeledBreak() {
  out: {
    if (flag) {
      await wait();
      break out;
    }
    getDb();
    return;
  }
  getDb(); // late
}
export async function switches() {
  switch (kind) {
    case 'falls through':
      await wait();
    case 'reached from above':
      getDb(); // late
      break;
    case 'only by its own test':
      getDb();
  }
  getDb(); // late
}
export async function waitInHeadOfLoop() {
  for await (const row of rows) work();
  getDb(); // late
}
export async function waitAtEndOfBlock() {
  {
    await using held = null as unknown as AsyncDisposable;
  }
  getDb(); // late
}
export async function* givesARow() {
  yield 1;
  getDb(); // late
}
export async function defaultOfWhatIsAwaited() {
  const { db = getDb() } = await wait(); // late
  return db;
}
export async function calledOnTheSpot() {
  rows.map(() => getDb(), await wait()); // late
  return new Promise(() => getDb()); // late
}
export async function throwInCallback() {
  rows.map(async () => {
    await wait();
    throw new Error();
  });
  getDb();
}

// Nothing leads from the wait to the lookup.
export async function returnsUnwrapped() {
  if (flag) {
    await wait();
    return null;
  }
  return getDb();
}
export async function throwsUnwrapped() {
  if (flag) {
    await wait();
    throw new Error();
  }
  return getDb();
}
export async function otherBranch() {
  if (flag) await wait();
  else getDb();
  return flag ? wait() : getDb(); // late
}
export async function beforeTheWait() {
  rows.concat(String(getDb()), String(await wait()));
}
