/**
 * Widths at which the app top bar has room for its actions (connection status,
 * inbox, bug report) beside the centered view switch. The desktop title bar also
 * reserves window-control insets, so it needs more. Below these widths the
 * controls stay in the sidebar. Each query and its Tailwind class must agree.
 */
export function topBarActionsQuery(desktop: boolean) {
  return desktop ? '(min-width: 1024px)' : '(min-width: 768px)';
}

export const TOP_BAR_ACTIONS_SHOWN = { desktop: 'lg:flex', web: 'md:flex' } as const;
