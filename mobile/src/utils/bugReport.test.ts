// @ts-nocheck
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { stripComments } from '@shared/sourceComments';

vi.mock('react-native-view-shot', () => ({
  captureScreen: vi.fn(async () => 'file:///tmp/screenshot.png'),
}));

const state = vi.hoisted(() => ({ authRecord: null as any }));
vi.mock('./auth', () => ({
  getAuthRecord: () => state.authRecord,
}));

const {
  submitBugReport,
  BUG_REPORT_PROJECT_ID,
  MAX_BUG_REPORT_ATTACHMENTS,
  appendScreenshotAttachment,
  defaultReporterEmail,
  resolveBugReportEndpoint,
} = await import('./bugReport');

// Configured endpoint the POST tests opt into. The default (unset env) is empty
// so a self-hosted build never phones home.
const ENDPOINT = 'https://hub.example.test/api/bug-reports';

let mockFetch: any;

beforeEach(() => {
  state.authRecord = null;
  process.env.EXPO_PUBLIC_BUG_REPORT_ENDPOINT = ENDPOINT;
  mockFetch = vi.fn().mockResolvedValue({
    ok: true,
    text: async () => JSON.stringify({ status: 'received', ticketId: 'tkt-1' }),
  });
  globalThis.fetch = mockFetch;
});

afterEach(() => {
  delete process.env.EXPO_PUBLIC_BUG_REPORT_ENDPOINT;
});

function lastFormData(): FormData {
  expect(mockFetch).toHaveBeenCalledTimes(1);
  return mockFetch.mock.calls[0][1].body;
}

describe('resolveBugReportEndpoint', () => {
  it('is empty (disabled) for unset / non-string values — no phone-home default', () => {
    // The test seam is a RAW value (not an env object) because the production
    // read is a literal `process.env.EXPO_PUBLIC_BUG_REPORT_ENDPOINT` that Metro
    // inlines — see the regression guard below.
    expect(resolveBugReportEndpoint('')).toBe('');
    expect(resolveBugReportEndpoint('   ')).toBe('');
    expect(resolveBugReportEndpoint(null)).toBe('');
    expect(resolveBugReportEndpoint(undefined as any)).not.toBeUndefined(); // resolves via default, never throws
  });

  it('normalizes the raw value (trim + strip trailing slashes)', () => {
    expect(resolveBugReportEndpoint(`${ENDPOINT}/`)).toBe(ENDPOINT);
    expect(resolveBugReportEndpoint(`  ${ENDPOINT}  `)).toBe(ENDPOINT);
  });

  it('defaults to the live EXPO_PUBLIC_BUG_REPORT_ENDPOINT when called with no arg', () => {
    // beforeEach sets process.env.EXPO_PUBLIC_BUG_REPORT_ENDPOINT = ENDPOINT.
    expect(resolveBugReportEndpoint()).toBe(ENDPOINT);
    delete process.env.EXPO_PUBLIC_BUG_REPORT_ENDPOINT;
    expect(resolveBugReportEndpoint()).toBe('');
  });

  // Regression guard for the Metro static-inlining contract: babel-preset-expo
  // rewrites EXPO_PUBLIC_* reads ONLY for a literal `process.env.EXPO_PUBLIC_X`
  // member access. Aliasing / destructuring / bracket access are NOT rewritten,
  // so a real Expo build would read `undefined` and silently disable bug
  // reporting. Vitest can't catch that (Node keeps a live process.env), so we
  // assert the source shape directly.
  it('reads the literal process.env member access so Metro inlines it', () => {
    const src = stripComments(
      'bugReport.ts',
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'bugReport.ts'), 'utf8'),
    );
    expect(src).toContain('process.env.EXPO_PUBLIC_BUG_REPORT_ENDPOINT');
    // No aliased / destructured / bracket forms that the transform won't rewrite.
    expect(src).not.toMatch(/=\s*process\.env\b(?!\.EXPO_PUBLIC_BUG_REPORT_ENDPOINT)/);
    expect(src).not.toMatch(/const\s*\{[^}]*EXPO_PUBLIC_BUG_REPORT_ENDPOINT/);
    expect(src).not.toMatch(/process\.env\[/);
    expect(src).not.toMatch(/env\?\.EXPO_PUBLIC_BUG_REPORT_ENDPOINT/);
  });
});

