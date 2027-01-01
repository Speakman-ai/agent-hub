import { describe, it, expect } from 'vitest';
import {
  canFixWithAgent,
  categoryRunState,
  cloudNeedsInfraProfile,
  cloudResourceRegion,
  controlChips,
  filterFindingsByTab,
  isSecurityScanEvent,
  openCountsByTab,
  parseFindingDescription,
  runStatusText,
  scanCategoriesForTab,
  triageVerdict,
  runSummaryLabel,
  notEvaluatedLabel,
  scanNowControl,
  tabShowsAiTriage,
  tabShowsDependencyRescan,
  tabShowsFixActions,
  fixCategoriesForTab,
  autofixControl,
  fixAllMessage,
  fixWithAgentMessage,
  findingStateNote,
  findingStatusLabel,
  fixFailureText,
  fixScanLines,
  buildSecurityCategoryPatch,
  buildSecurityAiTriagePatch,
  readSecurityAiTriage,
  withCategoryEnabled,
  SECURITY_EMPTY_HINT,
  SECURITY_TABS,
  SECURITY_CATEGORIES,
  findingPage,
  securityCategories,
  securityTabs,
} from './securityScanner';

const sev = (o: Record<string, number> = {}) => ({
  critical: 0,
  high: 0,
  medium: 0,
  low: 0,
  unknown: 0,
  ...o,
});

function run(o: Record<string, unknown> = {}) {
  return {
    id: 'r1',
    category: 'secret',
    scanner: 'gitleaks',
    status: 'succeeded',
    started_at: 1000,
    finished_at: 2000,
    finding_count: 0,
    tool_version: '8.21.2',
    error: null,
    unavailable_reason: null,
    not_evaluated: [],
    ...o,
  };
}

function runsWith(categories: Record<string, any>, extra: Record<string, unknown> = {}): any {
  return {
    inProgress: null,
    categories,
    tools: [
      {
        engine: 'gitleaks',
        categories: ['secret'],
        available: true,
        version: '8.21.2',
        reason: null,
      },
      {
        engine: 'opengrep',
        categories: ['code'],
        available: false,
        version: null,
        reason: 'opengrep not installed',
      },
      { engine: 'aws', categories: ['cloud'], available: true, version: null, reason: null },
    ],
    ...extra,
  };
}

describe('filterFindingsByTab', () => {
  const list = [
    { id: 'd', category: 'dependency' },
    { id: 's', category: 'secret' },
    { id: 'c', category: 'code' },
    { id: 'legacy' },
  ];
  it('keeps everything on All and one category elsewhere', () => {
    expect(filterFindingsByTab(list, 'all').map((f) => f.id)).toEqual(['d', 's', 'c', 'legacy']);
    expect(filterFindingsByTab(list, 'secret').map((f) => f.id)).toEqual(['s']);
  });
  it('treats a row with no category as a dependency', () => {
    expect(filterFindingsByTab(list, 'dependency').map((f) => f.id)).toEqual(['d', 'legacy']);
  });
});

describe('openCountsByTab', () => {
  it('reads countsByCategory and sums them into All', () => {
    const counts = openCountsByTab({
      countsByCategory: {
        dependency: sev({ high: 2 }),
        secret: sev({ critical: 1 }),
        code: sev({ high: 1, low: 3 }),
        iac: sev(),
        cloud: sev({ medium: 4 }),
      },
    });
    expect(counts.secret.critical).toBe(1);
    expect(counts.all).toEqual(sev({ critical: 1, high: 3, medium: 4, low: 3 }));
  });
  it('falls back to the dependency openCounts when countsByCategory is missing', () => {
    const counts = openCountsByTab({ openCounts: sev({ critical: 2 }) });
    expect(counts.dependency.critical).toBe(2);
    expect(counts.all.critical).toBe(2);
    expect(counts.code).toEqual(sev());
  });
  it('is all zeros for no response', () => {
    expect(openCountsByTab(null).all).toEqual(sev());
  });
});

