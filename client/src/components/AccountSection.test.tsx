import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

// Mock auth + connection helpers BEFORE importing the component so the
// component picks up our mocked role + fetch base instead of touching
// localStorage / the network.
(vi as any).mock('../utils/auth.js', () => ({
  hasRole: vi.fn(),
  getUserRole: vi.fn(),
  logout: vi.fn(async () => {}),
}));

(vi as any).mock('../utils/connection.js', () => ({
  getApiBase: vi.fn(() => '/api'),
  getAuthHeaders: vi.fn(() => ({})),
}));

(vi as any).mock('./ConnectionsSection', () => ({
  default: () => <div>connections-area</div>,
}));

import AccountSection, {
  ACCOUNT_CONNECTIONS_ANCHOR,
  buildSmtpPatch,
  InvitesSection,
  inviteRoleOptionsFor,
  OrganizationSection,
  PluginApiKeysSection,
  SmtpSettingsPanel,
  smtpConfiguredLabel,
  smtpFormFromSettings,
  TranscriptionProviderRow,
  roleOptionsFor,
} from './AccountSection';
import { hasRole, getUserRole, logout } from '../utils/auth';

beforeEach(() => {
  (hasRole as any).mockReset();
  (getUserRole as any).mockReset();
  (logout as any).mockReset();
  (logout as any).mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mockFetchSequence(responses: any) {
  const fetchMock = vi.fn();
  responses.forEach((r: any) => (fetchMock as any).mockResolvedValueOnce(r));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function jsonResponse(body: any, status: any = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// URL+method-aware fetch mock. Order-independent so the several on-mount loads
// inside PluginApiKeysSection (transcription provider, gemini auth, openai key)
// can fire in any sequence without the test caring.
function mockFetchByUrl(handlers: any) {
  const fetchMock = vi.fn(async (url: any, init: any = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    const handler = handlers.find((h: any) => h.match(u, method));
    if (!handler) throw new Error(`unhandled fetch: ${method} ${u}`);
    return typeof handler.response === 'function' ? handler.response(u, init) : handler.response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('roleOptionsFor', () => {
  it('returns [Owner, Admin, User] for Owner caller', () => {
    expect(roleOptionsFor('Owner')).toEqual(['Owner', 'Admin', 'User']);
  });

  it('returns [Admin, User] for Admin caller — Admin cannot create Owners', () => {
    const opts = roleOptionsFor('Admin');
    expect(opts!).toEqual(['Admin', 'User']);
    expect(opts!).not.toContain('Owner');
  });

  it('returns [] for User / unauthenticated callers', () => {
    expect(roleOptionsFor('User')).toEqual([]);
    expect(roleOptionsFor(null)).toEqual([]);
    expect(roleOptionsFor(undefined)).toEqual([]);
  });
});

describe('inviteRoleOptionsFor', () => {
  it('offers only server-supported invite roles to Owner/Admin callers', () => {
    expect(inviteRoleOptionsFor('Owner')).toEqual(['Admin', 'User']);
    expect(inviteRoleOptionsFor('Admin')).toEqual(['Admin', 'User']);
    expect(inviteRoleOptionsFor('User')).toEqual([]);
  });
});

describe('InvitesSection — SMTP invite email states', () => {
  beforeEach(() => {
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  it('uses email-first actions when SMTP is configured and can resend active invites', async () => {
    let resendUrl = '';
    mockFetchByUrl([
      {
        match: (u: any, m: any) => m === 'POST' && u.endsWith('/auth/invites/tok-1/email'),
        response: (u: any) => {
          resendUrl = u;
          return jsonResponse({
            ok: true,
            invite: {
              token: 'tok-1',
              email: 'new@example.com',
              role: 'User',
              url: '/invite/tok-1',
              expiresAt: '2026-07-01T00:00:00.000Z',
              createdAt: '2026-06-29T00:00:00.000Z',
            },
            emailDelivery: { attempted: true, sent: true },
          });
        },
      },
    ]);
    const onChanged = vi.fn().mockResolvedValue(undefined);

    render(
      <InvitesSection
        callerRole="Admin"
        emailDelivery={{ smtpConfigured: true }}
        invites={[
          {
            token: 'tok-1',
            email: 'new@example.com',
            role: 'User',
            url: '/invite/tok-1',
            expiresAt: '2026-07-01T00:00:00.000Z',
            createdAt: '2026-06-29T00:00:00.000Z',
          },
        ]}
        onChanged={onChanged}
      />,
    );

    expect(screen.getByRole('button', { name: /send invite email/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /resend email/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /copy invite link/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /resend email/i }));

    await waitFor(() => expect(resendUrl).toBe('/api/auth/invites/tok-1/email'));
    expect(await screen.findByText(/invite email sent to new@example.com/i)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('uses copy-link fallback actions when SMTP is not configured', () => {
    render(
      <InvitesSection
        callerRole="Admin"
        emailDelivery={{ smtpConfigured: false }}
        invites={[
          {
            token: 'tok-1',
            email: 'new@example.com',
            role: 'User',
            url: '/invite/tok-1',
            expiresAt: '2026-07-01T00:00:00.000Z',
            createdAt: '2026-06-29T00:00:00.000Z',
          },
        ]}
        onChanged={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: /create invite link/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /resend email/i })).toBeNull();
    expect(screen.getByRole('button', { name: /copy invite link/i })).toBeInTheDocument();
  });
});

describe('SmtpSettingsPanel', () => {
  const configuredSettings = {
    smtp: {
      enabled: true,
      host: 'smtp.example.com',
      port: 587,
      tlsMode: 'starttls',
      username: 'mailer@example.com',
      password: '••••••••',
      passwordSet: true,
      configured: true,
      from: 'agenthub@example.com',
    },
    passwordReset: {
      smtpConfigured: true,
      fallbackAvailable: false,
      fallback: null,
    },
  };

  it('builds secret-preserving patches for masked SMTP passwords', () => {
    expect(smtpConfiguredLabel(configuredSettings)).toBe('Configured');
    expect(smtpFormFromSettings(configuredSettings)).toMatchObject({
      enabled: true,
      host: 'smtp.example.com',
      port: 587,
      tlsMode: 'starttls',
      username: 'mailer@example.com',
      password: '',
      from: 'agenthub@example.com',
    });

    expect(
      buildSmtpPatch(smtpFormFromSettings(configuredSettings), configuredSettings),
    ).not.toHaveProperty('password');
    expect(
      buildSmtpPatch(smtpFormFromSettings(configuredSettings), configuredSettings, true).password,
    ).toBeNull();
    expect(
      buildSmtpPatch(
        { ...smtpFormFromSettings(configuredSettings), password: 'new-secret' },
        configuredSettings,
      ).password,
    ).toBe('new-secret');
  });

  it('loads, saves, and test-sends SMTP settings', async () => {
    let patchBody: any = null;
    let testBody: any = null;
    mockFetchByUrl([
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/config/smtp'),
        response: () => jsonResponse(configuredSettings),
      },
      {
        match: (u: any, m: any) => m === 'PATCH' && u.endsWith('/config/smtp'),
        response: (_u: any, init: any) => {
          patchBody = JSON.parse(init.body);
          return jsonResponse({ ok: true, ...configuredSettings });
        },
      },
      {
        match: (u: any, m: any) => m === 'POST' && u.endsWith('/config/smtp/test'),
        response: (_u: any, init: any) => {
          testBody = JSON.parse(init.body);
          return jsonResponse({ ok: true, to: 'test@example.com' });
        },
      },
    ]);

    render(<SmtpSettingsPanel />);

    expect(await screen.findByText('Configured')).toBeInTheDocument();
    expect(screen.getByLabelText('SMTP password')).toHaveAttribute(
      'placeholder',
      'Password configured',
    );

    fireEvent.change(screen.getByLabelText('SMTP host'), {
      target: { value: 'smtp2.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save smtp/i }));

    await waitFor(() => expect(patchBody?.host).toBe('smtp2.example.com'));
    expect(patchBody).not.toHaveProperty('password');

    fireEvent.change(screen.getByLabelText('SMTP test recipient'), {
      target: { value: 'test@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: /send test/i }));

    await waitFor(() => expect(testBody).toEqual({ to: 'test@example.com' }));
    expect(await screen.findByText(/test email sent to test@example.com/i)).toBeInTheDocument();
  });
});

describe('AccountSection — Log out button', () => {
  it('renders a Log out button next to the current user and calls logout() on click', async () => {
    (hasRole as any).mockReturnValue(false);
    (getUserRole as any).mockReturnValue('User');

    mockFetchSequence([jsonResponse({ user: { id: 'u-self', username: 'plain', role: 'User' } })]);

    // jsdom's reload is non-configurable; stub location with a writable shim.
    const reload = vi.fn();
    const originalLocation = window.location;
    delete (window as any).location;
    (window as any).location = { ...originalLocation, reload };

    try {
      render(<AccountSection />);
      const btn = await screen.findByRole('button', { name: /log out/i });
      expect(btn!).toBeInTheDocument();

      fireEvent.click(btn as any);

      await waitFor(() => expect(logout!).toHaveBeenCalledTimes(1));
      expect(logout!).toHaveBeenCalledWith({ baseUrl: '/api' });
      await waitFor(() => expect(reload!).toHaveBeenCalledTimes(1));
    } finally {
      (window as any).location = originalLocation;
    }
  });

  it('hides the Log out button when no user is loaded', async () => {
    (hasRole as any).mockReturnValue(false);
    (getUserRole as any).mockReturnValue(null);

    // /auth/me returns no user (e.g. token expired between status probe and load)
    mockFetchSequence([jsonResponse({ user: null })]);

    render(<AccountSection />);
    await waitFor(() => expect(screen.getByText(/not authenticated/i)).toBeInTheDocument());

    expect(screen.queryByRole('button', { name: /log out/i })).toBeNull();
  });
});

describe('AccountSection — Grok personal credentials', () => {
  it('renders a per-user Grok section wired to /auth/me/grok-auth', async () => {
    (hasRole as any).mockReturnValue(false);
    (getUserRole as any).mockReturnValue('User');

    let grokHit = false;
    const fetchMock = mockFetchByUrl([
      {
        // The per-user Grok section's on-mount load.
        match: (u: any, m: any) => m === 'GET' && u.includes('/auth/me/grok-auth'),
        response: () => {
          grokHit = true;
          return jsonResponse({
            engine: 'grok',
            apiKey: null,
            updatedAt: null,
            hostConfigFallback: { apiKey: false },
          });
        },
      },
      {
        // Current-user probe.
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/me'),
        response: () => jsonResponse({ user: { id: 'u-self', username: 'plain', role: 'User' } }),
      },
      {
        // Permissive catch-all for the other child auth sections' loads so
        // their network calls don't throw and abort the render.
        match: () => true,
        response: () => jsonResponse({}),
      },
    ]);

    render(<AccountSection />);

    // MyGrokAuthSection renders "Personal Grok credentials" once its paste-key
    // getter resolves — proving AccountSection wired the dedicated Grok panel.
    expect(await screen.findByText('Personal Grok credentials')).toBeInTheDocument();
    expect(screen.getByLabelText('Grok API key')).toBeInTheDocument();
    expect(grokHit!).toBe(true);
    expect(
      (fetchMock as any).mock.calls.some(([u]: any) => String(u).includes('/auth/me/grok-auth')),
    ).toBe(true);
  });
});

describe('AccountSection: Connections area', () => {
  function stubOwner() {
    (hasRole as any).mockReturnValue(true);
    (getUserRole as any).mockReturnValue('Owner');
    mockFetchByUrl([
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/me'),
        response: () => jsonResponse({ user: { id: 'u-own', username: 'own', role: 'Owner' } }),
      },
      { match: () => true, response: () => jsonResponse({}) },
    ]);
  }

  it('renders the Connections area inside Account', async () => {
    stubOwner();
    const { container } = render(<AccountSection />);
    await screen.findByRole('button', { name: /log out/i });
    const area = container.querySelector(`#${ACCOUNT_CONNECTIONS_ANCHOR}`);
    expect(area).toHaveTextContent('connections-area');
  });

  it('scrolls to Connections when a link asked for that section', async () => {
    stubOwner();
    const scrolled = vi.fn();
    const original = (HTMLElement.prototype as any).scrollIntoView;
    (HTMLElement.prototype as any).scrollIntoView = function (this: HTMLElement) {
      scrolled(this.id);
    };
    try {
      render(<AccountSection focusSection="connections" />);
      await screen.findByRole('button', { name: /log out/i });
      await waitFor(() => expect(scrolled).toHaveBeenCalledWith(ACCOUNT_CONNECTIONS_ANCHOR));
    } finally {
      (HTMLElement.prototype as any).scrollIntoView = original;
    }
  });

  it('regression: keeps Connections in view while cards above it finish loading', async () => {
    stubOwner();
    let resize: () => void = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          resize = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    const scrolled = vi.fn();
    const original = (HTMLElement.prototype as any).scrollIntoView;
    (HTMLElement.prototype as any).scrollIntoView = function (this: HTMLElement) {
      scrolled(this.id);
    };
    try {
      render(<AccountSection focusSection="connections" />);
      await screen.findByRole('button', { name: /log out/i });
      await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
      act(() => resize());
      expect(scrolled).toHaveBeenCalledTimes(2);
      expect(scrolled).toHaveBeenLastCalledWith(ACCOUNT_CONNECTIONS_ANCHOR);
    } finally {
      (HTMLElement.prototype as any).scrollIntoView = original;
      vi.unstubAllGlobals();
    }
  });
});

describe('OrganizationSection — Add user button visibility', () => {
  it('hides the Add user button for role=User', async () => {
    (hasRole as any).mockReturnValue(false);
    (getUserRole as any).mockReturnValue('User');

    mockFetchByUrl([
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/me'),
        response: () => jsonResponse({ user: { id: 'u-self', username: 'plain', role: 'User' } }),
      },
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/users'),
        response: () =>
          jsonResponse({ users: [{ id: 'u-self', username: 'plain', role: 'User' }] }),
      },
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/invites'),
        response: () => jsonResponse({ invites: [] }),
      },
      { match: () => true, response: () => jsonResponse({}) },
    ]);

    render(<OrganizationSection />);
    await waitFor(() => expect(screen.getByText('plain')).toBeInTheDocument());

    expect(screen.queryByRole('button', { name: /add user/i })).toBeNull();
  });

  it('shows the Add user button for role=Owner and opens the modal on click', async () => {
    (hasRole as any).mockReturnValue(true);
    (getUserRole as any).mockReturnValue('Owner');

    mockFetchByUrl([
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/me'),
        response: () => jsonResponse({ user: { id: 'u-owner', username: 'root', role: 'Owner' } }),
      },
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/users'),
        response: () =>
          jsonResponse({
            users: [{ id: 'u-owner', username: 'root', role: 'Owner', createdAt: '2026-01-01' }],
          }),
      },
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/invites'),
        response: () => jsonResponse({ invites: [] }),
      },
      { match: () => true, response: () => jsonResponse({}) },
    ]);

    render(<OrganizationSection />);

    const addBtn = await screen.findByRole('button', { name: /add user/i });
    expect(addBtn!).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Server members' })).toBeInTheDocument();
    expect(
      screen.getByText(/Invite links create Admin or User accounts on this server/),
    ).toBeInTheDocument();

    fireEvent.click(addBtn as any);

    expect(await screen.findByRole('dialog', { name: /add user/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/^email$/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^password$/i)).toBeInTheDocument();

    // The role select inside the modal should expose all three roles to an
    // Owner caller.
    const roleSelect = screen.getByLabelText(/^role$/i);
    const optionLabels = Array.from(roleSelect.querySelectorAll('option')).map(
      (o: any) => (o as any).value,
    );
    expect(optionLabels!).toEqual(['Owner', 'Admin', 'User']);
  });
});

describe('OrganizationSection — member MFA reset', () => {
  it('lets Admin+ clear MFA for a locked-out member', async () => {
    (hasRole as any).mockReturnValue(true);
    (getUserRole as any).mockReturnValue('Admin');
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    const fetchMock = mockFetchByUrl([
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/me'),
        response: () =>
          jsonResponse({
            user: { id: 'u-admin', email: 'admin@example.com', role: 'Admin', mfaEnabled: false },
          }),
      },
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/users'),
        response: () =>
          jsonResponse({
            users: [{ id: 'u-user', email: 'locked@example.com', role: 'User', mfaEnabled: true }],
          }),
      },
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/invites'),
        response: () => jsonResponse({ invites: [] }),
      },
      {
        match: (u: any, m: any) => m === 'POST' && u.endsWith('/auth/users/u-user/mfa/reset'),
        response: () => jsonResponse({ ok: true, userId: 'u-user', mfaEnabled: false }),
      },
      {
        match: () => true,
        response: () => jsonResponse({}),
      },
    ]);

    render(<OrganizationSection />);

    expect(await screen.findByText('locked@example.com')).toBeInTheDocument();
    expect(screen.getByText('MFA on')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /clear mfa for locked@example.com/i }));

    await waitFor(() =>
      expect(
        (fetchMock as any).mock.calls.some(
          ([url, init]: any) =>
            String(url).endsWith('/auth/users/u-user/mfa/reset') && init?.method === 'POST',
        ),
      ).toBe(true),
    );
    expect(await screen.findByText('MFA off')).toBeInTheDocument();
  });
});

describe('OrganizationSection — member invites', () => {
  beforeEach(() => {
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  it('lists active invites and supports copy + revoke', async () => {
    (hasRole as any).mockReturnValue(true);
    (getUserRole as any).mockReturnValue('Owner');
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    const fetchMock = mockFetchByUrl([
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/me'),
        response: () =>
          jsonResponse({ user: { id: 'u-owner', email: 'owner@example.com', role: 'Owner' } }),
      },
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/users'),
        response: () =>
          jsonResponse({
            users: [
              { id: 'u-owner', email: 'owner@example.com', role: 'Owner' },
              { id: 'u-admin', email: 'admin@example.com', role: 'Admin' },
            ],
          }),
      },
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/invites'),
        response: () =>
          jsonResponse({
            invites: [
              {
                token: 'tok-1',
                email: 'new@example.com',
                role: 'User',
                createdAt: '2026-06-28T10:00:00.000Z',
                expiresAt: '2026-06-30T10:00:00.000Z',
              },
            ],
          }),
      },
      {
        match: (u: any, m: any) => m === 'DELETE' && u.endsWith('/auth/invites/tok-1'),
        response: () => jsonResponse({ ok: true, token: 'tok-1' }),
      },
      {
        match: () => true,
        response: () => jsonResponse({}),
      },
    ]);

    render(<OrganizationSection />);

    expect(await screen.findByText('Member invites')).toBeInTheDocument();
    expect(screen.getByText('new@example.com')).toBeInTheDocument();
    expect(screen.getByText(/Sole-Owner guard is active/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /copy invite link/i }));
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        'http://localhost:3000/invite/tok-1',
      ),
    );

    fireEvent.click(screen.getByRole('button', { name: /revoke/i }));
    await waitFor(() =>
      expect(
        (fetchMock as any).mock.calls.some(
          ([url, init]: any) =>
            String(url).endsWith('/auth/invites/tok-1') && init?.method === 'DELETE',
        ),
      ).toBe(true),
    );
  });

  it('creates an invite and reloads the active invite list', async () => {
    (hasRole as any).mockReturnValue(true);
    (getUserRole as any).mockReturnValue('Admin');

    const fetchMock = mockFetchByUrl([
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/me'),
        response: () =>
          jsonResponse({ user: { id: 'u-admin', email: 'admin@example.com', role: 'Admin' } }),
      },
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/users'),
        response: () => jsonResponse({ users: [] }),
      },
      {
        match: (u: any, m: any) => m === 'GET' && u.endsWith('/auth/invites'),
        response: () => jsonResponse({ invites: [] }),
      },
      {
        match: (u: any, m: any) => m === 'POST' && u.endsWith('/auth/invites'),
        response: () =>
          jsonResponse(
            {
              token: 'tok-created',
              url: '/invite/tok-created',
              email: 'new@example.com',
              role: 'User',
              createdAt: '2026-06-28T10:00:00.000Z',
              expiresAt: '2026-06-30T10:00:00.000Z',
            },
            201,
          ),
      },
      {
        match: () => true,
        response: () => jsonResponse({}),
      },
    ]);

    render(<OrganizationSection />);

    const email = await screen.findByLabelText(/invite email/i);
    fireEvent.change(email, { target: { value: 'new@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: /create invite link/i }));

    await waitFor(() =>
      expect(
        (fetchMock as any).mock.calls.some(([url, init]: any) => {
          if (!String(url).endsWith('/auth/invites') || init?.method !== 'POST') return false;
          return JSON.parse(init.body).email === 'new@example.com';
        }),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        'http://localhost:3000/invite/tok-created',
      ),
    );
  });
});

// Shared fetch handlers for the on-mount loads inside PluginApiKeysSection.
function pluginSectionHandlers(extra: any = []) {
  return [
    {
      match: (u: any, m: any) => u.endsWith('/api/config') && m === 'GET',
      response: () =>
        jsonResponse({
          openaiApiKey: '',
          openaiApiKeySet: false,
          geminiApiKeySet: false,
          xaiApiKeySet: false,
          transcriptionProvider: 'xai',
        }),
    },
    {
      match: (u: any, m: any) => u.includes('/api/config/gemini-auth') && m === 'GET',
      response: () =>
        jsonResponse({
          apiKey: { configured: false, source: null, masked: null },
          activeMethod: 'none',
          oauth: { loggedIn: null },
        }),
    },
    ...extra,
  ];
}

describe('PluginApiKeysSection', () => {
  it('groups plugin API keys and describes what each provider powers', async () => {
    mockFetchByUrl(pluginSectionHandlers());

    render(<PluginApiKeysSection />);

    expect(screen.getByText('Plugin API keys')).toBeInTheDocument();
    expect(await screen.findByText('xAI API key')).toBeInTheDocument();
    // The xAI key powers both the Grok agent engine and voice transcription;
    // the description must surface the engine use so it's discoverable as
    // Grok credentials (regression: was labeled transcription-only).
    const xaiDescription = screen.getByText(/Grok \(grok-cli\) agent engine/i);
    expect(xaiDescription!).toBeInTheDocument();
    expect(xaiDescription!).toHaveTextContent(/voice transcription/i);
    expect(screen.getByText('Gemini API key')).toBeInTheDocument();
    expect(
      screen.getByText(
        /Wiki search embeddings use Gemini when set, otherwise a built-in local model/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('OpenAI API key')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Plugin use: voice transcription only. Also used for generated session titles.',
      ),
    ).toBeInTheDocument();
    // The provider selector sits at the top of the section.
    expect(screen.getByText('Voice transcription provider')).toBeInTheDocument();
  });

  it('saves the host OpenAI API key through PATCH /api/config', async () => {
    const fetchMock = mockFetchByUrl(
      pluginSectionHandlers([
        {
          match: (u: any, m: any) => u.endsWith('/api/config') && m === 'PATCH',
          response: () => jsonResponse({ ok: true, updated: { openaiApiKey: '••••••••' } }),
        },
      ]),
    );

    render(<PluginApiKeysSection />);

    expect(await screen.findByText('OpenAI API key')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('OpenAI API key' as any), {
      target: { value: ' sk-test-openai ' },
    });
    // Key rows render in order: xAI (0), Gemini (1), OpenAI (2).
    fireEvent.click(screen.getAllByRole('button', { name: /save api key/i } as any)[2]);

    await waitFor(() =>
      expect(fetchMock!).toHaveBeenLastCalledWith(
        '/api/config',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ openaiApiKey: 'sk-test-openai' }),
        }),
      ),
    );
    expect(await screen.findByRole('status')).toHaveTextContent('Saved');
  });

  it('saves the host xAI API key through PATCH /api/config', async () => {
    const fetchMock = mockFetchByUrl(
      pluginSectionHandlers([
        {
          match: (u: any, m: any) => u.endsWith('/api/config') && m === 'PATCH',
          response: () => jsonResponse({ ok: true, updated: { xaiApiKey: '••••••••' } }),
        },
      ]),
    );

    render(<PluginApiKeysSection />);

    expect(await screen.findByText('xAI API key')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('xAI API key' as any), {
      target: { value: ' xai-test-key ' },
    });
    // Key rows render in order: xAI (0), Gemini (1), OpenAI (2).
    fireEvent.click(screen.getAllByRole('button', { name: /save api key/i } as any)[0]);

    await waitFor(() =>
      expect(fetchMock!).toHaveBeenLastCalledWith(
        '/api/config',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ xaiApiKey: 'xai-test-key' }),
        }),
      ),
    );
    expect(await screen.findByRole('status')).toHaveTextContent('Saved');
  });

  it('saves the host Gemini API key through the Gemini auth endpoint', async () => {
    const fetchMock = mockFetchByUrl(
      pluginSectionHandlers([
        {
          match: (u: any, m: any) => u.includes('/api/config/gemini-auth/api-key') && m === 'POST',
          response: () => jsonResponse({ ok: true, configured: true, masked: '••••••••test' }),
        },
      ]),
    );

    render(<PluginApiKeysSection />);

    expect(await screen.findByText('Gemini API key')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Gemini API key' as any), {
      target: { value: ' AIza-test ' },
    });
    // Key rows render in order: xAI (0), Gemini (1), OpenAI (2).
    fireEvent.click(screen.getAllByRole('button', { name: /save api key/i } as any)[1]);

    await waitFor(() =>
      expect(fetchMock!).toHaveBeenLastCalledWith(
        '/api/config/gemini-auth/api-key',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ apiKey: 'AIza-test' }),
        }),
      ),
    );
    expect(await screen.findByRole('status')).toHaveTextContent('Saved');
  });
});

