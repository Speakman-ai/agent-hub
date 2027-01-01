import {
  AUTOMATIC_FIX_LABEL,
  automaticFixOf,
  findingStateNote,
  FIX_SCANS_LABEL,
  fixScanLines,
} from '../../utils/securityScanner';

/** How the fix of a finding stands, why, and what the scans since its merge saw. */
export default function AutomaticFixNote({ finding }: { finding: unknown }) {
  const fix = automaticFixOf(finding);
  const note = findingStateNote(finding);
  const scans = fixScanLines(finding);
  return (
    <>
      {fix ? (
        <p
          className="break-words text-xs text-amber-200"
          data-testid="finding-automatic-fix"
          data-state={fix.state}
        >
          <span className="font-medium">{AUTOMATIC_FIX_LABEL}</span> {fix.text}
        </p>
      ) : null}
      {note ? (
        <p className="break-words text-xs text-gray-300" data-testid="finding-state-note">
          {note}
        </p>
      ) : null}
      {scans.length > 0 ? (
        <div className="text-xs text-gray-400" data-testid="finding-fix-scans">
          <p>{FIX_SCANS_LABEL}</p>
          <ul className="list-disc pl-4">
            {scans.map(({ at, text }) => (
              <li key={at} className="break-words">
                {new Date(at).toLocaleString()}: {text}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}