describe('categoryRunState', () => {
  it('is not installed for iac only when every iac engine is missing', () => {
    const tool = (engine: string, available: boolean) => ({
      engine,
      categories: engine === 'opengrep' ? ['code', 'iac'] : ['iac'],
      available,
      version: null,
      reason: available ? null : `${engine} not installed`,
    });
    const iacRuns = (tools: any[]) => ({
      inProgress: null,
      categories: {
        iac: {
          enabled: true,
          latest: [
            run({ category: 'iac', scanner: 'trivy' }),
            run({
              category: 'iac',
              scanner: 'zizmor',
              status: 'unavailable',
              tool_version: null,
              unavailable_reason: 'zizmor not installed',
            }),
          ],
        },
      },
      tools,
    });
    const someMissing = categoryRunState(
      iacRuns([tool('trivy', true), tool('zizmor', false), tool('opengrep', true)]),
      'iac',
    );
    expect(someMissing.status).toBe('partial');
    expect(someMissing.missingEngines).toEqual(['zizmor not installed']);
    expect(someMissing.errors).toEqual([]);
    expect(runStatusText(someMissing)).toBe('Some scanners not installed on this Hub');
    expect(runSummaryLabel(someMissing, () => 'now')).toBe('partly scanned');

    // zizmor ran fine last time but is gone now: the current tool list wins.
    const gone = iacRuns([tool('trivy', true), tool('zizmor', false), tool('opengrep', true)]);
    gone.categories.iac.latest[1] = run({ category: 'iac', scanner: 'zizmor' });
    expect(categoryRunState(gone, 'iac')).toMatchObject({
      status: 'partial',
      missingEngines: ['zizmor not installed'],
    });

    // Every engine present: no missing engines, plain success.
    const allThere = iacRuns([tool('trivy', true), tool('zizmor', true), tool('opengrep', true)]);
    allThere.categories.iac.latest[1] = run({ category: 'iac', scanner: 'zizmor' });
    expect(categoryRunState(allThere, 'iac')).toMatchObject({
      status: 'succeeded',
      missingEngines: [],
    });

    const allMissing = categoryRunState(
      iacRuns([tool('opengrep', false), tool('trivy', false), tool('zizmor', false)]),
      'iac',
    );
    expect(allMissing.status).toBe('unavailable');
    expect(allMissing.unavailableReason).toBe(
      'opengrep not installed; trivy not installed; zizmor not installed',
    );
    expect(runStatusText(allMissing)).toBe('Scanner not installed on this Hub');
    expect(allMissing.missingEngines).toEqual([]);
  });

  it('reports last run, tool version and success', () => {
    const state = categoryRunState(
      runsWith({ secret: { enabled: true, latest: [run()] } }),
      'secret',
    );
    expect(state).toMatchObject({
      status: 'succeeded',
      lastRunAt: 2000,
      toolVersions: ['8.21.2'],
      enabled: true,
    });
    expect(runStatusText(state)).toBe('Last scan succeeded');
  });

  it('maps an unavailable run to the plain not installed state with its reason', () => {
    const state = categoryRunState(
      runsWith({
        code: {
          enabled: true,
          latest: [
            run({
              category: 'code',
              scanner: 'opengrep',
              status: 'unavailable',
              tool_version: null,
              unavailable_reason: 'opengrep not installed',
            }),
          ],
        },
      }),
      'code',
    );
    expect(state.status).toBe('unavailable');
    expect(state.unavailableReason).toBe('opengrep not installed');
    expect(runStatusText(state)).toBe('Scanner not installed on this Hub');
  });

  it('is unavailable before any run when the engine is missing', () => {
    const state = categoryRunState(runsWith({ code: { enabled: true, latest: [] } }), 'code');
    expect(state.status).toBe('unavailable');
    expect(state.unavailableReason).toBe('opengrep not installed');
  });

  it('reports a scanner removed after a successful run as unavailable, keeping the run time', () => {
    const state = categoryRunState(
      runsWith({
        code: {
          enabled: true,
          latest: [run({ category: 'code', scanner: 'opengrep', tool_version: '1.6.0' })],
        },
      }),
      'code',
    );
    expect(state.status).toBe('unavailable');
    expect(state.unavailableReason).toBe('opengrep not installed');
    expect(state.lastRunAt).toBe(2000);
    expect(runStatusText(state)).toBe('Scanner not installed on this Hub');
  });

  it('is never-scanned when the engine is installed but has no run', () => {
    expect(categoryRunState(runsWith({ secret: { latest: [] } }), 'secret').status).toBe('never');
  });

  it('shows the error of a failed scan', () => {
    const state = categoryRunState(
      runsWith({
        iac: { latest: [run({ category: 'iac', status: 'failed', error: 'timed out' })] },
      }),
      'iac',
    );
    expect(state.status).toBe('failed');
    expect(runStatusText(state)).toBe('Scan failed: timed out');
  });

  it('is partial when one scanner of a category failed and another succeeded', () => {
    const state = categoryRunState(
      runsWith({
        secret: {
          latest: [
            run(),
            run({
              scanner: 'gitleaks-repo-rules',
              status: 'failed',
              error: 'bad toml',
              finished_at: 3000,
            }),
          ],
        },
      }),
      'secret',
    );
    expect(state.status).toBe('partial');
    expect(state.lastRunAt).toBe(3000);
    expect(state.errors).toEqual(['gitleaks-repo-rules: bad toml']);
  });

  it('collects checks that were not evaluated', () => {
    const state = categoryRunState(
      runsWith({
        cloud: {
          latest: [
            run({
              category: 'cloud',
              scanner: 'aws',
              not_evaluated: [{ ruleId: 'aws.s3.public', reason: 'missing s3:GetBucketPolicy' }],
            }),
          ],
        },
      }),
      'cloud',
    );
    expect(state.notEvaluated).toEqual([
      { ruleId: 'aws.s3.public', reason: 'missing s3:GetBucketPolicy' },
    ]);
  });

  it('is running while the in-progress scan covers the category', () => {
    const runs = runsWith(
      { secret: { latest: [run()] } },
      { inProgress: { runGroupId: 'g', startedAt: 1, trigger: 'manual', categories: ['secret'] } },
    );
    expect(categoryRunState(runs, 'secret').status).toBe('running');
    expect(categoryRunState(runs, 'iac').status).toBe('never');
  });

  it('does not report a category the server left out as enabled', () => {
    expect(categoryRunState(runsWith({}), 'code').enabled).toBe(false);
    expect(categoryRunState(null, 'code').enabled).toBe(false);
  });

  it('reads the enabled flag', () => {
    expect(
      categoryRunState(runsWith({ cloud: { enabled: false, latest: [] } }), 'cloud').enabled,
    ).toBe(false);
  });
});

