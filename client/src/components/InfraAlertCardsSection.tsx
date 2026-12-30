import { Loader2, SquareKanban } from 'lucide-react';
import {
  INFRA_CARD_SEVERITY_OPTIONS,
  INFRA_RULE_CARDS_COPY as COPY,
  infraRuleCardHint,
  infraRuleCondition,
  type InfraAlertSeverity,
  type InfraCardRulePatch,
  type InfraCardRuleWire,
} from '@shared/utils/infraAlerts';
import { signalSettings, type SignalSettings } from '@shared/utils/signals';
import { useInfraRuleCards } from '@shared/hooks/useInfraRuleCards';
import { api } from '../utils/api';

interface ProjectWithSignals {
  id: string;
  signals?: SignalSettings | null;
}

/** Which infra alert rules file a card on the board. */
export default function InfraAlertCardsSection({ project }: { project: ProjectWithSignals }) {
  return <RuleCards key={project.id} project={project} />;
}

function RuleCards({ project }: { project: ProjectWithSignals }) {
  const { rules, error, savingId, save } = useInfraRuleCards(api, project.id);
  const sourceOn = signalSettings(project).sources.infraAlerts.fileCards;

  return (
    <section
      className="rounded-xl border border-gray-800 bg-gray-900/40 p-4"
      data-testid="infra-alert-cards"
    >
      <div className="flex items-center gap-2 mb-1">
        <SquareKanban size={15} className="text-blue-400" />
        <h3 className="text-sm font-medium text-gray-200">{COPY.title}</h3>
      </div>
      <p className="text-xs text-gray-500 mb-3">{COPY.intro}</p>
      {!sourceOn && (
        <p className="text-xs text-amber-400 mb-3" data-testid="infra-alert-cards-off">
          {COPY.sourceOff}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-400 mb-2">
          {error}
        </p>
      )}
      {!rules && !error && <Loader2 size={15} className="animate-spin text-gray-500" />}
      {rules?.length === 0 && <p className="text-xs text-gray-500">{COPY.empty}</p>}
      <ul className="space-y-3">
        {rules?.map((rule) => (
          <RuleRow
            key={rule.id}
            rule={rule}
            disabled={!sourceOn || savingId !== null}
            onChange={(patch) => void save(rule.id, patch)}
          />
        ))}
      </ul>
    </section>
  );
}

function RuleRow({
  rule,
  disabled,
  onChange,
}: {
  rule: InfraCardRuleWire;
  disabled: boolean;
  onChange: (patch: InfraCardRulePatch) => void;
}) {
  const hint = infraRuleCardHint(rule);
  return (
    <li className="flex flex-wrap items-center gap-3" data-testid={`infra-alert-card-${rule.id}`}>
      <button
        type="button"
        role="switch"
        aria-checked={rule.fileCard}
        aria-label={COPY.switchLabel(rule)}
        disabled={disabled}
        onClick={() => onChange({ fileCard: !rule.fileCard })}
        className={`relative inline-flex h-5 w-9 flex-shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
          rule.fileCard ? 'bg-emerald-600' : 'bg-gray-600'
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
            rule.fileCard ? 'translate-x-4' : 'translate-x-0.5'
          }`}
        />
      </button>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm text-gray-200">
          {rule.name} <span className="text-xs text-gray-500">{rule.severity}</span>
        </p>
        <p className="truncate text-xs text-gray-500">{infraRuleCondition(rule)}</p>
        {hint && <p className="text-xs text-amber-400">{hint}</p>}
      </div>
      {rule.fileCard && (
        <select
          aria-label={COPY.severityLabel(rule)}
          value={rule.cardSeverity}
          disabled={disabled}
          onChange={(e) => onChange({ cardSeverity: e.target.value as InfraAlertSeverity })}
          className="rounded-lg border border-gray-700 bg-gray-900 px-2 py-1 text-xs text-gray-200 disabled:opacity-50"
        >
          {INFRA_CARD_SEVERITY_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )}
    </li>
  );
}
