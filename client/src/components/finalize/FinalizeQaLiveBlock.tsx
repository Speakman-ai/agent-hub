import { showsLiveFinalizeQa } from '@shared/utils/finalizeQaProgress';
import { useFinalizeRun } from '../../hooks/useFinalizeRun';
import { FinalizeQaRound, FinalizeQaRoundFrame } from './blocks/FinalizeQaRoundBlock';

/**
 * The QA round of the running Finalize run. It starts beside the CI checks, so
 * it can show together with their live block. The round's timeline message
 * replaces it once the round is over.
 */
export default function FinalizeQaLiveBlock({ sessionId }: { sessionId: string }) {
  const { run, qaProgress } = useFinalizeRun({ sessionId });
  if (!showsLiveFinalizeQa(qaProgress, run)) return null;
  return (
    <FinalizeQaRoundFrame testId="finalize-qa-live-block" live>
      <FinalizeQaRound progress={qaProgress} sessionId={sessionId} />
    </FinalizeQaRoundFrame>
  );
}