describe('cloudNeedsInfraProfile', () => {
  it('is true only when the aws engine is reported unavailable', () => {
    expect(cloudNeedsInfraProfile(runsWith({}))).toBe(false);
    const noProfile = runsWith({});
    noProfile.tools[2] = { ...noProfile.tools[2], available: false, reason: 'no AWS profile' };
    expect(cloudNeedsInfraProfile(noProfile)).toBe(true);
    expect(cloudNeedsInfraProfile(null)).toBe(false);
  });
});

describe('scanCategoriesForTab', () => {
  it('scans the tab category, or every enabled category on All', () => {
    const runs = runsWith({
      dependency: { enabled: true },
      secret: { enabled: true },
      code: { enabled: false },
      iac: { enabled: true },
      cloud: { enabled: false },
    });
    expect(scanCategoriesForTab('code', runs)).toEqual(['code']);
    expect(scanCategoriesForTab('all', runs)).toEqual(['dependency', 'secret', 'iac']);
  });
});

describe('scanCategoriesForTab with every category off', () => {
  it('returns nothing instead of falling back to all categories', () => {
    const off = { enabled: false };
    const runs = runsWith({ dependency: off, secret: off, code: off, iac: off, cloud: off });
    expect(scanCategoriesForTab('all', runs)).toEqual([]);
    expect(scanCategoriesForTab('code', runs)).toEqual(['code']);
  });

  it('returns nothing on All when the settings are not loaded', () => {
    expect(scanCategoriesForTab('all', null)).toEqual([]);
    expect(scanCategoriesForTab('all', { tools: [] })).toEqual([]);
  });
});

