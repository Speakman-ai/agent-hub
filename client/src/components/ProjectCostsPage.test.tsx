import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { COSTS, COSTS_SECTIONS, COSTS_SHOWN, COSTS_WITH_CREDIT } from '@shared/test/projectCosts';

const api = vi.hoisted(() => ({ getProjectCosts: vi.fn() }));
vi.mock('../utils/api', () => ({ api }));

import ProjectCostsPage from './ProjectCostsPage';

beforeEach(() => {
  api.getProjectCosts.mockReset().mockResolvedValue(COSTS);
});
const page = (project: { id: string; name: string; autonomy?: unknown }, open = vi.fn()) =>
  render(<ProjectCostsPage project={project} revision={1} onOpenCapSettings={open} />);
const shop = { id: 'p1', name: 'Shop', autonomy: { enabled: true } };

describe('ProjectCostsPage', () => {
  it('shows every figure, and a bar per day', async () => {
    const open = vi.fn();
    page(shop, open);
    await screen.findByTestId('costs-month');
    for (const [id, text] of Object.entries(COSTS_SHOWN)) {
      expect(screen.getByTestId(id).textContent).toBe(text);
    }
    for (const [id, words] of Object.entries(COSTS_SECTIONS)) {
      for (const text of words) expect(screen.getByTestId(id)).toHaveTextContent(text);
    }
    expect(screen.getAllByTestId('costs-day')).toHaveLength(2);
    expect(screen.queryByTestId('costs-day-credits')).toBeNull();
    expect(screen.getByTestId('costs-cap-bar')).toHaveStyle({ width: '85%' });
    fireEvent.click(screen.getByTestId('costs-cap-settings'));
    expect(open).toHaveBeenCalled();
  });

  it('draws a credit below the line', async () => {
    api.getProjectCosts.mockResolvedValue(COSTS_WITH_CREDIT);
    page(shop);
    await screen.findByText('Below the line: credits and refunds.');
    const [credited] = screen.getAllByTestId('costs-day-credits');
    expect(credited!.children[1]).toHaveStyle({ height: '100%' });
  });

  it('shows and loads nothing for a project created without the option', () => {
    const { container } = page({ id: 'plain', name: 'Plain' });
    expect(container).toBeEmptyDOMElement();
    expect(api.getProjectCosts).not.toHaveBeenCalled();
  });

  it('says when it could not load, and tries again', async () => {
    api.getProjectCosts.mockRejectedValueOnce(new Error('down'));
    page(shop);
    await screen.findByTestId('costs-failed');
    fireEvent.click(screen.getByText('Try again'));
    await screen.findByTestId('costs-month');
    expect(screen.queryByTestId('costs-failed')).toBeNull();
  });
});
