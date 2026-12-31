import { useCallback, useEffect, useRef, useState } from 'react';
import {
  agentChatReadinessFor,
  type AgentChatReadiness,
  type SetupSettingsView,
} from '@shared/utils/desktopSetup';
import { fetchEngineChecks, type EngineChecks } from '../utils/desktopSetup';
import { SetupRowView } from './DesktopSetup';

export interface AgentChatReadinessState {
  readiness: AgentChatReadiness | null;
  /** Composer text when agent chat cannot run; null when it can or may. */
  block: string | null;
  recheck: () => void;
  rechecking: boolean;
}

/**
 * Whether agent chat can run for a session engine on this computer, from the
 * same start check as first-run setup. Pass `enabled` false (always ready) for
 * a session whose turns run elsewhere (`sessionTurnsRunHere`).
 */
export function useAgentChatReadiness(
  engine: string | null | undefined,
  enabled: boolean,
  load: (recheck: boolean) => Promise<EngineChecks> = (recheck) => fetchEngineChecks({ recheck }),
): AgentChatReadinessState {
  const [checks, setChecks] = useState<EngineChecks | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const loadRef = useRef(load);
  loadRef.current = load;
  const active = enabled && !!engine;

  // Only the latest request may update state: an older one finishing late
  // must not restore a stale result that blocks or unblocks the composer.
  const generation = useRef(0);
  const run = useCallback(async (recheck: boolean) => {
    const mine = ++generation.current;
    setRechecking(true);
    let next: EngineChecks | null = null;
    try {
      next = await loadRef.current(recheck);
    } catch {
      // A failed check must not block chat.
      next = null;
    }
    if (mine !== generation.current) return;
    setChecks(next);
    setRechecking(false);
  }, []);

  useEffect(() => {
    if (active) void run(false);
  }, [active, engine, run]);

  if (!active || !checks || !engine) {
    return { readiness: null, block: null, recheck: () => void run(true), rechecking };
  }
  const readiness = agentChatReadinessFor(engine, {
    engines: checks.engines,
    providerKeyPresent: false,
    importSourceFound: false,
    platform: checks.platform,
  });
  return {
    readiness,
    block: readiness.ready === false ? 'Agent chat needs the step above on this computer.' : null,
    recheck: () => void run(true),
    rechecking,
  };
}

/** The checklist row for what agent chat needs, above the composer. */
export default function AgentChatReadinessRow({
  state,
  onOpenSettings,
}: {
  state: AgentChatReadinessState;
  onOpenSettings: (view: SetupSettingsView) => void;
}) {
  // Unknown sign-in may well work; only a definite gap is shown here.
  const row = state.readiness?.row;
  if (!row || state.readiness?.ready !== false) return null;
  return (
    <div className="mx-3 mb-2" data-testid="agent-chat-readiness">
      <SetupRowView
        row={row}
        actions={{ onOpenSettings }}
        onRecheck={state.recheck}
        rechecking={state.rechecking}
      />
    </div>
  );
}
