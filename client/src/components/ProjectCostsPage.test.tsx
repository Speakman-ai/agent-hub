import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { COSTS, COSTS_SECTIONS, COSTS_SHOWN, COSTS_WITH_CREDIT } from '@shared/test/projectCosts';
import {
  NO_ACCOUNT,
  REVENUE,
  REVENUE_SECTIONS,
  REVENUE_SHOWN,
  UNREAD,
} from '@shared/test/projectRevenue';

const api = vi.hoisted(() => ({ getProjectCosts: vi.fn(), getProjectRevenue: vi.fn() }));
vi.mock('../utils/api', () => ({ api }));

import ProjectCostsPage from './ProjectCostsPage';

beforeEach(() => {
  api.getProjectCosts.mockReset().mockResolvedValue(COSTS);
  api.getProjectRevenue.mockReset().mockResolvedValue(NO_ACCOUNT);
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

  it('shows cost, net income and the difference, and every figure of the income', async () => {
    api.getProjectRevenue.mockResolvedValue(REVENUE);
    page(shop);
    await screen.findByText(/Costs and revenue/);
    for (const [id, text] of Object.entries(REVENUE_SHOWN)) {
      expect(screen.getByTestId(id).textContent, id).toBe(text);
    }
    for (const [id, words] of Object.entries(REVENUE_SECTIONS)) {
      for (const text of words) expect(screen.getByTestId(id)).toHaveTextContent(text);
    }
    expect(screen.getByTestId('costs-month-totalUsd')).toHaveTextContent('$42.50');
  });

  it('shows cost only without a Stripe account', async () => {
    page(shop);
    await screen.findByTestId('costs-month');
    await waitFor(() => expect(api.getProjectRevenue).toHaveBeenCalled());
    expect(document.querySelector('[data-testid^="revenue"]')).toBeNull();
    expect(document.body).not.toHaveTextContent(/revenue|income/i);
  });

  it('says why income is unknown instead of showing zero, and keeps the costs', async () => {
    api.getProjectRevenue.mockResolvedValue(UNREAD);
    page(shop);
    expect(await screen.findByTestId('revenue-problem')).toHaveTextContent(UNREAD.problem!);
    expect(screen.getByTestId('revenue-compare-net')).toHaveTextContent('Not readable');
    expect(screen.queryByTestId('revenue-subscriptions')).toBeNull();
    expect(screen.getByTestId('costs-month')).toBeInTheDocument();
  });

  it('keeps the costs when the income cannot be loaded, and tries again', async () => {
    api.getProjectRevenue.mockRejectedValueOnce(new Error('down')).mockResolvedValue(REVENUE);
    page(shop);
    await screen.findByTestId('costs-month');
    await screen.findByTestId('revenue-failed');
    fireEvent.click(screen.getByText('Try again'));
    await screen.findByTestId('revenue-compare');
    expect(screen.queryByTestId('revenue-failed')).toBeNull();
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
    expect(api.getProjectRevenue).not.toHaveBeenCalled();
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