describe('parseFindingDescription', () => {
  it('splits the fix hint and CWE ids out of a SAST description', () => {
    expect(
      parseFindingDescription(
        'User input reaches a SQL query (CWE-89: SQL Injection) Fix: use bound parameters.',
      ),
    ).toEqual({
      summary: 'User input reaches a SQL query (CWE-89: SQL Injection)',
      fixHint: 'use bound parameters.',
      cwes: ['CWE-89'],
    });
  });
  it('returns the whole text when there is no hint', () => {
    expect(parseFindingDescription('AWS access key')).toEqual({
      summary: 'AWS access key',
      fixHint: null,
      cwes: [],
    });
  });
});

describe('controlChips', () => {
  it('labels SOC 2 and CIS ids', () => {
    expect(controlChips(['SOC2-CC6.1', 'CIS-AWS-1.14', 'NIST-x', 3])).toEqual([
      { id: 'SOC2-CC6.1', framework: 'SOC 2', label: 'SOC 2 CC6.1' },
      { id: 'CIS-AWS-1.14', framework: 'CIS', label: 'CIS AWS 1.14' },
      { id: 'NIST-x', framework: 'Other', label: 'NIST-x' },
    ]);
  });
});

describe('cloudResourceRegion', () => {
  it('reads the region from an ARN or an account/region resource', () => {
    expect(cloudResourceRegion('arn:aws:rds:us-east-1:123:db:prod')).toBe('us-east-1');
    expect(cloudResourceRegion('arn:aws:s3:::bucket')).toBeNull();
    expect(cloudResourceRegion('123456789012/eu-west-2')).toBe('eu-west-2');
    expect(cloudResourceRegion(null)).toBeNull();
  });
});

describe('triageVerdict / canFixWithAgent / isSecurityScanEvent', () => {
  it('labels known verdicts', () => {
    expect(triageVerdict({ verdict: 'likely_false_positive' })).toEqual({
      label: 'Likely false positive',
      tone: 'success',
    });
    expect(triageVerdict({ verdict: 'likely_real' })?.tone).toBe('danger');
    expect(triageVerdict({ verdict: 'needs_review' })?.tone).toBe('warning');
    expect(triageVerdict({ verdict: 'other' })).toEqual({ label: 'other', tone: 'neutral' });
    expect(triageVerdict(null)).toBeNull();
  });
  it('offers Fix with agent for open repo findings only', () => {
    expect(canFixWithAgent({ category: 'code', status: 'open' })).toBe(true);
    expect(canFixWithAgent({ category: 'cloud', status: 'open' })).toBe(false);
    expect(canFixWithAgent({ category: 'secret', status: 'dismissed' })).toBe(false);
  });
  it('matches scan events for the project', () => {
    expect(isSecurityScanEvent({ type: 'security_scan_update', projectId: 'p' }, 'p')).toBe(true);
    expect(isSecurityScanEvent({ type: 'security_scan_update', projectId: 'q' }, 'p')).toBe(false);
    expect(isSecurityScanEvent({ type: 'kanban_update', projectId: 'p' }, 'p')).toBe(false);
  });
});

