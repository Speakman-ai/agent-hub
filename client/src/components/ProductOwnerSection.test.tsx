import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  productOwnerSettings,
  type EpicReview,
  type ProductOwnerWire,
  type ProductRunWire,
} from '@shared/utils/productOwner';

const api = vi.hoisted(() => ({ getProductOwner: vi.fn(), updateProject: vi.fn() }));
vi.mock('../utils/api', () => ({ api }));

import ProductOwnerSection from './ProductOwnerSection';

const review: EpicReview = {
  ...{ epicId: 'e0', epicName: 'Reminders', measureName: 'Loans', unit: 'loans', direction: 'up' },
  ...{ before: 12, after: 12, result: 'not_moved', reason: null, shippedAt: '', judgedAt: '' },
};
const run: ProductRunWire = {
  ...{ id: 'r1', trigger: 'epic_completed', state: 'started', sessionId: 's1' },
  ...{ epicId: 'e1', epicName: 'Search', reason: null, approvalId: null, result: null },
  leftOut: [],
  case: {
    ...{ goal: 'Find a tool', measureId: 'loans', measureName: 'Loans', direction: 'up' },
    ...{ why: 'People ask for it.', alternatives: 'A map.', notDoing: 'No map.' },
    ...{ boundary: 'No shop.', leftOut: [], reviews: [review] },
  },
  ...{ createdAt: '2026-12-31T10:00:00.000Z', epicStartedAt: null },
  ...{ epicShippedAt: null, endedAt: null },
};
let server: ProductOwnerWire;
const project = { id: 'p1', autonomy: { enabled: true } };

beforeEach(() => {
  vi.clearAllMocks();
  server = {
    ...{ projectId: 'p1', settings: productOwnerSettings(null), canChange: true },
    ...{ hold: { code: 'epic_running', text: 'It waits.' }, nextLookAt: null, runs: [run] },
  };
  api.getProductOwner.mockImplementation(async () => structuredClone(server));
  api.updateProject.mockImplementation(async (_id: string, { autonomy }: any) => {
    Object.assign(server.settings, autonomy.productOwner);
  });
});

describe('ProductOwnerSection', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { container } = render(<ProductOwnerSection project={{ id: 'plain' }} />);
    await act(async () => {});
    expect(container.innerHTML).toBe('');
    expect(api.getProductOwner).not.toHaveBeenCalled();
  });

  it('shows the written case, and the earlier epic whose measure did not move', async () => {
    render(<ProductOwnerSection project={project} />);
    const shown = await screen.findByTestId('product-run');
    for (const text of ['Search', 'People ask for it.', 'No map.', 'Loans, which should go up']) {
      expect(shown).toHaveTextContent(text);
    }
    expect(shown).toHaveTextContent('"Reminders": its measure Loans did not move');
    expect(screen.getByTestId('product-owner-hold')).toHaveTextContent('It waits.');
  });

  it('shows what a run that builds nothing left broken, and why', async () => {
    server.runs = [
      {
        ...{ ...run, state: 'nothing_to_do', case: null, epicId: null, epicName: null },
        ...{ reason: 'Nobody uses it yet.', leftOut: [{ id: 'card-7', reason: 'A test page.' }] },
      },
    ];
    render(<ProductOwnerSection project={project} />);
    expect(await screen.findByTestId('product-run')).toHaveTextContent('card-7: A test page.');
  });

  it('saves only what was changed, and refuses a number out of range', async () => {
    render(<ProductOwnerSection project={project} />);
    const field = await screen.findByTestId('product-owner-maxTickets');
    fireEvent.change(field, { target: { value: '99' } });
    expect(screen.getByTestId('product-owner-problem')).toHaveTextContent('from 1 to 30');
    expect(screen.getByTestId('product-owner-save')).toBeDisabled();
    fireEvent.change(field, { target: { value: '6' } });
    fireEvent.click(screen.getByTestId('product-owner-save'));
    await waitFor(() => expect(field).toBeEnabled());
    expect(api.updateProject).toHaveBeenCalledWith('p1', {
      autonomy: { productOwner: { maxTickets: 6 } },
    });
    expect(field).toHaveValue('6');
  });

  it('is read-only for someone who may not change it', async () => {
    server.canChange = false;
    render(<ProductOwnerSection project={project} />);
    expect(await screen.findByTestId('product-owner-maxTickets')).toBeDisabled();
  });
});
