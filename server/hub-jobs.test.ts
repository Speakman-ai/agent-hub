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
      'signal-cards',
      'escaped-defects',
      'learning-triggers',
      'operations-reports',
      'security-checks',
      'outreach-site-checks',
      'billing-site-checks',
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
  initAlwaysAsk: 'wiring',
  initUnattendedSetups: 'wiring',
  initAlwaysAskAgent: 'wiring',
  initDeployPersonApproval: 'wiring',
  initDomainChangeApproval: 'wiring',
  initStripeConnections: 'wires dependencies',
  initStripeChangeApproval: 'wiring',
  initPlanCatalog: 'wires dependencies',
  initPlanChangeApproval: 'wiring',
  initSecurityFixApproval: 'wiring',
  initOutreachPlatform: 'wires dependencies',
  initOutreachApproval: 'hears answers; the drafts are sent by the job',
  initAnnouncementApproval: 'wiring',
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

// ── Work on a project with no person behind it asks the project first ────────

/** Jobs that start such work, and the functions every start of theirs goes through. */
const ASKS_THE_PROJECT: Partial<Record<HubJobName, Array<[file: string, fn: string]>>> = {
  'autonomous-epics': [
    ['autonomous.ts', 'runAutonomousLoopInner'],
    ['autonomous.ts', 'startWorkerForCard'],
  ],
  'epic-manager-resume': [['epic-manager.ts', 'wakeHeld']],
  'background-agents': [
    ['heartbeat.ts', 'dispatchBackgroundWikiAgent'],
    ['heartbeat.ts', 'dispatchBackgroundCustomAgent'],
  ],
  // Carries on what a person allowed; only a request nobody answered wakes an agent by itself.
  'always-ask-approvals': [['always-ask-agent.ts', 'wakeAskingSession']],
  'wiki-memory-sync': [['heartbeat.ts', 'runWikiMemorySync']],
  'deploy-schedules': [['deploy/deploy-schedule-ticker.ts', 'runScheduledDeployment']],
  // Finishing a deploy, watching it and switching back go on during a pause.
  'production-deploys': [['preview/production-deploy.ts', 'startQueued']],
  'billing-plans': [['preview/production-release.ts', 'requestProductionDeploy']],
  'release-gates': [['deploy/release-gate-ticker.ts', 'fireReleaseGate']],
  'default-branch-watch': [
    ['finalize/default-branch-autofix.ts', 'maybeDispatchDefaultBranchFix'],
    ['deploy/deploy-trigger-hook.ts', 'maybeRunDeployTriggers'],
  ],
  // Every step that starts something goes through it.
  'launch-runs': [['launch-run.ts', 'lookAt']],
  // What a person allowed goes out during a pause. `moveDrafts` asks for everything else.
  outreach: [
    ['outreach.ts', 'begin'],
    ['outreach.ts', 'draft'],
    ['outreach-send.ts', 'moveDrafts'],
  ],
  'product-owner': [
    ['product-owner.ts', 'plan'],
    ['product-owner.ts', 'start'],
    ['product-owner.ts', 'begin'],
  ],
  'signal-cards': [['signals/signal-sessions.ts', 'whyHeld']],
  'learning-triggers': [['learning-triggers.ts', 'runPass']],
  // Only the summary is automatic work. The report itself also goes out during a pause.
  'operations-reports': [['operations-report-summary.ts', 'writeReportSummary']],
  // Scanning goes on during a pause. Only the advice of a model about a finding asks.
  'security-checks': [['security-audit/run-all.ts', 'executeScan']],
  'security-fixes': [['security-fixes.ts', 'begin']],
  'push-ci-rerun': [['finalize/default-branch-autofix.ts', 'maybeDispatchDefaultBranchFix']],
  'scheduled-security-scan': [['security-audit/autofix.ts', 'maybeAutofixAfterUnattendedScan']],
  'merge-recovery': [
    ['wiki-doc-session.ts', 'maybeDispatchWikiDocOnMerge'],
    ['deploy/deploy-trigger-hook.ts', 'maybeRunDeployTriggers'],
  ],
  'scheduled-auto-merge': [
    ['wiki-doc-session.ts', 'maybeDispatchWikiDocOnMerge'],
    ['deploy/deploy-trigger-hook.ts', 'maybeRunDeployTriggers'],
  ],
};

