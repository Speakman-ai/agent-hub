import './test/setup.js';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import cron from 'node-cron';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HUB_JOBS,
  describeHubRole,
  hubJobRefusal,
  runHubJob,
  scheduleHubJob,
  type HubJobName,
  type HubRole,
} from './hub-jobs.js';

const SERVER = path.dirname(fileURLToPath(import.meta.url));
const NAMES = Object.keys(HUB_JOBS) as HubJobName[];

const LIVE: HubRole = { secondary: null, copiedData: () => true };
const SECOND: HubRole = { secondary: 'this Hub is a preview', copiedData: () => false };
const SECOND_ON_COPY: HubRole = { ...SECOND, copiedData: () => true };

const mustNotRun = (): never => {
  throw new Error('a second Hub started this job');
};

afterEach(() => vi.unstubAllEnvs());

describe('jobs in a second Hub', () => {
  it('the live Hub runs every job, whatever its database looks like', () => {
    for (const name of NAMES)
      expect(
        runHubJob(name, () => 'ran', LIVE),
        name,
      ).toBe('ran');
  });

  it('never starts a live-only job', () => {
    for (const name of NAMES.filter((n) => HUB_JOBS[n].secondHub === 'live-only')) {
      expect(runHubJob(name, mustNotRun, SECOND), name).toBeUndefined();
    }
  });

  it('on a copied database starts nothing that acts on what the database lists', () => {
    for (const name of NAMES.filter((n) => HUB_JOBS[n].secondHub !== 'safe')) {
      expect(runHubJob(name, mustNotRun, SECOND_ON_COPY), name).toBeUndefined();
    }
  });

  it('on its own data keeps the jobs a preview needs', () => {
    for (const name of ['session-pollers', 'preview-reaper', 'queue-drain'] as const) {
      expect(
        runHubJob(name, () => 'ran', SECOND),
        name,
      ).toBe('ran');
    }
  });

  it('keeps everything that reaches people, AWS, git hosts or deployments for the live Hub', () => {
    for (const name of [
      'slack',
      'gmail-importance-auto-scan',
      'reminder-calendar-sync',
      'release-notification-outbox-worker',
      'infra-alert-outbox-worker',
      'infra-metric-collector',
      'replay-bucket-lifecycle',
      'git-mirror-reconcile',
      'deploy-schedules',
      'release-gates',
      'deployment-recovery',
      'finalize-reaper',
      'scheduled-security-scan',
      'docker-leftover-sweep',
    ] as const) {
      expect(HUB_JOBS[name].secondHub, name).toBe('live-only');
    }
  });

  it('does not schedule a refused job, and hands back something that can be stopped', () => {
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    const schedule = vi.spyOn(cron, 'schedule').mockImplementation(mustNotRun);
    const task = scheduleHubJob('slack', '* * * * *', mustNotRun);
    task.stop();
    expect(schedule).not.toHaveBeenCalled();
    schedule.mockRestore();
  });

  it('says at startup which kind of Hub it is and what it leaves out', () => {
    expect(describeHubRole(LIVE)).toContain('live Hub');
    const line = describeHubRole(SECOND);
    expect(line).toContain('this Hub is a preview');
    expect(line).toContain('slack');
    expect(line).not.toContain('session-pollers');
    expect(describeHubRole(SECOND_ON_COPY)).toContain('session-pollers');
    expect(hubJobRefusal('slack', LIVE)).toBeNull();
  });
});

// ── Nothing starts outside the registry ──────────────────────────────────────

