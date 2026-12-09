import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const { listMock } = vi.hoisted(() => ({ listMock: vi.fn() }));
vi.mock('../../utils/api', () => ({ api: { listSecurityFindings: listMock } }));

import { SecretsAllowlistPanel } from './SecretsAllowlistPanel';

const project = (secretsAllowlist?: unknown) => ({
  id: 'p1',
  securityScan: secretsAllowlist ? { secretsAllowlist } : {},
});

beforeEach(() => {
  listMock.mockReset().mockResolvedValue({ findings: [] });
});

describe('SecretsAllowlistPanel', () => {
  it('shows Off by default and saves a valid draft', async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    render(
      <SecretsAllowlistPanel
        projectId="p1"
        project={project()}
        refreshKey={1}
        saving={false}
        onSave={onSave}
      />,
    );
    expect(screen.getByTestId('security-secrets-allowlist-status').textContent).toBe('Off');
    const save = screen.getByTestId('security-secrets-allowlist-save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('security-secrets-allowlist-paths'), {
      target: { value: '^docs/\n' },
    });
    fireEvent.click(screen.getByTestId('security-secrets-allowlist-repo'));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledWith({ useRepoAllowlist: true, paths: ['^docs/'] });
  });

  it('blocks saving a pattern that matches everything', () => {
    render(
      <SecretsAllowlistPanel
        projectId="p1"
        project={project()}
        refreshKey={1}
        saving={false}
        onSave={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByTestId('security-secrets-allowlist-paths'), {
      target: { value: '.*' },
    });
    expect(screen.getByTestId('security-secrets-allowlist-error').textContent).toBe(
      'Line 1: would match every file',
    );
    expect(
      (screen.getByTestId('security-secrets-allowlist-save') as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('shows how many findings each saved entry suppresses', async () => {
    listMock.mockResolvedValue({
      findings: [
        {
          status: 'dismissed',
          dismissed_by: 'allowlist',
          dismiss_reason: 'allowlisted: path ^docs/',
        },
        {
          status: 'dismissed',
          dismissed_by: 'allowlist',
          dismiss_reason: 'allowlisted: path ^docs/',
        },
        {
          status: 'dismissed',
          dismissed_by: 'allowlist',
          dismiss_reason: 'allowlisted: repo .gitleaks.toml path 0123456789',
        },
      ],
    });
    render(
      <SecretsAllowlistPanel
        projectId="p1"
        project={project({ useRepoAllowlist: true, paths: ['^docs/'] })}
        refreshKey={1}
        saving={false}
        onSave={vi.fn()}
      />,
    );
    expect(screen.getByTestId('security-secrets-allowlist-status').textContent).toBe('Active');
    expect(listMock).toHaveBeenCalledWith('p1', 'dismissed');
    await waitFor(() =>
      expect(screen.getByTestId('security-secrets-allowlist-count').textContent).toBe(
        '^docs/ 2 suppressed',
      ),
    );
    expect(screen.getByTestId('security-secrets-allowlist-repo-count').textContent).toBe(
      '1 suppressed',
    );
  });
});
