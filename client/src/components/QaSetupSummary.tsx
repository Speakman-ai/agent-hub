import { useQaSetup } from '@shared/hooks/useQaSetup';
import type { FinalizeQaSettings } from '@shared/utils/finalizeQa';
import { qaSetupSummaryLine, qaSetupView } from '@shared/utils/qaNextStep';
import { api } from '../utils/api';
import { subscribeQaUpdates } from '../utils/qaUpdates';

/** The project's QA level and next step in one line, for the QA page. */
export default function QaSetupSummary({
  projectId,
  settings,
  onOpenSettings,
}: {
  projectId: string;
  settings: FinalizeQaSettings | null | undefined;
  onOpenSettings: () => void;
}) {
  const refreshKey = `${settings?.mode}:${settings?.productionLikeData}`;
  const { data } = useQaSetup({ api, projectId, subscribe: subscribeQaUpdates, refreshKey });
  const line =
    data && qaSetupSummaryLine(qaSetupView({ settings, ...data, mayStart: data.link.mayStart }));
  if (!line) return null;
  return (
    <p className="text-xs text-gray-400" data-testid="qa-setup-summary">
      {line}{' '}
      <button
        type="button"
        onClick={onOpenSettings}
        className="whitespace-nowrap text-blue-400 hover:text-blue-300"
      >
        Open settings
      </button>
    </p>
  );
}