describe('runSummaryLabel / notEvaluatedLabel', () => {
  const base = categoryRunState(null, 'code');
  const fmt = () => '5m ago';
  it('names the state shortly for the All summary', () => {
    expect(runSummaryLabel({ ...base, status: 'running' }, fmt)).toBe('scanning');
    expect(runSummaryLabel({ ...base, status: 'unavailable' }, fmt)).toBe('unavailable');
    expect(runSummaryLabel({ ...base, status: 'partial', errors: ['x'] }, fmt)).toBe('failed');
    expect(runSummaryLabel({ ...base, status: 'failed' }, fmt)).toBe('failed');
    expect(runSummaryLabel({ ...base, status: 'never' }, fmt)).toBe('not scanned');
    expect(runSummaryLabel({ ...base, status: 'succeeded', lastRunAt: 1 }, fmt)).toBe('5m ago');
  });
  it('pluralizes checks', () => {
    expect(notEvaluatedLabel(1)).toBe('1 check not evaluated');
    expect(notEvaluatedLabel(3)).toBe('3 checks not evaluated');
  });
});

describe('scanNowControl', () => {
  const runs = {
    categories: {
      dependency: { enabled: true, latest: [] },
      secret: { enabled: false, latest: [] },
      code: { enabled: true, latest: [] },
      iac: { enabled: true, latest: [] },
      cloud: { enabled: true, latest: [] },
    },
    tools: [{ name: 'aws', categories: ['cloud'], available: false, reason: 'No profile' }],
  };
  it('waits for settings on All', () => {
    const c = scanNowControl('all', null);
    expect(c).toMatchObject({ settingsUnknown: true, blocked: true, categories: [] });
    expect(c.hint).toMatch(/not loaded/);
  });
  it('sends enabled categories on All', () => {
    const c = scanNowControl('all', runs);
    expect(c.blocked).toBe(false);
    expect(c.categories).toEqual(['dependency', 'code', 'iac', 'cloud']);
    expect(c.label).toBe('Scan now');
  });
  it('blocks All with nothing enabled', () => {
    const off = withCategoryEnabled(
      withCategoryEnabled(
        withCategoryEnabled(withCategoryEnabled(runs, 'dependency', false), 'code', false),
        'iac',
        false,
      ),
      'cloud',
      false,
    );
    expect(scanNowControl('all', off)).toMatchObject({ noEnabledCategories: true, blocked: true });
  });
  it('blocks Cloud without an infra profile, but not other tabs', () => {
    expect(scanNowControl('cloud', runs)).toMatchObject({
      blocked: true,
      cloudMissingProfile: true,
    });
    expect(scanNowControl('code', runs)).toMatchObject({
      blocked: false,
      categories: ['code'],
      label: 'Scan Code',
      hint: 'Scan Code now',
    });
  });
});

