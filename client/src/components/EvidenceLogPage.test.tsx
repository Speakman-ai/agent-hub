import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVIDENCE, EVIDENCE_NOW, EVIDENCE_SHOWN } from '@shared/test/securityEvidence';

const api = vi.hoisted(() => ({
  getEvidenceLog: vi.fn(),
  saveEvidenceRetention: vi.fn(),
  exportEvidenceLog: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import EvidenceLogPage from './EvidenceLogPage';
import { projectIdFromRoute } from '../utils/routeProject';

const shop = { id: 'p1', name: 'Shop', autonomy: { enabled: true } };

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(EVIDENCE_NOW);
  api.getEvidenceLog.mockReset().mockImplementation(async (_id, { from, to }) => ({
    ...EVIDENCE,
    periodStart: `${from}T00:00:00.000Z`,
    periodEnd: `${to}T00:00:00.000Z`,
  }));
  api.saveEvidenceRetention.mockReset().mockResolvedValue({});
  api.exportEvidenceLog.mockReset().mockResolvedValue(new Blob(['x']));
});
afterEach(() => vi.restoreAllMocks());

describe('EvidenceLogPage', () => {
  it('shows each entry of this week, and no way to change one', async () => {
    render(<EvidenceLogPage project={shop} />);
    const entries = await screen.findAllByTestId('evidence-entry');
    expect(api.getEvidenceLog).toHaveBeenCalledWith('p1', { from: '2026-12-28', to: '2027-01-04' });
    EVIDENCE_SHOWN.forEach((words, i) => {
      for (const shown of words) expect(entries[i]).toHaveTextContent(shown);
    });
    expect(entries[0]!.querySelector('button, input')).toBeNull();
    expect(screen.getByTestId('evidence-retention-note')).toHaveTextContent('kept for 1 year');
    expect(projectIdFromRoute('evidence:p1')).toBe('p1');
  });

  it('asks for the week before, and exports the one shown', async () => {
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL() {} }),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<EvidenceLogPage project={shop} />);
    await screen.findAllByTestId('evidence-entry');
    fireEvent.click(screen.getByTestId('evidence-previous'));
    const before = { from: '2026-12-21', to: '2026-12-28' };
    await waitFor(() => expect(api.getEvidenceLog).toHaveBeenLastCalledWith('p1', before));
    await waitFor(() => expect(screen.getByTestId('evidence-export-csv')).toBeEnabled());
    fireEvent.click(screen.getByTestId('evidence-export-csv'));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(api.exportEvidenceLog).toHaveBeenCalledWith('p1', before, 'csv');
  });

  it('asks before it keeps entries for less time', async () => {
    api.getEvidenceLog.mockResolvedValue({ ...EVIDENCE, retentionDays: 730 });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<EvidenceLogPage project={shop} />);
    const select = await screen.findByTestId('evidence-retention');
    fireEvent.change(select, { target: { value: '365' } });
    expect(confirm).toHaveBeenCalled();
    expect(api.saveEvidenceRetention).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: '1095' } });
    await waitFor(() => expect(api.saveEvidenceRetention).toHaveBeenCalledWith('p1', 1095));
  });

  it('says who may open it', async () => {
    api.getEvidenceLog.mockRejectedValue(Object.assign(new Error('no'), { status: 403 }));
    render(<EvidenceLogPage project={shop} />);
    expect(await screen.findByTestId('evidence-problem')).toHaveTextContent('Admin or Owner');
  });

  it('is nothing on a project created without the option, and asks for nothing', () => {
    const { container } = render(<EvidenceLogPage project={{ id: 'p2', name: 'Ordinary' }} />);
    expect(container).toBeEmptyDOMElement();
    expect(api.getEvidenceLog).not.toHaveBeenCalled();
  });
});
