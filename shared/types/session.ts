/** JSON wire shape for session lifecycle state (persisted in sessions.state). */
export type SessionState =
  | 'waiting_for_user_input'
  | 'needs_input'
  | 'working'
  | 'waiting_on_background'
  | 'polling'
  | 'running_tests'
  | 'running_qa'
  | 'waiting_to_land'
  | 'reviewing'
  | 'pending_checks'
  | 'pending_push'
  | 'pushed'
  | 'merged'
  | 'epic_complete';

export interface SessionStateMeta {
  label: string;
  short: string;
  icon: string;
  color: string;
  anim: 'spin' | 'pulse' | 'none';
}

/** Why a session in the `needs_input` state is waiting on the human. */
export type NeedsInputKind =
  | 'question'
  | 'credential'
  | 'approval'
  | 'sign_in'
  | 'review_disputed'
  | 'review_not_converging'
  | 'acceptance_cases';

export interface SessionStateSignals {
  /** Set when the session has stopped to wait on the human; wins over every other signal. */
  needsInput?: NeedsInputKind | null;
  finalizeStatus?: string | null;
  /** The run's phase, which tells QA apart from the checks while it is `running`. */
  finalizePhase?: string | null;
  hasActiveTask?: boolean;
  /**
   * A worker this session started (`spawned_from_session_id`, at any depth) has
   * a live turn. Orchestrate chats and epic managers read as working while it runs.
   */
  hasRunningWorkers?: boolean;
  /** A Hub-owned background shell is still running for the session. */
  hasRunningBackgroundShell?: boolean;
  /** The session has a running (not stopped, not past its end) session poller. */
  hasActivePoller?: boolean;
  merged?: boolean;
  /** The session manages an epic and every live card in it is Done. */
  epicComplete?: boolean;
}

/** Minimal session fields returned by list/detail API routes. */
export interface SessionWire {
  id: string;
  agent_id: string;
  name: string;
  engine: string;
  model: string;
  state?: SessionState | string | null;
  changes_ready?: string | null;
  created_at: string;
  updated_at: string;
  deleted_at?: string | null;
  owner_user_id?: string | null;
  session_mode?: string | null;
  linked_design_id?: string | null;
  worktree_branch?: string | null;
  use_worktree?: number;
  /** Set while the session is pinned to the top of the sidebar. */
  pinned_at?: string | null;
  /** 'desktop' when the owner's desktop app runs this session's turns. */
  runner_kind?: 'desktop' | null;
  runner_machine_id?: string | null;
  runner_machine_name?: string | null;
  /** Desktop-run sessions: the branch checked out on the machine. */
  runner_branch?: string | null;
  /** Desktop-run sessions: the name of the folder the session works in. */
  runner_worktree_name?: string | null;
  /** Desktop-run sessions: whether the machine is connected. Null otherwise. */
  runner_online?: boolean | null;
  /** Desktop-run sessions: offline because its owner turned local sessions off for this Hub. */
  runner_local_sessions_off?: boolean | null;
  /** Desktop app only: the runner's copy of a Hub session this computer runs. */
  hub_runner_session?: boolean;
  [key: string]: unknown;
}
