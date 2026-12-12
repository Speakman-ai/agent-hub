import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

(vi as any).mock('../utils/auth.js', () => ({
  getUserRole: vi.fn(),
}));

(vi as any).mock('../utils/connection.js', () => ({
  getApiBase: vi.fn(() => '/api'),
  getAuthHeaders: vi.fn(() => ({})),
}));

(vi as any).mock('./GoogleConnectionSection', () => ({
  default: () => <div>google-connection</div>,
}));
(vi as any).mock('./GoogleOAuthConfigSection', () => ({
  default: () => <div>google-oauth-config</div>,
}));
(vi as any).mock('./GithubConnectionSection', () => ({
  default: () => <div>github-connection</div>,
}));
(vi as any).mock('./OnePasswordConnectionSection', () => ({
  default: () => <div>onepassword-connection</div>,
}));
(vi as any).mock('./AppleAppConnectionCard', () => ({
  default: () => <div>apple-apps</div>,
}));

import ConnectionsSection from './ConnectionsSection';
import { getUserRole } from '../utils/auth';

function stubMe(user: any, ok = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      ok
        ? new Response(JSON.stringify({ user }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        : new Response('{}', { status: 500 }),
    ),
  );
}

beforeEach(() => {
  (getUserRole as any).mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ConnectionsSection', () => {
  it('renders the Google and GitHub cards', async () => {
    stubMe({ id: 'u1', username: 'plain', role: 'User' });
    render(<ConnectionsSection />);
    expect(await screen.findByText('google-connection')).toBeInTheDocument();
    expect(screen.getByText('github-connection')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Google' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'GitHub' })).toBeInTheDocument();
  });

  it('renders the 1Password card after GitHub', async () => {
    stubMe({ id: 'u1', username: 'plain', role: 'User' });
    render(<ConnectionsSection />);
    const onePassword = await screen.findByRole('region', { name: '1Password' });
    const github = screen.getByRole('region', { name: 'GitHub' });
    expect(onePassword).toHaveTextContent('onepassword-connection');
    expect(
      github.compareDocumentPosition(onePassword) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('renders the Apple apps group after 1Password', async () => {
    stubMe({ id: 'u1', username: 'plain', role: 'User' });
    render(<ConnectionsSection />);
    const onePassword = await screen.findByRole('region', { name: '1Password' });
    const apple = screen.getByText('apple-apps');
    expect(
      onePassword.compareDocumentPosition(apple) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('hides the Google OAuth app config from regular users', async () => {
    stubMe({ id: 'u1', username: 'plain', role: 'User' });
    render(<ConnectionsSection />);
    await screen.findByText('google-connection');
    expect(screen.queryByText('google-oauth-config')).toBeNull();
  });

  it.each(['Owner', 'Admin'])('shows the Google OAuth app config to %s', async (role) => {
    stubMe({ id: 'u1', username: 'boss', role });
    render(<ConnectionsSection />);
    expect(await screen.findByText('google-oauth-config')).toBeInTheDocument();
  });

  it('still offers GitHub when the current-user probe fails', async () => {
    stubMe(null, false);
    (getUserRole as any).mockReturnValue(null);
    render(<ConnectionsSection />);
    expect(await screen.findByText('github-connection')).toBeInTheDocument();
    expect(screen.queryByText('google-connection')).toBeNull();
  });
});
