import { Cloud, Sparkles } from 'lucide-react';

/**
 * Cloud tab when the project has no AWS monitoring profile: the cloud scan
 * reuses the Infrastructure profile, so that is where the user connects AWS.
 */
export function ConnectAwsEmptyState({
  onOpenInfrastructure,
}: {
  onOpenInfrastructure?: () => void;
}) {
  return (
    <div
      data-testid="security-cloud-connect"
      className="flex flex-col items-center justify-center text-center text-gray-500 py-16 px-6"
    >
      <Cloud size={36} className="mb-3 text-gray-700" />
      <p className="text-sm text-gray-300">Connect AWS in Infrastructure</p>
      <p className="text-xs text-gray-500 mt-1 max-w-md">
        Cloud checks use the project&apos;s AWS monitoring profile and its regions. Designate a
        profile on the Infrastructure page, then scan Cloud here.
      </p>
      {onOpenInfrastructure ? (
        <button
          type="button"
          onClick={onOpenInfrastructure}
          data-testid="security-cloud-connect-link"
          className="mt-3 text-xs px-3 py-1.5 rounded border border-blue-700/60 text-blue-300 hover:bg-blue-500/10 transition-colors"
        >
          Open Infrastructure
        </button>
      ) : null}
    </div>
  );
}

/** AI triage switch with what it does spelled out, since it sends code to an agent. */
export function AiTriageToggle({
  enabled,
  saving,
  onChange,
}: {
  enabled: boolean;
  saving: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div
      data-testid="security-ai-triage"
      className="px-4 py-2 border-b border-gray-800 bg-gray-900/20 flex items-start gap-2 text-[11px]"
    >
      <label className="inline-flex items-center gap-1.5 text-gray-300 cursor-pointer whitespace-nowrap">
        <input
          type="checkbox"
          checked={enabled}
          disabled={saving}
          onChange={() => onChange(!enabled)}
          data-testid="security-ai-triage-toggle"
          className="accent-violet-500"
        />
        <Sparkles size={12} className="text-violet-300" />
        AI triage
      </label>
      <span
        data-testid="security-ai-triage-status"
        className="text-[10px] px-1.5 py-0.5 rounded border border-gray-700 text-gray-400 whitespace-nowrap"
      >
        Not active yet
      </span>
      <span className="text-gray-500">
        When AI triage is added to scans, it will send high and critical code, secret and IaC
        findings with the nearby code to this project&apos;s agent for an advisory verdict and
        explanation, and never dismiss a finding. Scans do not use this setting yet, so nothing is
        sent while it is on.
      </span>
    </div>
  );
}
