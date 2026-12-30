import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRODUCTION_DOMAIN_EXAMPLE_TEXTS,
  productionDomainExample,
} from '../../../shared/utils/productionDomain.testkit';

const api = vi.hoisted(() => ({
  getProductionDomain: vi.fn(),
  setProductionDomain: vi.fn(),
  removeProductionDomain: vi.fn(),
  checkProductionDomain: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import ProductionDomainSection from './ProductionDomainSection';

const byId = (id: string) => screen.getByTestId(id);

beforeEach(() => {
  vi.resetAllMocks();
  api.getProductionDomain.mockResolvedValue(productionDomainExample());
});

async function shown() {
  render(<ProductionDomainSection project={{ id: 'p1', autonomy: {} }} revision={1} />);
  await screen.findByTestId('production-domain');
}

describe('ProductionDomainSection', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { container } = render(<ProductionDomainSection project={{ id: 'plain' }} />);
    await act(async () => {});
    expect(container.innerHTML).toBe('');
    expect(api.getProductionDomain).not.toHaveBeenCalled();
  });

  it('shows the address, each domain and the records to create', async () => {
    await shown();
    for (const [id, texts] of PRODUCTION_DOMAIN_EXAMPLE_TEXTS) {
      for (const text of texts) expect(byId(id)).toHaveTextContent(text);
    }
  });

  it('changes the domain, and shows why it could not', async () => {
    await shown();
    expect(byId('domain-save')).toBeDisabled();
    fireEvent.change(byId('domain-input'), { target: { value: ' example.net ' } });
    api.setProductionDomain.mockRejectedValueOnce(new Error('It is used by another project.'));
    fireEvent.click(byId('domain-save'));
    expect(await screen.findByTestId('domain-failed')).toHaveTextContent('used by another');
    expect(byId('domain-input')).toHaveValue(' example.net ');
    fireEvent.click(byId('domain-save'));
    await waitFor(() => expect(byId('domain-input')).toHaveValue(''));
    expect(api.setProductionDomain).toHaveBeenLastCalledWith('p1', 'example.net');
  });

  it('checks a domain, tries an ended one again, and asks before it removes one', async () => {
    await shown();
    fireEvent.click(byId('domain-check-example.com'));
    await waitFor(() => expect(api.checkProductionDomain).toHaveBeenCalledWith('p1'));
    await waitFor(() => expect(byId('domain-check-example.org')).toBeEnabled());
    fireEvent.click(byId('domain-check-example.org'));
    await waitFor(() => expect(api.setProductionDomain).toHaveBeenCalledWith('p1', 'example.org'));
    await waitFor(() => expect(byId('domain-remove-example.com')).toBeEnabled());
    fireEvent.click(byId('domain-remove-example.com'));
    expect(api.removeProductionDomain).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Remove domain'));
    await waitFor(() =>
      expect(api.removeProductionDomain).toHaveBeenCalledWith('p1', 'example.com'),
    );
  });

  it('gives someone who may not change it no working button', async () => {
    api.getProductionDomain.mockResolvedValue({ ...productionDomainExample(), canChange: false });
    await shown();
    expect(byId('domain-read-only')).toHaveTextContent('Only an Admin or Owner');
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
    expect(byId('domain-input')).toBeDisabled();
  });

  it('offers no domain while the Hub has no addresses for apps', async () => {
    const none = { address: null, problem: 'Not set up on this Hub.', domains: [], request: null };
    api.getProductionDomain.mockResolvedValue({ ...none, canChange: true });
    await shown();
    expect(byId('domain-problem')).toHaveTextContent('Not set up');
    expect(screen.queryByTestId('domain-input')).toBeNull();
  });
});
