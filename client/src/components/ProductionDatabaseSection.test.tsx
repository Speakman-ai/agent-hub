import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRODUCTION_DATABASE_EXAMPLE_FIELDS,
  productionDatabaseExample,
} from '../../../shared/utils/productionDatabase.testkit';

const api = vi.hoisted(() => ({
  getProductionDatabase: vi.fn(),
  restoreProductionDatabase: vi.fn(),
  switchProductionDatabase: vi.fn(),
  deleteProductionDatabase: vi.fn(),
  changeProductionDatabasePassword: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import ProductionDatabaseSection from './ProductionDatabaseSection';

const project = { id: 'p1', autonomy: { enabled: true } };
const byId = (id: string) => screen.getByTestId(id);
const confirm = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  api.getProductionDatabase.mockResolvedValue(productionDatabaseExample());
  confirm.mockReturnValue(true);
  vi.stubGlobal('confirm', confirm);
});
afterEach(() => vi.unstubAllGlobals());

async function shown(over = {}) {
  api.getProductionDatabase.mockResolvedValue(productionDatabaseExample(over));
  render(<ProductionDatabaseSection project={project} />);
  await screen.findByTestId('production-database');
}
const press = (id: string) => act(async () => void fireEvent.click(byId(id)));

describe('ProductionDatabaseSection', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { container } = render(<ProductionDatabaseSection project={{ id: 'plain' }} />);
    await act(async () => {});
    expect(container.innerHTML).toBe('');
    expect(api.getProductionDatabase).not.toHaveBeenCalled();
  });

  it('shows every field, the restores and the databases', async () => {
    await shown();
    for (const [key, text] of Object.entries(PRODUCTION_DATABASE_EXAMPLE_FIELDS)) {
      expect(byId(`database-${key}`)).toHaveTextContent(text);
    }
    expect(byId('database-restore-r1')).toHaveTextContent('2026-12-28 12:30:00 UTC: Done');
    expect(byId('database-copy-d1')).toHaveTextContent('Used by the app.');
    expect(screen.queryByTestId('database-use-d1')).toBeNull();
  });

  it('restores to the typed time, and only after asking', async () => {
    await shown();
    expect(byId('database-restore-time')).toHaveValue('2026-12-30 10:00:00');
    fireEvent.change(byId('database-restore-time'), { target: { value: 'soon' } });
    expect(byId('database-restore')).toBeDisabled();
    fireEvent.change(byId('database-restore-time'), { target: { value: '2026-12-29 08:15:30' } });
    confirm.mockReturnValueOnce(false);
    await press('database-restore');
    expect(api.restoreProductionDatabase).not.toHaveBeenCalled();
    await press('database-restore');
    expect(api.restoreProductionDatabase).toHaveBeenCalledWith('p1', '2026-12-29T08:15:30.000Z');
  });

  it('switches, deletes and changes the password, and shows a refusal', async () => {
    await shown();
    await press('database-use-d2');
    expect(api.switchProductionDatabase).toHaveBeenCalledWith('p1', 'd2');
    await press('database-delete-d2');
    expect(api.deleteProductionDatabase).toHaveBeenCalledWith('p1', 'd2');
    api.changeProductionDatabasePassword.mockRejectedValue(new Error('Not now.'));
    await press('database-change-password');
    await waitFor(() => expect(byId('database-problem')).toHaveTextContent('Not now.'));
  });

  it('is read only for someone below Admin', async () => {
    await shown({ canManage: false });
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
    expect(byId('database-restore-time')).toBeDisabled();
    expect(byId('database-read-only')).toBeInTheDocument();
  });

  it('offers no second restore while one is under way', async () => {
    const [restore] = productionDatabaseExample().restores;
    await shown({ restores: [{ ...restore, state: 'copying', finishedAt: null }] });
    expect(byId('database-restore')).toBeDisabled();
    expect(byId('database-use-d2')).toBeEnabled();
  });

  it('shows only the status before there is a database', async () => {
    await shown({
      state: 'none',
      detail: 'It is created together with the production app.',
      databases: [],
    });
    expect(byId('database-status')).toHaveTextContent('None. It is created together');
    expect(screen.queryAllByRole('button')).toEqual([]);
  });
});
