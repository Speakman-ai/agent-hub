import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Trash2 } from 'lucide-react';
import {
  groupApprovalRules,
  groupCommandApprovalRules,
  ruleEffectLabel,
  type ApprovalRuleWire,
  type CommandApprovalRuleWire,
} from '@shared/utils/approvals';
import { api, type BrowserProfileWire } from '../utils/api';
import { formatPolicyDomain } from '@shared/utils/desktopAppPolicy';

/** Settings → Approvals: the rules "Always allow" saved, with delete. */
export default function ApprovalRulesSection() {
  const [rules, setRules] = useState<ApprovalRuleWire[] | null>(null);
  const [commandRules, setCommandRules] = useState<CommandApprovalRuleWire[] | null>(null);
  const [profiles, setProfiles] = useState<BrowserProfileWire[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await api.listApprovalRules();
      setRules(res.rules);
      setCommandRules(res.commandRules ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load approval rules');
      setRules((prev) => prev ?? []);
      setCommandRules((prev) => prev ?? []);
    }
    // Profile names only label the groups; rules still show without them.
    api
      .getMyBrowserProfiles()
      .then((res) => setProfiles(res.profiles))
      .catch(() => {});
  }, []);

  useEffect(() => {
    void load();
    // Rules are saved from approval cards elsewhere and nothing broadcasts them,
    // so pick up new ones when the person comes back to this window.
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  const groups = useMemo(() => groupApprovalRules(rules ?? [], profiles), [rules, profiles]);
  const commandGroups = useMemo(
    () => groupCommandApprovalRules(commandRules ?? []),
    [commandRules],
  );

  async function removeCommandRule(rule: CommandApprovalRuleWire, projectLabel: string) {
    if (
      !window.confirm(
        `Stop always allowing ${rule.tool} ${rule.ruleKey} in ${projectLabel}? The agent will ask you again next time.`,
      )
    ) {
      return;
    }
    setBusy(rule.id);
    setError(null);
    try {
      await api.deleteApprovalRule(rule.id);
      setCommandRules((prev) => (prev ?? []).filter((r) => r.id !== rule.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove rule');
    } finally {
      setBusy(null);
    }
  }

  async function remove(rule: ApprovalRuleWire) {
    if (
      !window.confirm(
        `Stop always allowing "${rule.action}" on ${formatPolicyDomain(rule.domain)}? The agent will ask you again next time.`,
      )
    ) {
      return;
    }
    setBusy(rule.id);
    setError(null);
    try {
      await api.deleteApprovalRule(rule.id);
      setRules((prev) => (prev ?? []).filter((r) => r.id !== rule.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete rule');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4" data-testid="approval-rules">
      <div>
        <h3 className="text-lg font-semibold">Approvals</h3>
        <p className="text-sm text-gray-400">
          Actions you told an agent it may always take on a site. Delete a rule and the agent asks
          you again before that action.
        </p>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-800 bg-red-950/40 px-3 py-2 text-sm text-red-300"
        >
          {error}
        </div>
      )}

      {rules === null && (
        <div className="flex items-center gap-2 text-sm text-gray-400">
          <Loader2 size={14} className="animate-spin" /> Loading approval rules…
        </div>
      )}

      {rules !== null && rules.length === 0 && !error && (
        <p className="text-sm text-gray-500" data-testid="approval-rules-empty">
          No remembered approvals. Choose Always allow when answering an approval to add one.
        </p>
      )}

      {groups.map((group) => (
        <section
          key={group.profileId}
          className="rounded-lg border border-gray-800 bg-gray-900/40"
          data-testid={`approval-rules-profile-${group.profileId}`}
        >
          <header className="border-b border-gray-800 px-4 py-3">
            <h4 className="text-sm font-semibold text-gray-200">{group.label}</h4>
          </header>
          <ul className="divide-y divide-gray-800">
            {group.rules.map((rule) => (
              <li
                key={rule.id}
                className="flex items-center justify-between gap-3 px-4 py-3"
                data-testid={`approval-rule-${rule.id}`}
              >
                <div className="min-w-0">
                  <div className="truncate text-sm text-gray-200">
                    {rule.action} <span className="text-gray-500">on</span>{' '}
                    {formatPolicyDomain(rule.domain)}
                  </div>
                  <div className="text-xs text-gray-500">{ruleEffectLabel(rule.effect)}</div>
                </div>
                <button
                  type="button"
                  onClick={() => void remove(rule)}
                  disabled={busy !== null}
                  aria-label={`Delete rule ${rule.action} on ${formatPolicyDomain(rule.domain)}`}
                  className="inline-flex items-center gap-1 rounded-md border border-red-900 px-2 py-1 text-xs text-red-300 hover:bg-red-950/50 disabled:opacity-50"
                >
                  {busy === rule.id ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Trash2 size={12} />
                  )}
                  Delete
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}

      <div className="space-y-3 pt-2" data-testid="command-rules">
        <div>
          <h4 className="text-base font-semibold">Command rules</h4>
          <p className="text-sm text-gray-400">
            Tools you told an agent it may always run in a project with Ask before commands on.
            Remove a rule and the agent asks you again.
          </p>
        </div>

        {commandRules !== null && commandRules.length === 0 && !error && (
          <p className="text-sm text-gray-500" data-testid="command-rules-empty">
            No saved command approvals. Choosing Always allow on an Ask before commands approval
            saves one here.
          </p>
        )}

        {commandGroups.map((group) => (
          <section
            key={group.projectId}
            className="rounded-lg border border-gray-800 bg-gray-900/40"
            data-testid={`command-rules-project-${group.projectId}`}
          >
            <header className="border-b border-gray-800 px-4 py-3">
              <h5 className="text-sm font-semibold text-gray-200">{group.label}</h5>
            </header>
            <ul className="divide-y divide-gray-800">
              {group.rules.map((rule) => (
                <li
                  key={rule.id}
                  className="flex items-center justify-between gap-3 px-4 py-3"
                  data-testid={`command-rule-${rule.id}`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 rounded bg-gray-800 px-1.5 py-0.5 text-xs text-gray-300">
                      {rule.tool}
                    </span>
                    <code className="truncate font-mono text-sm text-gray-200" title={rule.ruleKey}>
                      {rule.ruleKey}
                    </code>
                  </div>
                  <button
                    type="button"
                    onClick={() => void removeCommandRule(rule, group.label)}
                    disabled={busy !== null}
                    aria-label={`Remove rule ${rule.tool} ${rule.ruleKey} in ${group.label}`}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-red-900 px-2 py-1 text-xs text-red-300 hover:bg-red-950/50 disabled:opacity-50"
                  >
                    {busy === rule.id ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <Trash2 size={12} />
                    )}
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