describe('mobile submitBugReport', () => {
  it('refuses to post when no intake endpoint is configured', async () => {
    delete process.env.EXPO_PUBLIC_BUG_REPORT_ENDPOINT;
    await expect(submitBugReport({ screenshotUri: '', title: 'valid title' })).rejects.toThrow(
      /not configured/i,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('posts to the configured intake endpoint', async () => {
    await submitBugReport({ screenshotUri: '', title: 'Endpoint check' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe(ENDPOINT);
  });

  it('posts the fixed project id and authenticated reporter email when available', async () => {
    state.authRecord = { user: { email: 'Reporter@Example.COM', username: 'legacy-user' } };

    await submitBugReport({
      screenshotUri: '',
      title: 'Mobile bug',
      description: 'Details',
      severity: 'high',
      currentProjectId: 'other-project',
      currentAgentId: 'agent-hub-dev',
    });

    const fd = lastFormData();
    expect(fd.get('title')).toBe('Mobile bug');
    expect(fd.get('severity')).toBe('high');
    expect(fd.get('currentProjectId')).toBe(BUG_REPORT_PROJECT_ID);
    expect(fd.get('currentAgentId')).toBe('agent-hub-dev');
    expect(fd.get('reporter_email')).toBe('reporter@example.com');
    expect(defaultReporterEmail()).toBe('reporter@example.com');
  });

  it('appends picked files as repeated attachment parts, capped at the intake limit', async () => {
    const append = vi.spyOn(FormData.prototype, 'append');
    const files = Array.from({ length: MAX_BUG_REPORT_ATTACHMENTS + 1 }, (_, i) => ({
      uri: `file:///tmp/f${i}.log`,
      name: `f${i}.log`,
    }));

    await submitBugReport({ screenshotUri: '', title: 'With files', attachments: files });

    const parts = append.mock.calls.filter(([name]) => name === 'attachment').map(([, v]) => v);
    append.mockRestore();
    expect(parts).toHaveLength(MAX_BUG_REPORT_ATTACHMENTS);
    expect(parts[0]).toEqual({
      uri: 'file:///tmp/f0.log',
      name: 'f0.log',
      type: 'application/octet-stream',
    });
  });

  it('falls back to username for legacy username-as-email auth records', async () => {
    state.authRecord = { user: { username: 'Legacy@Example.COM' } };

    await submitBugReport({ screenshotUri: '', title: 'Legacy email' });

    expect(lastFormData().get('reporter_email')).toBe('legacy@example.com');
    expect(defaultReporterEmail()).toBe('legacy@example.com');
  });

  it('does not send reporter_email when neither explicit nor cached email is valid', async () => {
    state.authRecord = { user: { email: null, username: 'legacy-user' } };

    await submitBugReport({ screenshotUri: '', title: 'No email' });

    expect(lastFormData().get('reporter_email')).toBeNull();
  });

  it('prefers an explicit reporterEmail over the cached user email', async () => {
    state.authRecord = { user: { username: 'cached@example.com' } };

    await submitBugReport({
      screenshotUri: '',
      title: 'Explicit email',
      reporterEmail: ' Explicit@Example.COM ',
    });

    expect(lastFormData().get('reporter_email')).toBe('explicit@example.com');
  });
});

describe('appendScreenshotAttachment', () => {
  it('numbers extra screenshots after the primary and keeps other files', () => {
    const pdf = { uri: 'file:///spec.pdf', name: 'spec.pdf', type: 'application/pdf' };
    let files = appendScreenshotAttachment([pdf], 'file:///a.png');
    files = appendScreenshotAttachment(files, 'file:///b.png');
    expect(files.map((f) => f.name)).toEqual(['spec.pdf', 'screenshot-2.png', 'screenshot-3.png']);
    expect(files[1]).toEqual({ uri: 'file:///a.png', name: 'screenshot-2.png', type: 'image/png' });
  });

  it('does not exceed the attachment cap', () => {
    const full = Array.from({ length: MAX_BUG_REPORT_ATTACHMENTS }, (_, i) => ({
      uri: `file:///${i}`,
      name: `f${i}.txt`,
    }));
    expect(appendScreenshotAttachment(full, 'file:///x.png')).toBe(full);
  });
});
