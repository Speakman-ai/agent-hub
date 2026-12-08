import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';

describe('api.getSecurityFindings', () => {
  let fetchSpy: any;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ findings: [], openCounts: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('asks only for dependency findings, which is all the Security page renders', async () => {
    await api.getSecurityFindings('agent-hub', undefined);
    expect(fetchSpy.mock.calls[0][0]).toContain(
      '/api/projects/agent-hub/security-audit/findings?category=dependency',
    );
  });

  it('keeps the status filter', async () => {
    await api.getSecurityFindings('agent-hub', 'open');
    expect(fetchSpy.mock.calls[0][0]).toContain(
      '/security-audit/findings?category=dependency&status=open',
    );
  });
});
