import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SOURCES, SOURCES_SHOWN, SOURCES_UNKNOWN } from '@shared/test/projectAcquisition';
import { SOURCES_COPY, sourcePeriod } from '@shared/utils/projectAcquisition';

const api = vi.hoisted(() => ({ getProjectAcquisition: vi.fn() }));
vi.mock('../utils/api', () => ({ api }));

import ProjectSourcesPage from './ProjectSourcesPage';

const shop = { id: 'p1', name: 'Shop', autonomy: { enabled: true } };
const rows = (part: string) => {
  const within_ = within(screen.getByTestId(part));
  return [...within_.getAllByTestId('sources-row'), within_.getByTestId('sources-total')].map(
    (row) => [...row.children].map((cell) => cell.childNodes[0]!.textContent),
  );
};

beforeEach(() => {
  api.getProjectAcquisition.mockReset().mockResolvedValue(SOURCES);
});

describe('ProjectSourcesPage', () => {
  it('shows visits, sign-ups and conversion per source, for the period and each day', async () => {
    render(<ProjectSourcesPage project={shop} />);
    await screen.findByTestId('sources-period');
    for (const [part, shown] of Object.entries(SOURCES_SHOWN)) expect(rows(part)).toEqual(shown);
    expect(screen.getByTestId('sources-status')).toHaveTextContent(
      'Counted until 2026-12-28 10:05 UTC. Sign-up page: /sign-up',
    );
    expect(screen.getByTestId('sources-landing')).toHaveTextContent('Other pages1');
    for (const text of SOURCES_COPY.about) expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('asks for the last 30 days, and for another period when chosen', async () => {
    render(<ProjectSourcesPage project={shop} />);
    await screen.findByTestId('sources-period');
    expect(api.getProjectAcquisition).toHaveBeenLastCalledWith('p1', sourcePeriod(30));
    fireEvent.click(screen.getByText('7 days'));
    await vi.waitFor(() =>
      expect(api.getProjectAcquisition).toHaveBeenLastCalledWith('p1', sourcePeriod(7)),
    );
  });

  it('says unknown, not zero, without a sign-up page', async () => {
    api.getProjectAcquisition.mockResolvedValue(SOURCES_UNKNOWN);
    render(<ProjectSourcesPage project={shop} />);
    await screen.findByTestId('sources-period');
    expect(rows('sources-period')[0]).toEqual(['Direct', '2', 'Unknown', 'Unknown']);
    expect(screen.getByTestId('sources-status')).toHaveTextContent('No feature is marked.');
  });

  it('shows and loads nothing for a project created without the option', () => {
    const { container } = render(<ProjectSourcesPage project={{ id: 'plain', name: 'Plain' }} />);
    expect(container).toBeEmptyDOMElement();
    expect(api.getProjectAcquisition).not.toHaveBeenCalled();
  });

  it('says when it could not load, and tries again', async () => {
    api.getProjectAcquisition.mockRejectedValueOnce(new Error('down'));
    render(<ProjectSourcesPage project={shop} />);
    await screen.findByTestId('sources-failed');
    fireEvent.click(screen.getByText('Try again'));
    await screen.findByTestId('sources-period');
  });
});
