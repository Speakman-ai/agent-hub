import React from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: any) => styles },
  Text: 'Text',
  View: 'View',
}));
vi.mock('./MfaSettingsSection', () => ({ default: () => 'mfa-section' }));
vi.mock('./MyCliKeysSection', () => ({ default: () => 'cli-keys-section' }));
vi.mock('./MembersSection', () => ({ default: () => 'members-section' }));
vi.mock('./GoogleConnectionSection', () => ({ default: () => 'google-connection' }));
vi.mock('./GitHubSettingsSection', () => ({ default: () => 'github-connection' }));

import AccountSection from './AccountSection';

describe('mobile AccountSection', () => {
  it('keeps personal credentials but not the accounts moved to Connections', () => {
    const html = renderToStaticMarkup(<AccountSection />);
    expect(html).toContain('mfa-section');
    expect(html).toContain('cli-keys-section');
    expect(html).not.toContain('google-connection');
    expect(html).not.toContain('github-connection');
  });

  it('is the Account tab SettingsScreen renders, with no inline Google or GitHub section', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../../screens/SettingsScreen.tsx', import.meta.url)),
      'utf8',
    );
    expect(src).toContain("import AccountSection from '../components/settings/AccountSection';");
    expect(src).toContain("{tab === 'account' && <AccountSection />}");
    expect(src).not.toMatch(/function AccountSection\(/);
    expect(src).not.toContain('GoogleConnectionSection');
    expect(src).not.toContain('GitHubSettingsSection');
  });
});
