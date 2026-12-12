import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import TopBarStatusActions from './TopBarStatusActions';

vi.mock('./NotificationBell', () => ({
  default: (props: any) => <button data-testid={props.testIdPrefix}>bell</button>,
}));
vi.mock('./BugReportButton', () => ({
  default: () => <button data-testid="bug-report">bug</button>,
}));

const base = {
  projects: [],
  onOpenNotificationTarget: vi.fn(),
  onOpenNotificationSettings: vi.fn(),
};

describe('TopBarStatusActions', () => {
  it('shows status, then the bell, then bug report', () => {
    const { container } = render(<TopBarStatusActions {...base} connected reconnecting={false} />);
    const status = screen.getByTestId('topbar-connection-status');
    expect(status).toHaveAttribute('title', 'Connected');
    expect(status).toHaveClass('text-emerald-400');
    expect(Array.from(container.children).map((el) => el.getAttribute('data-testid'))).toEqual([
      'topbar-connection-status',
      'topbar-notification-bell',
      'bug-report',
    ]);
  });

  it('labels a reconnecting and a dropped socket', () => {
    const { rerender } = render(<TopBarStatusActions {...base} connected={false} reconnecting />);
    expect(screen.getByTestId('topbar-connection-status')).toHaveAttribute(
      'title',
      'Reconnecting…',
    );
    rerender(<TopBarStatusActions {...base} connected={false} reconnecting={false} />);
    expect(screen.getByTestId('topbar-connection-status')).toHaveAttribute('title', 'Disconnected');
  });
});
