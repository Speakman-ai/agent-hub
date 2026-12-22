import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
  Text: 'Text',
  View: 'View',
}));
vi.mock('./GoogleConnectionSection', () => ({ default: () => 'google-connection' }));
vi.mock('./GitHubSettingsSection', () => ({ default: () => 'github-connection' }));
vi.mock('./OnePasswordConnectionSection', () => ({ default: () => 'onepassword-connection' }));
vi.mock('./GoogleOAuthConfigSection', () => ({ default: () => 'google-oauth-config' }));
const role = { admin: false };
vi.mock('../../utils/auth', () => ({ isAdminPlus: () => role.admin }));

import ConnectionsSection from './ConnectionsSection';
import { stripComments } from '@shared/sourceComments';

describe('mobile ConnectionsSection', () => {
  it('renders a Google card and a GitHub card', () => {
    const html = renderToStaticMarkup(<ConnectionsSection />);
    expect(html).toContain('Connections');
    expect(html).toContain('google-connection');
    expect(html).toContain('github-connection');
    expect(html.indexOf('google-connection')).toBeLessThan(html.indexOf('github-connection'));
  });

  it('renders the 1Password card after GitHub', () => {
    const html = renderToStaticMarkup(<ConnectionsSection />);
    expect(html).toContain('accessibilityLabel="1Password"');
    expect(html).toContain('onepassword-connection');
    expect(html.indexOf('github-connection')).toBeLessThan(html.indexOf('onepassword-connection'));
  });

  it('regression: decides with the shared isAdminPlus gate (covers servers without auth)', () => {
    const src = stripComments(
      'ConnectionsSection.tsx',
      readFileSync(fileURLToPath(new URL('./ConnectionsSection.tsx', import.meta.url)), 'utf8'),
    );
    expect(src).toContain('isAdminPlus()');
    expect(src).not.toContain("hasRole('Admin')");
  });

  it('hides the Google OAuth app config from regular users', () => {
    role.admin = false;
    expect(renderToStaticMarkup(<ConnectionsSection />)).not.toContain('google-oauth-config');
  });

  it('shows the Google OAuth app config to Admins and Owners inside the Google card', () => {
    role.admin = true;
    const html = renderToStaticMarkup(<ConnectionsSection />);
    expect(html).toContain('google-oauth-config');
    expect(html.indexOf('google-connection')).toBeLessThan(html.indexOf('google-oauth-config'));
    expect(html.indexOf('google-oauth-config')).toBeLessThan(html.indexOf('github-connection'));
    role.admin = false;
  });
});
