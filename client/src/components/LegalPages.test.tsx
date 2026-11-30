import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import LegalPage, { getLegalPageForPath } from './LegalPages';

describe('getLegalPageForPath', () => {
  it('matches the public legal routes, with or without a trailing slash', () => {
    expect(getLegalPageForPath('/privacy')).toBe('privacy');
    expect(getLegalPageForPath('/privacy/')).toBe('privacy');
    expect(getLegalPageForPath('/terms')).toBe('terms');
    expect(getLegalPageForPath('/terms/')).toBe('terms');
  });

  it('leaves every other path to the authenticated app', () => {
    expect(getLegalPageForPath('/')).toBeNull();
    expect(getLegalPageForPath('/privacy-settings')).toBeNull();
    expect(getLegalPageForPath('/projects/terms')).toBeNull();
  });
});

describe('LegalPage', () => {
  it('renders the privacy policy with the Google Limited Use disclosure', () => {
    render(<LegalPage kind="privacy" />);
    expect(screen.getByRole('heading', { level: 1, name: 'Privacy Policy' })).toBeInTheDocument();
    expect(screen.getByText(/including the Limited Use requirements/)).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Google API Services User Data Policy' }),
    ).toHaveAttribute('href', 'https://developers.google.com/terms/api-services-user-data-policy');
  });

  it('renders the terms of service', () => {
    render(<LegalPage kind="terms" />);
    expect(screen.getByRole('heading', { level: 1, name: 'Terms of Service' })).toBeInTheDocument();
  });
});
