import { useMemo } from 'react';
import {
  noUsableReviewEngineText,
  parseFinalizeReviewEngineChoice,
} from '@shared/utils/engineStartFailure';
import { api } from '../../utils/api';
import { clientMachineId } from '../../utils/clientMachine';
import { OtherEngineChoice } from '../OnDemandReviewBlock';

/**
 * Start Finalize again for a session after a machine review could not start
 * its engine. Finalize hands a desktop-run session to the Hub, and the Hub
 * run reviews with the picked engine.
 */
export function restartFinalizeWithEngine(
  target: { projectId: string; cardId: string | null; sessionId: string },
  engine: string,
  machineId?: string | null,
) {
  const body = {
    mode: 'full',
    machineId: machineId ?? clientMachineId() ?? undefined,
    reviewerEngine: engine,
  };
  return target.cardId
    ? api.startFinalizeRun(target.projectId, target.cardId, body)
    : api.startFinalizeRunForSession(target.projectId, target.sessionId, body);
}

/**
 * Review with another engine for a Finalize run whose machine review could
 * not start the reviewer's engine. The same picker as an on-demand review;
 * Finalize never switches engine on its own.
 */
export function FinalizeEngineChoice({
  projectId,
  cardId,
  sessionId,
  machine,
  engineChoices,
  machineId,
}: {
  projectId: string;
  cardId: string | null;
  sessionId: string;
  machine: string;
  engineChoices: string[];
  /** This client's machine id; defaults to the one the desktop app reports. */
  machineId?: string | null;
}) {
  return (
    <OtherEngineChoice
      sessionId={sessionId}
      choices={engineChoices}
      machine={machine}
      idPrefix="finalize-review"
      emptyText={noUsableReviewEngineText(machine)}
      // The review runs on the Hub, so there is no machine setting to keep.
      canRemember={false}
      onPick={(engine) =>
        restartFinalizeWithEngine({ projectId, cardId, sessionId }, engine, machineId)
      }
    />
  );
}

/**
 * A Finalize stop note whose machine review could not start the reviewer's
 * engine: the reason, then Review with another engine.
 */
export default function FinalizeReviewEngineBlock({
  message,
}: {
  message: { content?: string; metadata?: unknown };
}) {
  const choice = useMemo(
    () => parseFinalizeReviewEngineChoice(message.metadata),
    [message.metadata],
  );
  if (!choice) return null;
  return (
    <div
      className="my-2 rounded-lg border border-gray-800 bg-gray-900/60 px-3 py-2 text-xs text-gray-300"
      data-testid="finalize-review-engine-block"
    >
      <p className="whitespace-pre-wrap break-words">{message.content}</p>
      <FinalizeEngineChoice
        projectId={choice.projectId}
        cardId={choice.cardId}
        sessionId={choice.sessionId}
        machine={choice.machine}
        engineChoices={choice.engineChoices}
      />
    </div>
  );
}