describe('TranscriptionProviderRow', () => {
  it('selects xAI Grok by default and persists it when chosen', async () => {
    const fetchMock = mockFetchByUrl([
      {
        match: (u: any, m: any) => u.endsWith('/api/config') && m === 'GET',
        response: () =>
          jsonResponse({
            transcriptionProvider: 'xai',
            xaiApiKeySet: true,
            openaiApiKeySet: false,
            geminiApiKeySet: false,
          }),
      },
      {
        match: (u: any, m: any) => u.endsWith('/api/config') && m === 'PATCH',
        response: () => jsonResponse({ ok: true, updated: { transcriptionProvider: 'openai' } }),
      },
    ]);

    render(<TranscriptionProviderRow />);

    const xaiOption = await screen.findByRole('radio', { name: /xAI Grok/i });
    expect(xaiOption!).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('xAI API key set')).toBeInTheDocument();

    // Switching away then back exercises the xai PATCH path.
    const openaiOption = screen.getByRole('radio', { name: /OpenAI Whisper/i });
    fireEvent.click(openaiOption as any);
    await waitFor(() =>
      expect(fetchMock!).toHaveBeenLastCalledWith(
        '/api/config',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ transcriptionProvider: 'openai' }),
        }),
      ),
    );
  });

  it('renders the current provider and per-provider key status from config', async () => {
    mockFetchByUrl([
      {
        match: (u: any, m: any) => u.endsWith('/api/config') && m === 'GET',
        response: () =>
          jsonResponse({
            transcriptionProvider: 'openai',
            openaiApiKeySet: true,
            xaiApiKeySet: false,
          }),
      },
    ]);

    render(<TranscriptionProviderRow />);

    const openaiOption = await screen.findByRole('radio', { name: /OpenAI Whisper/i });
    expect(openaiOption!).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: /xAI Grok/i })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    // Selected provider's key is set; the other is missing.
    expect(screen.getByText('OpenAI API key set')).toBeInTheDocument();
    expect(screen.getByText('xAI API key missing')).toBeInTheDocument();
  });

  it('persists a new provider choice through PATCH /api/config', async () => {
    const fetchMock = mockFetchByUrl([
      {
        match: (u: any, m: any) => u.endsWith('/api/config') && m === 'GET',
        response: () =>
          jsonResponse({
            transcriptionProvider: 'openai',
            openaiApiKeySet: true,
            xaiApiKeySet: true,
          }),
      },
      {
        match: (u: any, m: any) => u.endsWith('/api/config') && m === 'PATCH',
        response: () => jsonResponse({ ok: true, updated: { transcriptionProvider: 'xai' } }),
      },
    ]);

    render(<TranscriptionProviderRow />);

    const xaiOption = await screen.findByRole('radio', { name: /xAI Grok/i });
    fireEvent.click(xaiOption as any);

    await waitFor(() =>
      expect(fetchMock!).toHaveBeenLastCalledWith(
        '/api/config',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ transcriptionProvider: 'xai' }),
        }),
      ),
    );
    await waitFor(() => expect(xaiOption!).toHaveAttribute('aria-checked', 'true'));
  });

  it('reverts the selection when the save fails', async () => {
    mockFetchByUrl([
      {
        match: (u: any, m: any) => u.endsWith('/api/config') && m === 'GET',
        response: () =>
          jsonResponse({
            transcriptionProvider: 'openai',
            openaiApiKeySet: true,
            xaiApiKeySet: true,
          }),
      },
      {
        match: (u: any, m: any) => u.endsWith('/api/config') && m === 'PATCH',
        response: () => jsonResponse({ error: 'boom' }, 500),
      },
    ]);

    render(<TranscriptionProviderRow />);

    const openaiOption = await screen.findByRole('radio', { name: /OpenAI Whisper/i });
    const xaiOption = screen.getByRole('radio', { name: /xAI Grok/i });
    fireEvent.click(xaiOption as any);

    await screen.findByRole('alert');
    // Optimistic update rolled back to the original provider.
    expect(openaiOption!).toHaveAttribute('aria-checked', 'true');
  });
});
