import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRODUCTION_EMAIL_EXAMPLE_TEXTS,
  productionEmailExample,
} from '../../../shared/utils/productionEmail.testkit';

const api = vi.hoisted(() => ({
  getProductionEmail: vi.fn(),
  answerAnnouncement: vi.fn(),
  resumeAnnouncements: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import ProductionEmailSection from './ProductionEmailSection';

const byId = (id: string) => screen.getByTestId(id);

beforeEach(() => {
  vi.resetAllMocks();
  api.getProductionEmail.mockResolvedValue(productionEmailExample());
});

async function shown() {
  render(<ProductionEmailSection project={{ id: 'p1', autonomy: {} }} revision={1} />);
  await screen.findByTestId('production-email');
}

describe('ProductionEmailSection', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { container } = render(<ProductionEmailSection project={{ id: 'plain' }} />);
    await act(async () => {});
    expect(container.innerHTML).toBe('');
    expect(api.getProductionEmail).not.toHaveBeenCalled();
  });

  it('shows the limits, the rates, the sender records, announcements and test mail', async () => {
    await shown();
    for (const [id, texts] of PRODUCTION_EMAIL_EXAMPLE_TEXTS) {
      for (const text of texts) expect(byId(id)).toHaveTextContent(text);
    }
    expect(screen.queryByTestId('announcement-allow-a2')).toBeNull();
  });

  it('answers an announcement, shows why it could not, and ends a stop', async () => {
    await shown();
    api.answerAnnouncement.mockRejectedValueOnce(new Error('It does not wait.'));
    fireEvent.click(byId('announcement-allow-a1'));
    expect(await screen.findByTestId('email-failed')).toHaveTextContent('It does not wait.');
    fireEvent.click(byId('announcement-deny-a1'));
    await waitFor(() =>
      expect(api.answerAnnouncement.mock.calls).toEqual([
        ['p1', 'a1', true],
        ['p1', 'a1', false],
      ]),
    );
    await waitFor(() => expect(byId('email-resume')).toBeEnabled());
    fireEvent.click(byId('email-resume'));
    await waitFor(() => expect(api.resumeAnnouncements).toHaveBeenCalledWith('p1'));
  });

  it('gives someone who may not answer no working button', async () => {
    api.getProductionEmail.mockResolvedValue({ ...productionEmailExample(), canManage: false });
    await shown();
    expect(byId('email-read-only')).toHaveTextContent('Only an Admin or Owner');
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
  });
});
