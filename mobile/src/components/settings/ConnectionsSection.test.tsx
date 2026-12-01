import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: any) => styles },
  Text: 'Text',
  View: 'View',
}));
vi.mock('./GoogleConnectionSection', () => ({ default: () => 'google-connection' }));
vi.mock('./GitHubSettingsSection', () => ({ default: () => 'github-connection' }));
vi.mock('./OnePasswordConnectionSection', () => ({ default: () => 'onepassword-connection' }));

import ConnectionsSection from './ConnectionsSection';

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
});
