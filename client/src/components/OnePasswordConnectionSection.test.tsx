import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

(vi as any).mock('../utils/api', () => ({
  api: {
    getMyOnePassword: vi.fn(),
    putMyOnePassword: vi.fn(),
    deleteMyOnePassword: vi.fn(),
  },
}));

import OnePasswordConnectionSection, {
  INVALID_TOKEN_MESSAGE,
  ONEPASSWORD_SETUP_URL,
} from './OnePasswordConnectionSection';
import { api } from '../utils/api';

const RAW_TOKEN = 'ops_eyJzaWduSW5BZGRyZXNzIjoibXkuMXBhc3N3b3JkLmNvbSJ9secretpart';

const disconnected = {
  connected: false,
  token: null,
  signInAddress: null,
  email: null,
  updatedAt: null,
};

const connected = {
  connected: true,
  token: 'ops_eyJz…',
  signInAddress: 'my.1password.com',
  email: 'agents@sa.1password.com',
  updatedAt: '2026-11-30T12:00:00.000Z',
};

const mocked = api as unknown as {
  getMyOnePassword: ReturnType<typeof vi.fn>;
  putMyOnePassword: ReturnType<typeof vi.fn>;
  deleteMyOnePassword: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  mocked.getMyOnePassword.mockReset();
  mocked.putMyOnePassword.mockReset();
  mocked.deleteMyOnePassword.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('OnePasswordConnectionSection', () => {
  it('shows the explainer, setup link and token input when disconnected', async () => {
    mocked.getMyOnePassword.mockResolvedValue(disconnected);
    render(<OnePasswordConnectionSection />);
    const input = await screen.findByLabelText('Service account token');
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveAttribute('placeholder', 'ops_…');
    expect(screen.getByText(/vaults this service account can access/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Create a service account/ })).toHaveAttribute(
      'href',
      ONEPASSWORD_SETUP_URL,
    );
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull();
  });

  it('shows status, masked token and actions when connected', async () => {
    mocked.getMyOnePassword.mockResolvedValue(connected);
    render(<OnePasswordConnectionSection />);
    expect(await screen.findByText('my.1password.com')).toBeInTheDocument();
    expect(screen.getByText('agents@sa.1password.com')).toBeInTheDocument();
    expect(screen.getByText('ops_eyJz…')).toBeInTheDocument();
    expect(screen.getByText(/^Updated /)).toBeInTheDocument();
    expect(screen.queryByLabelText('Service account token')).toBeNull();
    expect(screen.getByRole('button', { name: 'Replace token' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeInTheDocument();
  });

  it('hides sign-in address and email when the server has none', async () => {
    mocked.getMyOnePassword.mockResolvedValue({ ...connected, signInAddress: null, email: null });
    render(<OnePasswordConnectionSection />);
    await screen.findByText('ops_eyJz…');
    expect(screen.queryByText(/Sign-in address/)).toBeNull();
    expect(screen.queryByText(/Service account:/)).toBeNull();
  });

  it('saves, clears the input and never renders the raw token', async () => {
    mocked.getMyOnePassword.mockResolvedValue(disconnected);
    mocked.putMyOnePassword.mockResolvedValue(connected);
    const { container } = render(<OnePasswordConnectionSection />);
    const input = await screen.findByLabelText('Service account token');
    fireEvent.change(input, { target: { value: `  ${RAW_TOKEN}  ` } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('my.1password.com')).toBeInTheDocument();
    expect(mocked.putMyOnePassword).toHaveBeenCalledWith(RAW_TOKEN);
    expect(screen.queryByLabelText('Service account token')).toBeNull();
    expect(container.innerHTML).not.toContain(RAW_TOKEN);

    // Replacing opens an empty input: the saved value is not kept in state.
    fireEvent.click(screen.getByRole('button', { name: 'Replace token' }));
    expect(screen.getByLabelText('New service account token')).toHaveValue('');
  });

  it('ignores Enter while a save is pending and locks the input', async () => {
    mocked.getMyOnePassword.mockResolvedValue(disconnected);
    let resolveSave!: (v: unknown) => void;
    mocked.putMyOnePassword.mockReturnValue(new Promise((r) => (resolveSave = r)));
    render(<OnePasswordConnectionSection />);
    const input = await screen.findByLabelText('Service account token');
    fireEvent.change(input, { target: { value: RAW_TOKEN } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.change(input, { target: { value: `${RAW_TOKEN}other` } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(mocked.putMyOnePassword).toHaveBeenCalledTimes(1);
    expect(mocked.putMyOnePassword).toHaveBeenCalledWith(RAW_TOKEN);
    expect(input).toBeDisabled();

    resolveSave(connected);
    expect(await screen.findByText('my.1password.com')).toBeInTheDocument();
    expect(mocked.putMyOnePassword).toHaveBeenCalledTimes(1);
  });

  it('maps invalid_onepassword_token to friendly copy', async () => {
    mocked.getMyOnePassword.mockResolvedValue(disconnected);
    mocked.putMyOnePassword.mockRejectedValue(
      Object.assign(new Error('Invalid token'), {
        status: 400,
        code: 'invalid_onepassword_token',
      }),
    );
    render(<OnePasswordConnectionSection />);
    const input = await screen.findByLabelText('Service account token');
    fireEvent.change(input, { target: { value: 'not-a-token' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(INVALID_TOKEN_MESSAGE);
  });

  it('shows other errors inline', async () => {
    mocked.getMyOnePassword.mockResolvedValue(disconnected);
    mocked.putMyOnePassword.mockRejectedValue(new Error('User not found'));
    render(<OnePasswordConnectionSection />);
    const input = await screen.findByLabelText('Service account token');
    fireEvent.change(input, { target: { value: RAW_TOKEN } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('User not found');
  });

  it('disconnects after confirmation', async () => {
    mocked.getMyOnePassword.mockResolvedValue(connected);
    mocked.deleteMyOnePassword.mockResolvedValue(disconnected);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<OnePasswordConnectionSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByLabelText('Service account token')).toBeInTheDocument();
    expect(mocked.deleteMyOnePassword).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('ops_eyJz…')).toBeNull();
  });

  it('keeps the connection when the confirm is cancelled', async () => {
    mocked.getMyOnePassword.mockResolvedValue(connected);
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<OnePasswordConnectionSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(mocked.deleteMyOnePassword).not.toHaveBeenCalled());
    expect(screen.getByText('ops_eyJz…')).toBeInTheDocument();
  });
});
