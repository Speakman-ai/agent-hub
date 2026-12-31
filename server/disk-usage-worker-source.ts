/**
 * Body of the worker that adds up folder sizes, run via
 * `new Worker(src, { eval: true })` so there is no file for tsx to resolve.
 * CommonJS, because a worker started that way has `require` and no `import`.
 *
 * It only reads. It does not follow links, stays on the disk of `diskPath`, counts
 * a file with several names once, and leaves out a folder that is listed on its own
 * (told by inode, since a bind mount shows the same folder under two paths).
 *
 * Folders are walked for the first part of the time. What was seen of one that did
 * not finish says little about its size: worktrees hold millions of small files. So
 * the rest of the time goes to estimates: walk down from the top along one random
 * subfolder at each step, count what a folder holds times the number of folders it
 * was picked from, and average many such walks (Knuth's tree size estimate).
 */
export const DISK_USAGE_WORKER_SOURCE = `
const fs = require('node:fs');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const { folders, diskPath, budgetMs } = workerData;
const WALK_SHARE = 0.4;
const KEPT_LISTINGS = 50000;
const stat = (p) => {
  try { return fs.lstatSync(p); } catch { return null; }
};
const id = (s) => s.dev + ':' + s.ino;
const sizeOf = (s) => (s.blocks === undefined ? s.size : s.blocks * 512);
const start = Date.now();
const disk = fs.statSync(diskPath).dev;
const roots = [];
const listed = new Set();
for (const folder of folders) {
  const s = stat(folder.path);
  if (!s || !s.isDirectory() || s.dev !== disk || listed.has(id(s))) continue;
  listed.add(id(s));
  roots.push(folder);
}
/** Calls file(stat) for each file of dir and returns its subfolders. */
function list(dir, file) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const dirs = [];
  for (const name of names) {
    const p = path.join(dir, name);
    const s = stat(p);
    if (!s || s.dev !== disk) continue;
    if (!s.isDirectory()) file(s);
    else if (!listed.has(id(s))) dirs.push(p);
  }
  return dirs;
}
/** Runs work(item, until) for each, giving what one leaves over to the next. */
function share(items, end, work) {
  items.forEach((item, i) => {
    const now = Date.now();
    work(item, now + Math.max(0, end - now) / (items.length - i));
  });
}
const counted = new Set();
const unfinished = [];
const report = (folder, bytes, complete) =>
  parentPort.postMessage({ label: folder.label, path: folder.path, bytes, complete });
share(roots, start + budgetMs * WALK_SHARE, (folder, until) => {
  let bytes = 0;
  const todo = [folder.path];
  while (todo.length) {
    if (Date.now() > until) return void unfinished.push({ folder, seen: bytes });
    const dirs = list(todo.pop(), (s) => {
      if (s.nlink > 1) {
        if (counted.has(id(s))) return;
        counted.add(id(s));
      }
      bytes += sizeOf(s);
    });
    for (const dir of dirs) todo.push(dir);
  }
  report(folder, bytes, true);
});
share(unfinished, start + budgetMs, ({ folder, seen }, until) => {
  const listings = new Map();
  const look = (dir) => {
    let found = listings.get(dir);
    if (!found) {
      let bytes = 0;
      const dirs = list(dir, (s) => { bytes += sizeOf(s) / s.nlink; });
      found = { bytes, dirs };
      if (listings.size < KEPT_LISTINGS) listings.set(dir, found);
    }
    return found;
  };
  let sum = 0;
  let walks = 0;
  while (Date.now() < until) {
    let dir = folder.path;
    let weight = 1;
    while (dir) {
      const { bytes, dirs } = look(dir);
      sum += bytes * weight;
      weight *= dirs.length;
      dir = dirs[Math.floor(Math.random() * dirs.length)];
    }
    walks += 1;
  }
  report(folder, Math.max(seen, walks ? sum / walks : 0), false);
});
`;
