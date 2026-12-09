import { useEffect, useMemo, useState } from 'react';
import { ListFilter, TriangleAlert } from 'lucide-react';
import { api } from '../../utils/api';
import {
  allowlistDraftErrors,
  allowlistDraftFrom,
  allowlistFromDraft,
  allowlistSuppressedCounts,
  hubAllowlistReason,
  readSecretsAllowlist,
  repoAllowlistSuppressedCount,
  secretsAllowlistActive,
  type AllowlistKind,
  type SecretsAllowlistConfig,
  type SecretsAllowlistDraft,
} from '@shared/utils/secretsAllowlist';

const LISTS: ReadonlyArray<{
  key: 'paths' | 'regexes' | 'stopwords';
  kind: AllowlistKind;
  label: string;
  help: string;
  placeholder: string;
}> = [
  {
    key: 'paths',
    kind: 'path',
    label: 'Paths',
    help: 'Go regular expressions matched against the repo-relative file path.',
    placeholder: '^docs/\n^test/fixtures/',
  },
  {
    key: 'regexes',
    kind: 'regex',
    label: 'Secret regexes',
    help: 'Go regular expressions matched against the secret itself.',
    placeholder: '(?i)example$',
  },
  {
    key: 'stopwords',
    kind: 'stopword',
    label: 'Stopwords',
    help: 'Suppress a secret that contains the word (any case, 4 or more characters).',
    placeholder: 'placeholder',
  },
];

/**
 * Secrets tab: the project's allowlist for known false positives. Matches
 * are not hidden; scans list them under Dismissed with an `allowlisted:`
 * reason, which is what the per-entry counts read.
 */
export function SecretsAllowlistPanel({
  projectId,
  project,
  refreshKey,
  saving,
  onSave,
}: {
  projectId: string;
  project: unknown;
  /** Changes when a scan finishes, so the counts are read again. */
  refreshKey: unknown;
  saving: boolean;
  onSave: (next: SecretsAllowlistConfig | null) => Promise<boolean>;
}) {
  const [dismissed, setDismissed] = useState<unknown[]>([]);
  useEffect(() => {
    let cancelled = false;
    api
      .listSecurityFindings(projectId, 'dismissed')
      .then((data: any) => {
        if (!cancelled) setDismissed(Array.isArray(data?.findings) ? data.findings : []);
      })
      .catch(() => {
        if (!cancelled) setDismissed([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, refreshKey]);

  const saved = useMemo(() => readSecretsAllowlist(project), [project]);
  const savedKey = JSON.stringify(saved);
  const [draft, setDraft] = useState<SecretsAllowlistDraft>(() => allowlistDraftFrom(saved));
  useEffect(() => {
    setDraft(allowlistDraftFrom(JSON.parse(savedKey) as SecretsAllowlistConfig));
  }, [savedKey]);

  const errors = Object.fromEntries(
    LISTS.map((l) => [l.key, allowlistDraftErrors(l.kind, draft[l.key])]),
  ) as Record<(typeof LISTS)[number]['key'], string[]>;
  const hasErrors = LISTS.some((l) => errors[l.key].length > 0);
  const next = allowlistFromDraft(draft);
  const dirty =
    JSON.stringify(next) !== JSON.stringify(allowlistFromDraft(allowlistDraftFrom(saved)));
  const counts = allowlistSuppressedCounts(dismissed);
  const active = secretsAllowlistActive(saved);

  return (
    <details
      data-testid="security-secrets-allowlist"
      className="border-b border-gray-800 bg-gray-900/20 text-[11px]"
    >
      <summary className="px-4 py-2 cursor-pointer text-gray-300 flex items-center gap-2">
        <ListFilter size={12} className="text-gray-400" />
        Allowlist
        <span
          data-testid="security-secrets-allowlist-status"
          className={`text-[10px] px-1.5 py-0.5 rounded border ${
            active ? 'border-amber-700/60 text-amber-300' : 'border-gray-700 text-gray-500'
          }`}
        >
          {active ? 'Active' : 'Off'}
        </span>
        <span className="text-gray-500">
          Suppress known false positives. Matches are listed under Dismissed after the next scan.
        </span>
      </summary>
      <div className="px-4 pb-3 space-y-3">
        <label className="flex items-start gap-1.5 text-gray-300 cursor-pointer">
          <input
            type="checkbox"
            checked={draft.useRepoAllowlist}
            disabled={saving}
            onChange={() => setDraft((d) => ({ ...d, useRepoAllowlist: !d.useRepoAllowlist }))}
            data-testid="security-secrets-allowlist-repo"
            className="mt-0.5 accent-amber-500"
          />
          <span>
            Use the repo&apos;s .gitleaks.toml allowlist
            {saved.useRepoAllowlist ? (
              <span
                className="ml-2 text-gray-500"
                data-testid="security-secrets-allowlist-repo-count"
              >
                {repoAllowlistSuppressedCount(counts)} suppressed
              </span>
            ) : null}
            <span className="flex items-start gap-1 mt-0.5 text-amber-300/90">
              <TriangleAlert size={11} className="mt-0.5 shrink-0" />
              Anyone who can push to the default branch can then hide secrets. Only its [allowlist]
              paths, regexes and stopwords are used; [extend], rules and patterns that match
              everything are ignored.
            </span>
          </span>
        </label>
        {LISTS.map((l) => (
          <div key={l.key}>
            <div className="text-gray-300">{l.label}</div>
            <div className="text-gray-500 mb-1">{l.help} One per line.</div>
            <textarea
              value={draft[l.key]}
              disabled={saving}
              onChange={(e) => {
                const value = e.target.value;
                setDraft((d) => ({ ...d, [l.key]: value }));
              }}
              placeholder={l.placeholder}
              rows={3}
              spellCheck={false}
              data-testid={`security-secrets-allowlist-${l.key}`}
              className="w-full font-mono text-[11px] bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200"
            />
            {errors[l.key].map((err) => (
              <div
                key={err}
                className="text-red-400"
                data-testid="security-secrets-allowlist-error"
              >
                {err}
              </div>
            ))}
            {(saved[l.key] ?? []).length ? (
              <ul className="mt-1 text-gray-500">
                {(saved[l.key] ?? []).map((pattern) => (
                  <li key={pattern} data-testid="security-secrets-allowlist-count">
                    <span className="font-mono text-gray-400">{pattern}</span>{' '}
                    {counts.get(hubAllowlistReason(l.kind, pattern)) ?? 0} suppressed
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ))}
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={saving || hasErrors || !dirty}
            onClick={() => {
              void onSave(next);
            }}
            data-testid="security-secrets-allowlist-save"
            className="text-xs px-3 py-1.5 rounded border border-blue-700/60 text-blue-300 hover:bg-blue-500/10 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Save allowlist
          </button>
          <span className="text-gray-500">Changes apply on the next secrets scan.</span>
        </div>
      </div>
    </details>
  );
}
