import { AUTOMATIC_FIX_LABEL, automaticFixOf } from '../../utils/securityScanner';

/** How the automatic fix of a critical finding stands, or why none was started. */
export default function AutomaticFixNote({ finding }: { finding: unknown }) {
  const fix = automaticFixOf(finding);
  if (!fix) return null;
  return (
    <p
      className="break-words text-xs text-amber-200"
      data-testid="finding-automatic-fix"
      data-state={fix.state}
    >
      <span className="font-medium">{AUTOMATIC_FIX_LABEL}</span> {fix.text}
    </p>
  );
}
