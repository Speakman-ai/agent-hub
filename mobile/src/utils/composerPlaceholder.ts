/** Placeholder for the mobile composer. A mode-specific one (Orchestrate) wins over Consult. */
export function composerPlaceholderText({
  disabled,
  disabledReason,
  consultMode,
  composerPlaceholder,
}: {
  disabled?: boolean;
  /** Why the composer is off, e.g. the session's machine is offline. Wins over the rest. */
  disabledReason?: string | null;
  consultMode?: boolean;
  composerPlaceholder?: string | null;
}): string {
  if (disabledReason) return disabledReason;
  if (disabled) return 'Waiting...';
  if (composerPlaceholder) return composerPlaceholder;
  return consultMode ? 'Consult on Agent Hub…' : 'Message...';
}