const parse = (file: string) =>
  ts.createSourceFile(
    file,
    readFileSync(path.join(SERVER, file), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );

const isFunction = (n: ts.Node) =>
  ts.isFunctionLike(n) && !ts.isFunctionTypeNode(n) && !ts.isCallSignatureDeclaration(n);

const GUARDED = new Set(['runHubJob', 'scheduleHubJob']);

/** Calls made while the file loads, and in the server's listen callback, outside a Hub job. */
function bootCalls(source: ts.SourceFile): Array<{ name: string; line: number }> {
  const calls: Array<{ name: string; line: number }> = [];
  const visit = (node: ts.Node): void => {
    if (isFunction(node)) return;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText();
      if (GUARDED.has(name)) return;
      if (callee.getText() === 'server.listen') {
        const listening = node.arguments.at(-1) as ts.ArrowFunction;
        ts.forEachChild(listening.body, visit);
        return;
      }
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      calls.push({ name, line });
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  return calls;
}

/** Names of calls that do something, as opposed to building or wiring something. */
const ACTS =
  /^(start|run|sweep|recover|reconcile|resume|retrigger|rerun|restore|refresh|fail|schedule|drain|migrate|backfill|retire|sync|catchUp|close|cancel|init|register|ensure|adopt|tick|check|purge|reap|prune|renew|poll|send|dispatch|setInterval$|setTimeout$)/;

/** Boot steps of `index.ts` that need no policy, and why. */
const NOT_A_JOB: Record<string, string> = {
  // Own data folder and database only
  initOrgsDb: 'opens a database in the data folder',
  initDb: 'opens a database in the data folder',
  initLogsDb: 'opens a database in the data folder',
  initInfraDb: 'opens a database in the data folder',
  initProjects:
    'projects.json; the folders it names are changed only when they are its own (second-hub.test.ts)',
  startLogWriteQueue: 'writes to logs.db',
  startInfraWriteQueue: 'writes to infra.db',
  startDbCheckpointScheduler: 'checkpoints the databases this process opened',
  cancelOrphanedApprovalRequests: 'database only',
  migrateAuthRecordIfNeeded: 'auth.json in the data folder',
  migrateAhwDirectories: 'the projects folder, which a second Hub has in its data folder',
  migrateProjectSkillDirectories: 'the projects folder and the data folder',
  migrateLegacyUploads: 'copies into the uploads folder',
  ensureContextFiles: 'the projects folder',
  retireIntakeAgents: 'projects.json and the projects folder',
  ensureReviewerAgents: 'projects.json',
  backfillSkillBuilderAgents: 'projects.json',
  backfillQaAgents: 'projects.json',
  ensureReviewerGhConfigDir: 'a folder in the data folder',
  ensureDesignsRoot: 'a folder in the data folder',
  ensureLinkTransferSchema: 'database only',
  // Wiring: hands dependencies to a module, starts nothing
  initAutoGit: 'wiring',
  initDesignChat: 'wiring',
  initAutonomous: 'wiring',
  initMultiAgent: 'wiring',
  initWikiDocMergeHook: 'wiring',
  initBackgroundAgentSessionHook: 'wiring',
  initAgentChannels: 'wiring',
  initHubRelay: 'wiring',
  initFinalizeQaEnvironments: 'wiring',
  initEpicSiblingRebase: 'wiring',
  initQaTurnOns: 'wiring',
  initQaEnvironmentRuns: 'wiring',
  registerShutdownTask: 'wiring',
  resumeEpicDispatchOnRunnerChanges: 'wiring',
  scheduleAll: 'each job in it goes through the registry itself',
  // This process
  refreshShellPath: 'reads the login shell PATH',
  initLogShipperFromEnv: 'its settings are dropped in a second Hub (second-hub-boot.ts)',
};

function unguarded(source: ts.SourceFile): string[] {
  return bootCalls(source)
    .filter(({ name }) => ACTS.test(name) && !Object.hasOwn(NOT_A_JOB, name))
    .map(({ name, line }) => `${source.fileName}:${line} ${name}`);
}

describe('every job goes through the registry', () => {
  it('index.ts starts nothing without saying whether a second Hub may run it', () => {
    expect(
      unguarded(parse('index.ts')),
      'Wrap these in runHubJob/scheduleHubJob with a name from HUB_JOBS in hub-jobs.ts. ' +
        'If a call only wires dependencies or stays in the data folder, add it to NOT_A_JOB with the reason.',
    ).toEqual([]);
  });

  it('notices a new job, at the top level and once the server listens', () => {
    const source = ts.createSourceFile(
      'index.ts',
      `startNewThing(deps);
       server.listen(1, () => { if (x) { void sweepNewThing().catch(log); } setInterval(f, 5); });
       runHubJob('slack', () => startSlack());`,
      ts.ScriptTarget.Latest,
      true,
    );
    expect(unguarded(source).map((u) => u.split(' ')[1])).toEqual([
      'startNewThing',
      'sweepNewThing',
      'setInterval',
    ]);
  });

  const modules = (readdirSync(SERVER, { recursive: true }) as string[])
    .map((f) => f.split(path.sep).join('/'))
    .filter(
      (f) =>
        f.endsWith('.ts') &&
        !f.endsWith('.test.ts') &&
        !f.includes('node_modules/') &&
        !/^(test|default-skills|provisioning\/templates|preview-fixture)\//.test(f),
    );

  it('no module calls cron.schedule itself', () => {
    const direct = modules.filter((f) => {
      const text = readFileSync(path.join(SERVER, f), 'utf8').replace(/^\s*(\*|\/\/).*$/gm, '');
      const calls = text.match(/\bcron\.schedule\(/g)?.length ?? 0;
      // It builds a stopped task to preview the next run, and never starts it.
      const previews = f === 'workflow-triggers.ts' ? 1 : 0;
      return f !== 'hub-jobs.ts' && calls > previews;
    });
    expect(direct, 'use scheduleHubJob from hub-jobs.ts').toEqual([]);
  });

  it('a timer of a job whose policy can change asks for it at every tick', () => {
    // The files that start jobs, and where each imported name comes from.
    const starters = modules.filter((f) =>
      /\brunHubJob\(\s*'/.test(readFileSync(path.join(SERVER, f), 'utf8')),
    );
    const bare: string[] = [];
    for (const file of starters) {
      const source = parse(file);
      const from = new Map<string, string>();
      for (const node of source.statements) {
        if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
        const target = node.moduleSpecifier.text;
        if (!target.startsWith('.') || target.endsWith('/hub-jobs.js')) continue;
        const bindings = node.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings)) continue;
        for (const e of bindings.elements) {
          from.set(
            e.name.text,
            path.posix.join(path.posix.dirname(file), target.replace(/\.js$/, '.ts')),
          );
        }
      }
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && node.expression.getText() === 'runHubJob') {
          const name = (node.arguments[0] as ts.StringLiteral).text as HubJobName;
          const start = node.arguments[1];
          if (start && HUB_JOBS[name].secondHub === 'own-records') {
            if (/\bsetInterval\(/.test(start.getText())) bare.push(`${file} ${name}`);
            for (const [imported, module] of from) {
              if (!new RegExp(`\\b${imported}\\(`).test(start.getText())) continue;
              const text = readFileSync(path.join(SERVER, module), 'utf8');
              if (/\bsetInterval\(/.test(text)) bare.push(`${module} ${name}`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(bare, 'use hubJobInterval from hub-jobs.ts instead of setInterval').toEqual([]);
  });

  it('no module starts a timer just by being imported', () => {
    const timers = modules
      .filter((f) => f !== 'index.ts')
      .filter((f) => /\bsetInterval\(/.test(readFileSync(path.join(SERVER, f), 'utf8')))
      .filter((f) => bootCalls(parse(f)).some(({ name }) => name === 'setInterval'));
    expect(timers).toEqual([]);
  });
});
