import { Cloud, Sparkles, Wrench } from 'lucide-react';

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
      <span className="text-gray-500">
        Each scan sends open high and critical code, secret and IaC findings that have no verdict
        yet, with the nearby code, to this project&apos;s agent for an advisory verdict and
        explanation, a limited number per scan. It never dismisses a finding. The agent must run on
        Claude Code.
      </span>
    </div>
  );
}

/**
 * Per-tab Auto-fix switch. It only takes effect while the Auto-fix setting in
 * the header is on, so the copy says so.
 */
export function AutofixTabToggle({
  label,
  enabled,
  saving,
  onChange,
}: {
  label: string;
  enabled: boolean;
  saving: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div
      data-testid="security-autofix-tab"
      className="px-4 py-2 border-b border-gray-800 bg-gray-900/20 flex items-start gap-2 text-[11px]"
    >
      <label className="inline-flex items-center gap-1.5 text-gray-300 cursor-pointer whitespace-nowrap">
        <input
          type="checkbox"
          checked={enabled}
          disabled={saving}
          onChange={() => onChange(!enabled)}
          data-testid="security-autofix-tab-toggle"
          className="accent-emerald-500"
        />
        <Wrench size={12} className="text-emerald-300" />
        Auto-fix {label}
      </label>
      <span className="text-gray-500">
        While Auto-fix is on, each scan hands this tab's open findings that no fix session has had
        yet to a fix session, the same one Autofix starts. A finding that comes back is handed
        again.
      </span>
    </div>
  );
}
