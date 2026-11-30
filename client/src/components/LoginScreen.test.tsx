import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

(vi as any).mock('../utils/auth.js', () => ({
  getAuthStatus: vi.fn(),
  login: vi.fn(),
  setup: vi.fn(),
  completeMfaLogin: vi.fn(),
  forgotPassword: vi.fn(),
}));

(vi as any).mock('../utils/connection.js', () => ({
  getApiBase: vi.fn(() => '/api'),
}));

const pickerProps = vi.hoisted(() => ({ current: null as any }));
(vi as any).mock('./LoginServerPicker', () => ({
  default: (props: any) => {
    pickerProps.current = props;
    return <div data-testid="login-server-picker" />;
  },
}));

(vi as any).mock('../utils/isElectron.js', () => ({
  isElectron: vi.fn(() => false),
}));

import LoginScreen from './LoginScreen';
import { isElectron } from '../utils/isElectron';
import { completeMfaLogin, getAuthStatus, login, forgotPassword } from '../utils/auth';

beforeEach(() => {
  (getAuthStatus as any).mockReset();
  (login as any).mockReset();
  (completeMfaLogin as any).mockReset();
  (forgotPassword as any).mockReset();
  pickerProps.current = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('LoginScreen', () => {
  it('links to the public privacy policy and terms pages', async () => {
    (getAuthStatus as any).mockResolvedValue({ authConfigured: true });
    render(<LoginScreen onAuthenticated={vi.fn()} />);
    await screen.findByRole('button', { name: /^Sign in$/i });
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      '/privacy',
    );
    expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute(
      'href',
      '/terms',
    );
  });

  it('shows the server picker only inside Electron', async () => {
    // Desktop remote mode renders the remote server's login page; without
    // the picker a user with no password for that org has no way back.
    (getAuthStatus as any).mockResolvedValue({ authConfigured: true });

    (isElectron as any).mockReturnValue(false);
    const { unmount } = render(<LoginScreen onAuthenticated={vi.fn()} />);
    await screen.findByRole('button', { name: /^Sign in$/i });
    expect(screen.queryByTestId('login-server-picker')).toBeNull();
    unmount();

    (isElectron as any).mockReturnValue(true);
    render(<LoginScreen onAuthenticated={vi.fn()} />);
    expect(await screen.findByTestId('login-server-picker')).toBeInTheDocument();
  });

  it('submits legacy non-email login names even after install status no longer needs email update', async () => {
    (getAuthStatus as any).mockResolvedValue({
      authConfigured: true,
      email: 'owner@example.com',
      needsEmailUpdate: false,
    });
    (login as any).mockResolvedValue({
      token: 'jwt',
      user: { email: null, needsEmailUpdate: true, role: 'Owner' },
    });
    const onAuthenticated = vi.fn();

    const { container } = render(<LoginScreen onAuthenticated={onAuthenticated} />);
    await screen.findByRole('button', { name: /^Sign in$/i });
    expect(screen.queryByRole('heading', { name: /Sign in to Agent Hub/i })).toBeNull();

    const inputs = container.querySelectorAll('input');
    fireEvent.change(inputs[0], { target: { value: 'legacy-user' } });
    fireEvent.change(inputs[1], { target: { value: 'correct-password' } });
    fireEvent.submit(inputs[1].closest('form')!);

    await waitFor(() => {
      expect(login).toHaveBeenCalledWith({
        baseUrl: '/api',
        username: 'legacy-user',
        password: 'correct-password',
      });
    });
    expect(screen.queryByText(/Enter a valid email address/i)).toBeNull();
    expect(onAuthenticated).toHaveBeenCalledTimes(1);
  });

  it('renders the MFA challenge after password verification and completes sign-in', async () => {
    (getAuthStatus as any).mockResolvedValue({
      authConfigured: true,
      email: 'owner@example.com',
      needsEmailUpdate: false,
    });
    (login as any).mockResolvedValue({
      mfaRequired: true,
      challengeId: 'mfa_123',
      expiresAt: '2026-06-29T12:05:00.000Z',
    });
    (completeMfaLogin as any).mockResolvedValue({ token: 'jwt' });
    const onAuthenticated = vi.fn();

    const { container } = render(<LoginScreen onAuthenticated={onAuthenticated} />);
    await screen.findByRole('button', { name: /^Sign in$/i });

    const inputs = container.querySelectorAll('input');
    fireEvent.change(inputs[0], { target: { value: 'owner@example.com' } });
    fireEvent.change(inputs[1], { target: { value: 'correct-password' } });
    fireEvent.submit(inputs[1].closest('form')!);

    expect(await screen.findByText(/Verify MFA/i)).toBeInTheDocument();
    expect(onAuthenticated).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Authenticator code/i), {
      target: { value: '123 456' },
    });
    fireEvent.submit(screen.getByText(/Verify and sign in/i).closest('form')!);

    await waitFor(() =>
      expect(completeMfaLogin).toHaveBeenCalledWith({
        baseUrl: '/api',
        challengeId: 'mfa_123',
        code: '123456',
      }),
    );
    expect(onAuthenticated).toHaveBeenCalledTimes(1);
  });

  it('exposes password-manager autofill hints on the MFA code field', async () => {
    // Regression: Bitwarden/1Password did not recognize the authenticator field
    // because it only carried autocomplete=one-time-code with no name matching
    // a strong TOTP keyword. The name must hit Bitwarden's TotpFieldNames list
    // (e.g. "totp"/"totpcode") in TOTP mode and not claim to be a TOTP field in
    // recovery mode.
    (getAuthStatus as any).mockResolvedValue({
      authConfigured: true,
      email: 'owner@example.com',
      needsEmailUpdate: false,
    });
    (login as any).mockResolvedValue({
      mfaRequired: true,
      challengeId: 'mfa_123',
      expiresAt: '2026-06-29T12:05:00.000Z',
    });

    const { container } = render(<LoginScreen onAuthenticated={vi.fn()} />);
    await screen.findByRole('button', { name: /^Sign in$/i });
    const inputs = container.querySelectorAll('input');
    fireEvent.change(inputs[0], { target: { value: 'owner@example.com' } });
    fireEvent.change(inputs[1], { target: { value: 'correct-password' } });
    fireEvent.submit(inputs[1].closest('form')!);

    const totpField = (await screen.findByLabelText(/Authenticator code/i)) as HTMLInputElement;
    expect(totpField.getAttribute('autocomplete')).toBe('one-time-code');
    expect(totpField.getAttribute('inputmode')).toBe('numeric');
    // name must contain a strong Bitwarden TOTP keyword so autofill fires.
    expect(totpField.getAttribute('name')?.toLowerCase()).toContain('totp');

    fireEvent.click(screen.getByRole('button', { name: /Recovery code/i }));
    const recoveryField = (await screen.findByLabelText(/Recovery code/i)) as HTMLInputElement;
    expect(recoveryField.getAttribute('name')?.toLowerCase()).not.toContain('totp');
  });

  it('mounts a fresh form and input for the MFA step instead of mutating the password field', async () => {
    // Regression: React reconciled the MFA fragment onto the password fragment by
    // position, so the authenticator input was the same DOM node as the password
    // input with type flipped to "text". Bitwarden and 1Password classify a field
    // once when they first see it, so they kept treating it as the login password
    // (offering "Save login?") and never offered the TOTP.
    (getAuthStatus as any).mockResolvedValue({
      authConfigured: true,
      email: 'owner@example.com',
      needsEmailUpdate: false,
    });
    (login as any).mockResolvedValue({ mfaRequired: true, challengeId: 'mfa_123' });

    const { container } = render(<LoginScreen onAuthenticated={vi.fn()} />);
    await screen.findByRole('button', { name: /^Sign in$/i });
    const inputs = container.querySelectorAll('input');
    const passwordInput = inputs[1];
    const passwordForm = passwordInput.closest('form')!;
    fireEvent.change(inputs[0], { target: { value: 'owner@example.com' } });
    fireEvent.change(passwordInput, { target: { value: 'correct-password' } });
    fireEvent.submit(passwordForm);

    const totpField = (await screen.findByLabelText(/Authenticator code/i)) as HTMLInputElement;
    expect(totpField).not.toBe(passwordInput);
    expect(passwordInput.isConnected).toBe(false);
    expect(totpField.closest('form')).not.toBe(passwordForm);
    expect(container.querySelector('input[type="password"]')).toBeNull();

    // Multi-step sign-in: carry the account identifier so the manager can match
    // the TOTP to the right vault item.
    const usernameHint = container.querySelector(
      'input[autocomplete="username"]',
    ) as HTMLInputElement;
    expect(usernameHint.value).toBe('owner@example.com');

    fireEvent.click(screen.getByRole('button', { name: /Recovery code/i }));
    const recoveryField = (await screen.findByLabelText(/Recovery code/i)) as HTMLInputElement;
    expect(recoveryField).not.toBe(totpField);
    expect(recoveryField.getAttribute('autocomplete')).not.toBe('one-time-code');
  });

  it('forgot mode hides the password field and submits the reset request with just the email', async () => {
    // Regression: the shared login form kept rendering a `required` password
    // field in forgot mode and the submit button stayed disabled until a
    // password was typed, so "Forgot password?" appeared to do nothing.
    (getAuthStatus as any).mockResolvedValue({
      authConfigured: true,
      email: 'owner@example.com',
      needsEmailUpdate: false,
    });
    (forgotPassword as any).mockResolvedValue({ ok: true });

    const { container } = render(<LoginScreen onAuthenticated={vi.fn()} />);
    await screen.findByRole('button', { name: /^Sign in$/i });

    // Two inputs before forgot mode: email + password.
    expect(container.querySelectorAll('input')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: /Forgot password\?/i }));
    await screen.findByText(/Reset your password/i);

    // Password field is gone in forgot mode — only the email input remains.
    const inputs = container.querySelectorAll('input');
    expect(inputs).toHaveLength(1);

    // Submit is enabled with only an email and reads "Send reset link".
    const submitBtn = screen.getByRole('button', { name: /Send reset link/i }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);

    fireEvent.change(inputs[0], { target: { value: 'user@example.com' } });
    fireEvent.submit(inputs[0].closest('form')!);

    await waitFor(() =>
      expect(forgotPassword).toHaveBeenCalledWith({
        baseUrl: '/api',
        email: 'user@example.com',
      }),
    );
    // Confirmation state renders after a successful request.
    expect(await screen.findByRole('button', { name: /Back to sign in/i })).toBeInTheDocument();
  });

  it('supports recovery-code fallback and shows MFA errors without clearing the challenge', async () => {
    (getAuthStatus as any).mockResolvedValue({
      authConfigured: true,
      email: 'owner@example.com',
      needsEmailUpdate: false,
    });
    (login as any).mockResolvedValue({
      mfaRequired: true,
      challengeId: 'mfa_123',
      expiresAt: '2026-06-29T12:05:00.000Z',
    });
    (completeMfaLogin as any).mockRejectedValue(
      new Error('Too many MFA attempts. Try again later.'),
    );

    const { container } = render(<LoginScreen onAuthenticated={vi.fn()} />);
    await screen.findByRole('button', { name: /^Sign in$/i });
    const inputs = container.querySelectorAll('input');
    fireEvent.change(inputs[0], { target: { value: 'owner@example.com' } });
    fireEvent.change(inputs[1], { target: { value: 'correct-password' } });
    fireEvent.submit(inputs[1].closest('form')!);

    await screen.findByText(/Verify MFA/i);
    fireEvent.click(screen.getByRole('button', { name: /Recovery code/i }));
    fireEvent.change(screen.getByLabelText(/Recovery code/i), {
      target: { value: 'abcd-efgh' },
    });
    fireEvent.submit(screen.getByText(/Verify and sign in/i).closest('form')!);

    expect(await screen.findByText(/Too many MFA attempts/i)).toBeInTheDocument();
    expect(screen.getByText(/Verify MFA/i)).toBeInTheDocument();
  });

  describe('desktop sign-in vs server switch', () => {
    async function renderDesktop(onAuthenticated = vi.fn()) {
      (isElectron as any).mockReturnValue(true);
      (getAuthStatus as any).mockResolvedValue({ authConfigured: true });
      const utils = render(<LoginScreen onAuthenticated={onAuthenticated} />);
      await screen.findByRole('button', { name: /^Sign in$/i });
      const inputs = utils.container.querySelectorAll('input');
      fireEvent.change(inputs[0], { target: { value: 'me@a.example' } });
      fireEvent.change(inputs[1], { target: { value: 'pw' } });
      return { ...utils, form: inputs[1].closest('form')!, onAuthenticated };
    }

    it('blocks sign-in from the moment a switch starts', async () => {
      const { form } = await renderDesktop();
      // The picker has claimed a switch whose connection change is pending.
      let started = false;
      act(() => {
        started = pickerProps.current.onServerChangeStart();
      });
      expect(started).toBe(true);
      expect(screen.getByRole('button', { name: /^Sign in$/i })).toBeDisabled();
      // Even a submit that bypasses the disabled button is refused.
      fireEvent.submit(form);
      await Promise.resolve();
      expect(login).not.toHaveBeenCalled();
      // A second switch can't overlap either.
      expect(pickerProps.current.onServerChangeStart()).toBe(false);
    });

    it('re-enables sign-in when the switch fails', async () => {
      (login as any).mockResolvedValue({ token: 'jwt' });
      const { form, onAuthenticated } = await renderDesktop();
      act(() => {
        pickerProps.current.onServerChangeStart();
      });
      act(() => {
        pickerProps.current.onServerChangeEnd();
      });
      fireEvent.submit(form);
      await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
    });

    it('refuses to start a switch while a sign-in is in flight', async () => {
      let resolveLogin!: (v: any) => void;
      (login as any).mockReturnValue(new Promise((r) => (resolveLogin = r)));
      const { form, onAuthenticated } = await renderDesktop();
      fireEvent.submit(form);
      await waitFor(() => expect(login).toHaveBeenCalledTimes(1));
      // Refused synchronously, before any re-render could disable the picker.
      expect(pickerProps.current.onServerChangeStart()).toBe(false);
      expect(pickerProps.current.disabled).toBe(true);
      await act(async () => {
        resolveLogin({ token: 'jwt' });
      });
      expect(onAuthenticated).toHaveBeenCalledTimes(1);
      expect(pickerProps.current.onServerChangeStart()).toBe(true);
    });
  });
});