describe('tab rules and copy', () => {
  it('shows AI triage, fix actions and the dependency rescan on the right tabs', () => {
    expect(SECURITY_TABS.filter((t) => tabShowsAiTriage(t.key)).map((t) => t.key)).toEqual([
      'all',
      'secret',
      'code',
      'iac',
    ]);
    expect(SECURITY_TABS.filter((t) => tabShowsDependencyRescan(t.key)).map((t) => t.key)).toEqual([
      'all',
      'dependency',
    ]);
    expect(SECURITY_TABS.filter((t) => tabShowsFixActions(t.key)).map((t) => t.key)).toEqual([
      'all',
      'dependency',
      'secret',
      'code',
      'iac',
    ]);
  });
  it('fixes the open tab, or every category but cloud on All', () => {
    expect(fixCategoriesForTab('all')).toEqual(['dependency', 'secret', 'code', 'iac']);
    expect(fixCategoriesForTab('iac')).toEqual(['iac']);
    expect(fixCategoriesForTab('cloud')).toEqual([]);
  });
  it('autofixes the enabled fixable categories on All and waits for the settings', () => {
    const runs = {
      categories: {
        dependency: { enabled: true },
        secret: { enabled: false },
        code: { enabled: true },
        iac: { enabled: true },
        cloud: { enabled: true },
      },
    };
    expect(autofixControl('all', runs)).toMatchObject({
      categories: ['dependency', 'code', 'iac'],
      blocked: false,
    });
    expect(autofixControl('secret', runs)).toMatchObject({
      categories: ['secret'],
      blocked: false,
    });
    expect(autofixControl('all', null).blocked).toBe(true);
    expect(autofixControl('all', { categories: { cloud: { enabled: true } } }).blocked).toBe(true);
    expect(autofixControl('cloud', runs).blocked).toBe(true);
  });
  it('words a Fix all answer per category', () => {
    expect(
      fixAllMessage(
        {
          sessions: [
            { category: 'dependency', findingCount: 1, omittedCount: 0, reused: false },
            { category: 'iac', findingCount: 100, omittedCount: 7, reused: false },
            { category: 'code', findingCount: 3, omittedCount: 0, reused: true },
          ],
          skipped: [],
        },
        'high',
      ),
    ).toEqual({
      text: 'Started 2 sessions to resolve 1 high+ dependency, 100 high+ IaC findings. 7 more left for the next Fix all. A fix session is already running for Code.',
      tone: 'success',
    });
    expect(fixAllMessage({ sessions: [], skipped: [] }, null)).toEqual({
      text: 'No findings to resolve.',
      tone: 'info',
    });
    expect(
      fixAllMessage({ sessions: [], skipped: [{ category: 'secret', error: 'No agent' }] }, null),
    ).toEqual({ text: 'Secrets not started: No agent', tone: 'error' });
  });
  it('has an empty hint for every tab without dashes', () => {
    for (const t of SECURITY_TABS) {
      expect(SECURITY_EMPTY_HINT[t.key]).toBeTruthy();
      expect(SECURITY_EMPTY_HINT[t.key]).not.toMatch(/[\u2013\u2014]/);
    }
  });
  it('words the fix result', () => {
    expect(fixWithAgentMessage({ reused: true })).toMatch(/already running/);
    expect(fixWithAgentMessage({ sessionId: 's' })).toMatch(/Started/);
  });
});

describe('project setting patches', () => {
  it('builds the category and AI triage patches', () => {
    expect(buildSecurityCategoryPatch('iac', true)).toEqual({ categories: { iac: true } });
    expect(buildSecurityAiTriagePatch(false)).toEqual({ aiTriage: false });
    expect(readSecurityAiTriage(null)).toBe(false);
    expect(readSecurityAiTriage({ securityScan: { aiTriage: true } })).toBe(true);
  });
  it('flips enabled without touching other categories or unknown ones', () => {
    const runs = { categories: { code: { enabled: true, latest: [] }, iac: { enabled: true } } };
    const next = withCategoryEnabled(runs, 'code', false);
    expect(next.categories.code.enabled).toBe(false);
    expect(next.categories.iac).toBe(runs.categories.iac);
    expect(runs.categories.code.enabled).toBe(true);
    expect(withCategoryEnabled(runs, 'cloud', false)).toBe(runs);
    expect(withCategoryEnabled(null, 'cloud', false)).toBeNull();
  });
});

describe('fixFailureText', () => {
  it('appends the cloud guidance from a 409 body', () => {
    const err = Object.assign(new Error('Cloud findings are fixed in AWS'), {
      body: { guidance: 'Enable MFA on the root user.' },
    });
    expect(fixFailureText(err)).toBe(
      'Cloud findings are fixed in AWS\n\nEnable MFA on the root user.',
    );
    expect(fixFailureText(new Error('nope'))).toBe('nope');
    expect(fixFailureText(null)).toBe('Failed to start a fix session');
  });
});

