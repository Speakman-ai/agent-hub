import { useCallback, useEffect, useState } from 'react';
import type { InfraCardRulePatch, InfraCardRuleWire } from '../utils/infraAlerts.js';

/** The calls both clients' `api` objects have. Must keep its identity between renders. */
export interface InfraRuleCardsApi {
  listInfraAlertRules: (projectId: string) => Promise<{ rules: InfraCardRuleWire[] }>;
  updateInfraAlertRule: (
    projectId: string,
    ruleId: string,
    patch: InfraCardRulePatch,
  ) => Promise<InfraCardRuleWire>;
}

const messageOf = (err: unknown, fallback: string): string =>
  (err instanceof Error && err.message) || fallback;

/** Which alert rules of a project file cards. Mount it once per project (`key`). */
export function useInfraRuleCards(api: InfraRuleCardsApi, projectId: string) {
  /** Null until the first answer. */
  const [rules, setRules] = useState<InfraCardRuleWire[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    api.listInfraAlertRules(projectId).then(
      (answer) => {
        if (current) setRules(Array.isArray(answer?.rules) ? answer.rules : []);
      },
      (err) => {
        if (current) setError(messageOf(err, 'The alert rules could not be loaded.'));
      },
    );
    return () => {
      current = false;
    };
  }, [api, projectId]);

  const save = useCallback(
    async (ruleId: string, patch: InfraCardRulePatch) => {
      setSavingId(ruleId);
      setError(null);
      try {
        const saved = await api.updateInfraAlertRule(projectId, ruleId, patch);
        setRules((all) => all && all.map((rule) => (rule.id === ruleId ? saved : rule)));
      } catch (err) {
        setError(messageOf(err, 'The change could not be saved.'));
      } finally {
        setSavingId(null);
      }
    },
    [api, projectId],
  );

  return { rules, error, savingId, save };
}
