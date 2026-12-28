import '../test/setup.js';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOrgsDb, initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import { LocalDirDesktopHomeStore } from './desktop-home-store.js';
import { cleanUpStoredDesktops } from './stored-desktop-cleanup.js';

let dir: string;
let homes: string;
let docker: ReturnType<typeof vi.fn<(args: string[]) => Promise<unknown>>>;
let cancelJob: ReturnType<typeof vi.fn<(jobId: string) => void>>;

function addDesktop(id: string, placement: string, homePlacements: string, ref: string | null) {
  getOrgsDb()
    .prepare(
      `INSERT INTO desktop_containers
         (id, user_id, agent_id, project_id, placement, runner_ref, home_placements)
       VALUES (?, 'u', ?, 'p', ?, ?, ?)`,
    )
    .run(id, `agent-${id}`, placement, ref, homePlacements);
}

function addHome(id: string): string {
  mkdirSync(path.join(homes, id), { recursive: true });
  const file = path.join(homes, id, 'job-1.tar.gz');
  writeFileSync(file, 'logins');
  return file;
}

const rows = () =>
  (
    getOrgsDb().prepare('SELECT id FROM desktop_containers ORDER BY id').all() as { id: string }[]
  ).map((r) => r.id);

const run = (store = new LocalDirDesktopHomeStore(homes)) =>
  cleanUpStoredDesktops({ homeStore: async () => store, dataDir: dir, docker, cancelJob });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'stored-desktops-'));
  homes = path.join(dir, 'desktop-homes');
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  docker = vi.fn(async () => undefined);
  cancelJob = vi.fn();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('cleanUpStoredDesktops', () => {
  it('deletes a fleet desktop: its saved home, transfer files, held job and record', async () => {
    addDesktop('c1', 'runner-fleet', 'runner-fleet', 'job-9');
    const home = addHome('c1');
    const other = addHome('unrelated');
    mkdirSync(path.join(dir, 'desktop-home-spool', 'x'), { recursive: true });

    expect(await run()).toBe(0);

    expect(existsSync(home)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(path.join(dir, 'desktop-home-spool'))).toBe(false);
    expect(cancelJob).toHaveBeenCalledWith('job-9');
    expect(docker).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });

  it('removes only the named container and volume of a Hub desktop, present or not', async () => {
    addDesktop('c2', 'hub-docker', 'hub-docker', 'agent-hub-desktop-c2');
    docker
      .mockRejectedValueOnce(Object.assign(new Error('x'), { stderr: 'No such container: c2' }))
      .mockRejectedValueOnce(Object.assign(new Error('x'), { stderr: 'no such volume' }));

    expect(await run()).toBe(0);

    expect(docker.mock.calls).toEqual([
      [['rm', '-f', 'agent-hub-desktop-c2']],
      [['volume', 'rm', '-f', 'agent-hub-desktop-home-c2']],
    ]);
    expect(rows()).toEqual([]);
  });

  it('keeps the record when a home cannot be deleted, still clears the others, and retries', async () => {
    addDesktop('c3', 'hub-docker', 'runner-fleet,hub-docker', null);
    addDesktop('c4', 'runner-fleet', 'runner-fleet', null);
    const kept = addHome('c3');
    docker.mockRejectedValueOnce(new Error('Cannot connect to the Docker daemon'));

    expect(await run()).toBe(1);
    expect(rows()).toEqual(['c3']);

    expect(await run()).toBe(0);
    expect(rows()).toEqual([]);
    expect(existsSync(kept)).toBe(false);
  });

  it('deletes tracked home uploads that never became a saved home', async () => {
    const file = addHome('gone');
    getOrgsDb()
      .prepare(
        `INSERT INTO desktop_home_objects (key, computer_id, state, since)
         VALUES ('gone/job-1.tar.gz', 'gone', 'writing', 1)`,
      )
      .run();

    expect(await run()).toBe(0);

    expect(existsSync(file)).toBe(false);
    expect(getOrgsDb().prepare('SELECT * FROM desktop_home_objects').all()).toEqual([]);
  });

  it('removes a leftover transfer folder when no desktop is on record', async () => {
    const spool = path.join(dir, 'desktop-home-spool');
    mkdirSync(path.join(spool, 'x'), { recursive: true });
    writeFileSync(path.join(spool, 'x', 'home.tar.gz'), 'logins');

    expect(await run()).toBe(0);

    expect(existsSync(spool)).toBe(false);
  });

  it('retries the transfer folder after a failed removal, with the records already gone', async () => {
    addDesktop('c5', 'runner-fleet', 'runner-fleet', null);
    const removeDir = vi
      .fn<(d: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('EBUSY'))
      .mockResolvedValue(undefined);
    const deps = {
      homeStore: async () => new LocalDirDesktopHomeStore(homes),
      dataDir: dir,
      docker,
      cancelJob,
      removeDir,
    };

    expect(await cleanUpStoredDesktops(deps)).toBe(1);
    expect(rows()).toEqual([]);
    expect(await cleanUpStoredDesktops(deps)).toBe(0);
    expect(removeDir).toHaveBeenCalledTimes(2);
    expect(removeDir).toHaveBeenLastCalledWith(path.join(dir, 'desktop-home-spool'));
  });

  it('opens no store when nothing was ever stored', async () => {
    const homeStore = vi.fn();
    expect(await cleanUpStoredDesktops({ homeStore, dataDir: dir, docker, cancelJob })).toBe(0);
    expect(homeStore).not.toHaveBeenCalled();
  });
});