describe('the Live site category', () => {
  const runs = (categories: string[]) => ({
    categories: Object.fromEntries(categories.map((c) => [c, { enabled: true, latest: [] }])),
  });
  const ordinary = ['dependency', 'secret', 'code', 'iac', 'cloud'];

  it('is shown only where the server reports it', () => {
    for (const none of [runs(ordinary), null, undefined, {}]) {
      expect(securityTabs(none)).toEqual(SECURITY_TABS);
      expect(securityCategories(none)).toEqual(SECURITY_CATEGORIES);
    }
    const live = runs([...ordinary, 'live_site']);
    expect(securityTabs(live).at(-1)).toEqual({ key: 'live_site', label: 'Live site' });
    expect(scanCategoriesForTab('all', live)).toContain('live_site');
    expect(scanCategoriesForTab('all', runs(ordinary))).not.toContain('live_site');
  });

  it('counts with the others under All', () => {
    const counts = { critical: 1, high: 0, medium: 2, low: 0, unknown: 0 };
    const byTab = openCountsByTab({ countsByCategory: { code: counts, live_site: counts } });
    expect(byTab.live_site).toEqual(counts);
    expect(byTab.all.critical).toBe(2);
    expect(openCountsByTab({ countsByCategory: { code: counts } })).not.toHaveProperty('live_site');
  });

  it('offers a fix except for the certificate, which Agent Hub manages', () => {
    const finding = { category: 'live_site', status: 'open', resource: 'https://a.example/' };
    expect(canFixWithAgent({ ...finding, rule_id: 'hsts-missing' })).toBe(true);
    expect(canFixWithAgent({ ...finding, rule_id: 'tls-certificate-expiring' })).toBe(false);
    expect(findingPage(finding)).toBe('https://a.example/');
    expect(findingPage({ ...finding, category: 'cloud' })).toBeNull();
  });
});

describe('the state of a finding of a self-running project', () => {
  const tracked = (tracking: object, status = 'open') => ({
    ...{ category: 'live_site', status, rule_id: 'data-without-sign-in' },
    tracking: { scanStatus: 'open', fixLive: null, text: null, scans: [], ...tracking },
  });

  it('has a label of its own while a fix is not confirmed', () => {
    const unverified = { state: 'fix_unverified' };
    expect(findingStatusLabel(tracked({ ...unverified, fixLive: true }))).toBe(
      'Fix live, not confirmed by a scan',
    );
    expect(findingStatusLabel(tracked({ ...unverified, fixLive: false }))).toBe(
      'Fix merged, not confirmed by a scan',
    );
    expect(findingStatusLabel(tracked({ state: 'fix_in_progress' }))).toBe('Open, fix in progress');
    expect(findingStatusLabel(tracked({ state: 'fixed' }, 'fixed'))).toBe('Fixed');
  });

  it('leaves the labels of other projects as they are', () => {
    expect(['open', 'fixed', 'dismissed'].map((status) => findingStatusLabel({ status }))).toEqual([
      ...['Open', 'Fixed', 'Dismissed'],
    ]);
    expect(fixScanLines({ status: 'open' })).toEqual([]);
    expect(findingStateNote({ status: 'open' })).toBeNull();
  });

  it('says what each scan saw, and of which version', () => {
    const scan = { at: 1, commit: 'abcdef0123', deploymentId: 'd1234567890', hasFix: false };
    const scans = [
      { ...scan, result: 'rule_skipped', hasFix: true },
      { ...scan, result: 'not_found' },
      { ...scan, result: 'failed', commit: null, hasFix: null },
    ];
    const lines = fixScanLines(tracked({ state: 'fix_unverified', scans })).map((l) => l.text);
    expect(lines).toEqual([
      'Scan of commit abcdef0 (deployment d1234567), with the fix: could not run this check',
      'Scan of commit abcdef0 (deployment d1234567), without the fix: did not find it',
      'Scan of a version that is not known: failed',
    ]);
  });

  it('offers no fix when no scan finds it any more', () => {
    const state = 'fix_unverified';
    expect(canFixWithAgent(tracked({ state, scanStatus: 'fixed' }))).toBe(false);
    expect(canFixWithAgent(tracked({ state, scanStatus: 'open' }))).toBe(true);
  });
});