/** Every other job, by why it does not have to ask. */
const NEED_NOT_ASK: Record<string, HubJobName[]> = {
  'starts no agent and no deploy on a project': [
    'wrong-copied-mark-undo',
    'claude-skill-sync',
    'cursor-rule-sweep',
    'legacy-link-migration',
    'hub-project-sync',
    'git-host-notify-refresh',
    'finalize-run-recovery',
    'qa-draft-recovery',
    'spend-ledger-backfill',
    'stored-secret-cleanup',
    'pr-environment-runtime',
    'pr-environment-catch-up',
    'fleet-scaler',
    'production-host-pool',
    'preview-reaper',
    'finalize-reaper',
    'docker-leftover-sweep',
    'finalize-source-reaper',
    'finalize-qa-environments',
    'main-loop-health',
    'runner-job-log-reaper',
    'log-retention-reaper',
    'notifications-prune',
    'reminders-tick',
    'reminder-calendar-sync',
    'infra-inventory-sync',
    'infra-metric-collector',
    'infra-cost-explorer',
    'infra-retention-reaper',
    'release-notification-outbox-worker',
    'infra-alert-outbox-worker',
    'infra-health-notification-recovery',
    'environment-reaper',
    'environment-cleanup-alerts',
    'disk-space',
    'qa-health-alerts',
    'spend-limit-notices',
    'goal-measures',
    'visitor-sources',
    'qa-video-sweep',
    'stored-desktop-cleanup',
    'embedding-maintenance',
    'default-branch-sync',
    'scheduled-checks',
    'git-mirror-reconcile',
    'scheduled-job-queue',
    'workspace-purge',
    'gmail-importance-auto-scan',
    'stale-pr-check',
    'replay-retention',
    'replay-bucket-lifecycle',
    'production-databases',
    'production-email',
    'stripe-connections',
    'revenue-sync',
    'mail-retention',
    'chat-rule-retention',
    'escaped-defects',
    'outreach-site-checks',
    'billing-site-checks',
  ],
  'carries on work that had already started, which a pause lets finish': [
    'deployment-recovery',
    'deploy-health-checks',
    'orphaned-task-recovery',
    'queue-drain',
    'finalize-retrigger',
    'finalize-parked-run-sweep',
    'finalize-stuck-reaper',
    'qa-recovery',
    'qa-environment-run-recovery',
    'background-shell-watch',
    'unattended-setups',
  ],
  'protects a live app, which a pause leaves running; putting a commit live asks in startProductionInstance':
    ['production-environments'],
  'keeps live apps reachable, which a pause does not touch; a new domain asks a person in changeDomain':
    ['production-edge'],
  'a person set it up in their own chat; epic workers it starts go through startWorkerForCard': [
    'session-pollers',
    'orchestrate-auto-start',
    'chat-digests-and-check-ins',
    'slack',
  ],
};

/** Whether the named function or method of a file calls `automaticWorkRefusal`. */
function callsTheGate(source: ts.SourceFile, name: string): boolean {
  let found = false;
  const callsIt = (node: ts.Node): boolean =>
    (ts.isCallExpression(node) && node.expression.getText(source) === 'automaticWorkRefusal') ||
    (ts.forEachChild(node, callsIt) ?? false);
  const visit = (node: ts.Node): void => {
    const named = ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);
    if (named && node.name?.getText(source) === name && callsIt(node)) found = true;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('jobs that start work on a project ask automaticWorkRefusal', () => {
  it('every job says whether it does', () => {
    const listed = [...Object.keys(ASKS_THE_PROJECT), ...Object.values(NEED_NOT_ASK).flat()];
    expect(
      listed.sort(),
      'A job that starts an agent or a deploy on a project with no person behind it must call ' +
        'automaticWorkRefusal (project-autonomy.ts) and go in ASKS_THE_PROJECT with the function ' +
        'that calls it. Any other job goes under its reason in NEED_NOT_ASK.',
    ).toEqual([...NAMES].sort());
  });

  it('and the ones that do, do', () => {
    const missing = Object.entries(ASKS_THE_PROJECT).flatMap(([job, starts]) =>
      starts
        .filter(([file, fn]) => !callsTheGate(parse(file), fn))
        .map(([file, fn]) => `${job}: ${file} ${fn}`),
    );
    expect(missing).toEqual([]);
  });

  it('notices a function that does not call it', () => {
    const source = ts.createSourceFile(
      'x.ts',
      `function asks(p) { if (automaticWorkRefusal(p, 'epic')) return; }
       // automaticWorkRefusal(p)
       function forgets(p) { start(p); }`,
      ts.ScriptTarget.Latest,
      true,
    );
    expect(callsTheGate(source, 'asks')).toBe(true);
    expect(callsTheGate(source, 'forgets')).toBe(false);
  });
});
