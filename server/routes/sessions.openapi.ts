/**
 * Zod schemas + OpenAPI registrations for the sessions / messages route
 * group.
 *
 * Imported for:
 *
 *   1. `server/routes/sessions.ts` imports the exported request schemas
 *      and uses `safeParse(...)` to validate incoming bodies. The
 *      handlers keep their downstream logic (engine/model coupling,
 *      worktree gating in workflow mode, ownership checks, broadcast,
 *      …) — only the hand-rolled `if (!field) return 400` checks are
 *      replaced.
 *
 *   2. `server/openapi/generate.ts` walks `server/routes/*.ts` and
 *      imports every module to trigger the side-effect `registerPath` /
 *      `registerComponent` calls below. The sessions section of the
 *      generated `docs/api/openapi.yaml` comes out of this file.
 *
 * Design notes:
 *
 * - **Boolean toggles** (`ask-mode`, `react-loop`) share the same
 *   `{ enabled: boolean }` shape. The legacy `worktree` toggle was
 *   removed when Agent Hub locked to worktree-only sessions; the
 *   `use_worktree` column survives on rows for legacy data + internal
 *   shared-checkout callers but is no longer user-toggleable.
 *
 * - **Engine / model coupling** is left in the handler: validating that
 *   `model` is in `engineValidModels[engine]` needs the request-time
 *   config object, which Zod has no access to. The schema gates that
 *   `model` is a non-empty string; the cross-field check fires after.
 *
 * - **`ask_mode` on create** stays snake_case to match what the React
 *   client + the legacy intake endpoint send. We document the snake_case
 *   wire form and don't try to fold it in.
 */

import {
  ACCEPTANCE_CASE_APPROVALS,
  ACCEPTANCE_CASE_DECIDERS,
  ACCEPTANCE_CASE_STATES,
} from '../../shared/utils/acceptanceCases.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { levelApprovalRequiredResponse } from './level-approval.openapi.js';
import { SESSION_MODES } from '../session-mode.js';
import { MAX_FOLLOW_UP_PROMPT_LENGTH } from '../session-follow-up.js';
import { FINALIZE_READINESS_BLOCKER_CODES } from '../finalize/session-readiness.js';

/** Shared enum for session_mode across request/response schemas. */
const SessionModeSchema = z.enum(SESSION_MODES);

// Domain component schemas (response shapes)

export const SessionComponent = registerComponent(
  'Session',
  z
    .object({
      id: z.string(),
      agent_id: z.string(),
      name: z.string(),
      engine: z.string(),
      checkpoint_rewind_supported: z.boolean().openapi({
        description:
          'True when the session engine supports Claude Code checkpoint file rewind (`POST /api/sessions/{sessionId}/rewind`). Today only `claude-code`. Other engines return HTTP 400 with `code: checkpoint_rewind_unsupported_engine` from that endpoint.',
      }),
      model: z.string(),
      use_worktree: z.number().int(),
      ask_mode: z.number().int(),
      react_loop_enabled: z.number().int().nullable().optional(),
      session_mode: SessionModeSchema.nullable().optional().openapi({
        description:
          'Session mode picker dimension: `chat` (default), `design`, `scoping`, `skill-builder`, `consult`, or `orchestrate` (parent chat that starts other sessions and does not ship). NULL/absent on legacy rows → treated as `chat`. Set via `PATCH /api/sessions/{sessionId}` or `PUT .../mode`.',
      }),
      finalize_pushed_count: z.number().int().optional().openapi({
        description:
          'Number of Finalize runs for this session that reached status `pushed` (a PR was opened or updated).',
      }),
      reasoning_effort: z.enum(['high', 'pro']).nullable().optional().openapi({
        description:
          'Codex reasoning ("thinking") preset: `high` (default) or `pro` (→ xhigh). NULL/absent on legacy rows and non-Codex sessions; treated as `high`.',
      }),
      pinned_at: z.string().nullable().optional().openapi({
        description:
          'When the owner pinned the session to the top of the sidebar; null when unpinned. Session lists put pinned sessions first. Set via `PATCH /api/sessions/{sessionId}` with `pinned`.',
      }),
      runner_kind: z.enum(['desktop']).nullable().optional().openapi({
        description:
          "`desktop` when the owner's desktop app runs this session's turns; the Hub never spawns a CLI for it. Null for every other session.",
      }),
      runner_machine_id: z.string().nullable().optional().openapi({
        description:
          "Machine id of the desktop runner. Set with `runner_kind`; null for a caller who does not own the session (the machine is another person's).",
      }),
      runner_machine_name: z.string().nullable().optional().openapi({
        description:
          'Machine name when the session was created, shown while it is offline. Reads "another person\'s computer" for a caller who does not own the session.',
      }),
      runner_machine_other_person: z.boolean().optional().openapi({
        description:
          "True when the session runs on another person's machine: its id and name are withheld from the caller.",
      }),
      runner_branch: z.string().nullable().optional().openapi({
        description:
          'Desktop-run sessions: the branch checked out on the machine, as its desktop app last reported. Null for other sessions or before the first report.',
      }),
      runner_worktree_name: z.string().nullable().optional().openapi({
        description:
          'Desktop-run sessions: the name of the folder the session works in on the machine (never its path).',
      }),
      runner_online: z.boolean().nullable().optional().openapi({
        description:
          'Desktop-run sessions: whether the machine is connected now. Null for other sessions. Live changes arrive as `desktop_runner_status` WebSocket events.',
      }),
      runner_local_sessions_off: z.boolean().nullable().optional().openapi({
        description:
          'Desktop-run sessions: true while the machine is offline because its owner turned "Allow local sessions" off for this Hub in the desktop app; messages are refused rather than queued. Null for other sessions. Live changes arrive as `desktop_runner_status` WebSocket events (`localSessionsOff`).',
      }),
      hub_runner_session: z.boolean().optional().openapi({
        description:
          "Desktop app only: true when this local row is the runner's copy of a Hub session this computer runs. Its worktree and Finalize belong to the Hub, so clients treat it as a Hub session, not one that works in the project folder.",
      }),
      worktree_path: z.string().nullable().optional(),
      worktree_branch: z.string().nullable().optional(),
      worktree_checkout_branch: z.string().nullable().optional(),
      pr_base_branch: z.string().nullable().optional(),
      pr_base_pending_from: z.string().nullable().optional(),
      pr_base_pending_to_sha: z.string().nullable().optional(),
      pr_base_pending_fork_sha: z.string().nullable().optional(),
      pr_base_pending_head_sha: z.string().nullable().optional(),
      pr_base_target_changed: z.number().int().nullable().optional(),
      code_changed_at: z.string().nullable().optional(),
      engine_session_id: z.string().nullable().optional(),
      cron_id: z.number().int().nullable().optional(),
      deleted_at: z.string().nullable().optional(),
      created_at: z.string(),
      updated_at: z.string(),
      owner_user_id: z.string().nullable().optional(),
      owner_name: z.string().nullable().optional().openapi({
        description:
          "The owner's username. Only on `GET /api/agents/{agentId}/sessions?owner=all` for callers who may list every user's sessions.",
      }),
      orchestration_phase: z.string().nullable().optional(),
      orchestration_meta: z.string().nullable().optional(),
      max_turns: z.number().int().optional(),
      linked_design_id: z.string().nullable().optional().openapi({
        description:
          "Optional Design Studio design id linked to this session. When set, the web client renders the design's live canvas in a preview pane beside the chat. Set/cleared via `PUT /api/sessions/{sessionId}/linked-design`. Not a foreign key — a stale id (design since deleted) is tolerated and ignored at render time.",
      }),
      linked_epic_id: z.string().nullable().optional().openapi({
        description:
          'Epic linked for scoping mode. When `session_mode` is `scoping`, the web client renders a live Epic → Phase → Ticket flowchart for this epic. Set/cleared via `PUT /api/sessions/{sessionId}/linked-epic`.',
      }),
      state: z
        .enum([
          'waiting_for_user_input',
          'needs_input',
          'working',
          'waiting_on_background',
          'polling',
          'running_tests',
          'running_qa',
          'reviewing',
          'pending_checks',
          'waiting_to_land',
          'pending_push',
          'pushed',
          'merged',
          'epic_complete',
        ])
        .optional()
        .openapi({
          description:
            'Always-on lifecycle state of the session — exactly one value, surfaced as a single status icon in the clients. Resolved server-side at read time from active-task / Finalize-run / Done-column signals (see `server/session-state.ts`) and present on enriched session payloads (list, detail, `session_created`). The server also backfills the persisted `sessions.state` cache and emits a dedicated `session_state` WebSocket push at production signal boundaries (chat turn start/end, linked-card auto-close, kanban move to Done). Clients keep Finalize phases live from `finalize_run_phase_changed` and use `session_state` for persisted seed / terminal updates such as `merged`.',
        }),
      acceptance_case_approval: z.enum(ACCEPTANCE_CASE_APPROVALS).optional().openapi({
        description:
          "Who approves this session's acceptance cases: its owner (`person`, the default) or the Hub by itself (`auto`). Set with `PATCH /api/sessions/{sessionId}`.",
      }),
      acceptance_case_state: z.enum(ACCEPTANCE_CASE_STATES).optional().openapi({
        description:
          "State of the acceptance cases of the session's card, or of its own when it has no card. `none` when there is no list; see `AcceptanceCaseList`.",
      }),
      acceptance_case_decided_by: z.enum(ACCEPTANCE_CASE_DECIDERS).nullable().optional().openapi({
        description:
          'Whether a person (`user`) or the Hub by itself (`auto`) approved them or decided that none are needed. Null in every other state.',
      }),
      has_active_poller: z.boolean().optional().openapi({
        description:
          'Whether a session poller is running for this session (active and not past its end time). Drives the `polling` state; also carried on the `session_state` WebSocket push.',
      }),
      poller_next_run_at: z.string().nullable().optional().openapi({
        description:
          "ISO time of the soonest next poller check, or null. Clients append it to the 'Poller running' label.",
      }),
      has_running_workers: z.boolean().optional().openapi({
        description:
          'Whether a worker session started from this one (Orchestrate chat or epic manager, any depth) has a live turn. Resolves `state` to `working`; also carried on the `session_state` WebSocket push.',
      }),
      agents: z
        .array(
          z.object({
            participantId: z.string(),
            id: z.string(),
            name: z.string(),
            color: z.string(),
            engine: z.string(),
            model: z.string().nullable(),
            position: z.number().int(),
            role: z.enum(['executor', 'advisor']),
            projectId: z.string().optional(),
            projectName: z.string().optional(),
          }),
        )
        .optional(),
      advisor_count: z.number().int().optional(),
    })
    .openapi({
      description:
        'A chat session row. Booleans are stored as 0/1 SQLite ints for `use_worktree`, `ask_mode`, `react_loop_enabled`. `use_worktree` is always 1 for user-created sessions; the column is preserved for legacy rows and internal shared-checkout callers.',
    }),
);

export const MessageComponent = registerComponent(
  'Message',
  z
    .object({
      id: z.string(),
      session_id: z.string(),
      role: z.enum(['user', 'assistant', 'system']),
      content: z.string(),
      engine: z.string().nullable().optional(),
      model: z.string().nullable().optional(),
      attachments: z.string().nullable().optional(),
      metadata: z.string().nullable().optional(),
      created_at: z.string(),
    })
    .openapi({ description: 'A single message row inside a session.' }),
);

export const SessionMessagesListComponent = registerComponent(
  'SessionMessagesList',
  z
    .object({
      messages: z.array(MessageComponent),
      truncated: z.literal(true),
      omitted: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    })
    .openapi({
      description:
        'Truncated message list when the full transcript exceeds the JSON response budget. Oldest rows are omitted; `messages` is oldest-first within the returned slice.',
    }),
);

export const SessionSummaryComponent = registerComponent(
  'SessionSummary',
  z
    .object({
      session: z.object({
        id: z.string(),
        name: z.string(),
        engine: z.string(),
        model: z.string(),
        updatedAt: z.string(),
      }),
      projectId: z.string().nullable(),
      projectGithubRepo: z.string().nullable(),
      linkedCard: z
        .object({
          id: z.string(),
          title: z.string(),
          pr_url: z.string().nullable(),
          review_status: z.string().nullable(),
          columnName: z.string().nullable(),
        })
        .nullable(),
      finalizePrUrl: z.string().nullable().openapi({
        description:
          'PR URL recorded by the latest Finalize run for this session when the linked kanban card does not already carry a PR URL.',
      }),
      sessionTitlePrUrl: z.string().nullable().openapi({
        description:
          'Best-effort PR URL inferred from Resolve/Review-style session titles when neither the linked card nor the latest Finalize run supplies a PR URL. A github.com URL for GitHub-hosted projects, or the native client route `/projects/<projectId>/pulls/<number>` when the project is hosted on Agent Hub.',
      }),
      runSnapshot: z.record(z.string(), z.unknown()),
      skills: z.array(
        z.object({
          id: z.string(),
          skillId: z.string(),
          status: z.string(),
          source: z.string(),
          injectedBytes: z.number().nullable(),
          createdAt: z.string(),
        }),
      ),
    })
    .openapi({
      description:
        'Session summary metadata used by the chat header and orchestration panels: linked PR, run snapshot, and loaded skills.',
    }),
);

export const SessionErrorResponseComponent = registerComponent(
  'SessionErrorResponse',
  z
    .object({
      error: z.string(),
      code: z.string().optional().openapi({
        description:
          'Optional machine-readable code (for example `checkpoint_rewind_unsupported_engine` from `POST .../rewind` when the session is not Claude Code).',
      }),
      details: z
        .array(
          z.object({
            path: z.array(z.union([z.string(), z.number()])),
            message: z.string(),
          }),
        )
        .optional(),
    })
    .openapi({
      description:
        'Error envelope. `details` is populated for 400 schema-validation errors with one entry per failing Zod issue.',
    }),
);

// Request schemas

/**
 * Boolean toggle body shared by /ask-mode, /react-loop, /worktree.
 * Pre-Zod handlers rejected non-boolean (string / number / missing)
 * with `"enabled must be a boolean"`. Zod's strict `boolean()` matches.
 */
export const ToggleEnabledRequestSchema = z.object({
  enabled: z.boolean({ error: 'enabled must be a boolean' }),
});

/** Optional `Idempotency-Key` header for routes that start work. */
export const IdempotencyKeyHeaders = z.object({
  'idempotency-key': z.string().optional().openapi({
    description:
      'Retry-safe request id (1-200 chars of A-Z a-z 0-9 . _ : -). Repeating a request with the same key returns the original result instead of doing the work twice. Kept for 7 days.',
  }),
});

export const CreateSessionRequestSchema = z.object({
  name: z.string().optional(),
  engine: z.string().optional(),
  model: z.string().optional(),
  /** @deprecated Rejected when true — use session_mode: "consult" instead. */
  ask_mode: z.boolean().optional(),
  session_mode: SessionModeSchema.optional(),
  seedMessage: z
    .string()
    .max(
      MAX_FOLLOW_UP_PROMPT_LENGTH,
      `seedMessage exceeds maximum length of ${MAX_FOLLOW_UP_PROMPT_LENGTH} characters`,
    )
    .optional()
    .openapi({
      description:
        'Optional opening user message to pre-store on the new session (e.g. an email or todo context block from the User Module). Stored as the first `role="user"` message and fed to the CLI by the first-turn history bootstrap on the next turn unless `autoStart` is true.',
    }),
  autoStart: z.boolean().optional().openapi({
    description:
      'When true and `seedMessage` is non-empty, run `seedMessage` as the first chat turn immediately instead of pre-storing it, so the agent starts working without a follow-up message.',
  }),
  autoTitle: z.boolean().optional().openapi({
    description:
      'When true and `name` is non-empty, treat `name` as a provisional title owned by the automatic title flow: it is normalized like a first-message title, and an LLM title generated from `seedMessage`, a later substantive user turn, or a linked card may replace it.',
  }),
  simpleChat: z.boolean().optional().openapi({
    description:
      'When true, mark the session as a Simple view chat (`simple_chat = 1`). Clients keep these chats out of the full Hub sidebar and list them in the Simple view.',
  }),
  runner: z
    .object({
      kind: z.literal('desktop'),
      machineId: z.string().min(1).max(128),
    })
    .optional()
    .openapi({
      description:
        "Run this session on one of the caller's connected desktop machines instead of the Hub. The machine must be connected (`GET /api/desktop-runners`) and have a folder linked to the agent's project. Only the caller can send the session messages; `seedMessage`, `autoStart` and non-chat modes are refused.",
    }),
});

/** PATCH /api/sessions/:sessionId — `name`, `max_turns`, and/or `finalize_automation`. */
export const PatchSessionRequestSchema = z.object({
  name: z.string().optional(),
  max_turns: z.number().int().min(0).optional(),
  finalize_automation: z.enum(['manual', 'review', 'push', 'merge']).optional(),
  acceptance_case_approval: z.enum(ACCEPTANCE_CASE_APPROVALS).optional().openapi({
    description:
      "Who approves the session's acceptance cases. An agent credential is refused with 403 `person_only`, because `auto` lets the session build without a person's approval.",
  }),
  // Session-control axes folded into one atomic PATCH so the session-mode
  // picker (Design/Ask/Build/…) can change several axes in a single
  // transaction. Persisting `session_mode` + `ask_mode` + `finalize_automation`
  // together avoids partial commits: e.g. entering Design from `merge` must
  // both switch the mode AND reset ship intent, all-or-nothing. A `design`
  // request without a usable worktree rejects the WHOLE patch (400), so no
  // other axis is mutated.
  session_mode: SessionModeSchema.optional(),
  ask_mode: z.boolean().optional(),
  pinned: z
    .boolean()
    .optional()
    .openapi({ description: 'Pin the session to the top of the sidebar, or unpin it.' }),
});

const EngineEnum = z.enum(
  ['claude-code', 'cursor-agent', 'gemini-cli', 'codex-cli', 'grok-cli', 'muse-code'],
  {
    error:
      'Invalid engine. Must be claude-code, cursor-agent, gemini-cli, codex-cli, grok-cli, or muse-code',
  },
);

export const AddSessionAgentRequestSchema = z.object({
  agentId: z.string().min(1, 'agentId is required'),
  model: z.string().min(1, 'model must not be empty').nullable().optional(),
  // Optional per-participant engine override so the same agent can be added as
  // a Claude / Codex / Cursor / Grok instance for cross-verification.
  engine: EngineEnum.nullable().optional(),
});

export const PutSessionAgentModelRequestSchema = z.object({
  model: z.string().min(1, 'model must not be empty').nullable(),
});

export const PutSessionAgentEngineRequestSchema = z.object({
  // null clears the override and re-inherits the agent's engine.
  engine: EngineEnum.nullable(),
});

export const PutSessionEngineRequestSchema = z.object({
  engine: EngineEnum,
});

export const PutSessionModelRequestSchema = z.object({
  model: z.string({ error: 'Invalid model' }).min(1, 'Invalid model'),
});

const SessionCredentialFieldSchema = registerComponent(
  'SessionCredentialField',
  z.object({
    key: z.string().min(1).max(64).openapi({
      description: 'Stable field key, for example `username` or `password`.',
    }),
    label: z.string().min(1).max(80),
    type: z.enum(['text', 'username', 'password']),
  }),
);

export const SubmitSessionCredentialRequestSchema = z.object({
  service: z.string().min(1).max(120).openapi({
    description: 'Human-facing service name, for example `Acme Tracker`.',
  }),
  purpose: z.string().min(1).max(240).openapi({
    description: 'Why the agent is requesting these credentials.',
  }),
  fields: z.array(SessionCredentialFieldSchema).min(1).max(6),
  values: z.record(z.string(), z.string()).openapi({
    description:
      'Plaintext values keyed by field key. Stored encrypted until one-time consumption, never returned by status endpoints.',
  }),
  ttlSeconds: z.number().positive().max(3600).optional().openapi({
    description: 'Credential lifetime in seconds. Defaults to 15 minutes, capped at 1 hour.',
  }),
  persist: z
    .object({
      skillId: z.string().min(1).max(128).openapi({
        description: 'Skill id whose `credentials:` frontmatter declares the target keys.',
      }),
      map: z.record(z.string(), z.string()).openapi({
        description:
          "Map of request field key → the skill's declared credential key name. Only declared keys are stored.",
      }),
    })
    .optional()
    .openapi({
      description:
        "When present, the submitted values are ALSO written into the session owner's persistent per-user skill credential store for `skillId`, so future spawns inject them as env vars. The ephemeral session copy is still stored for same-session use.",
    }),
});

const SessionCredentialStatusResponse = registerComponent(
  'SessionCredentialStatusResponse',
  z.object({
    requestId: z.string(),
    service: z.string(),
    purpose: z.string(),
    fields: z.array(SessionCredentialFieldSchema),
    status: z.enum(['submitted', 'consumed', 'expired']),
    submittedAt: z.string(),
    consumedAt: z.string().nullable(),
    expiresAt: z.string(),
    persisted: z
      .object({
        skillId: z.string(),
        stored: z.array(z.string()),
        skipped: z.array(z.object({ keyName: z.string(), reason: z.string() })),
        error: z.string().optional(),
      })
      .optional()
      .openapi({
        description:
          "Present on the PUT (submit) response when the request declared a `persist` target: which credential keys were written to the owner's skill store, which were skipped, and any skill-level persist error.",
      }),
  }),
);

const ConsumeSessionCredentialResponse = registerComponent(
  'ConsumeSessionCredentialResponse',
  z.object({
    requestId: z.string(),
    service: z.string(),
    purpose: z.string(),
    values: z.record(z.string(), z.string()).openapi({
      description:
        'Plaintext values. The same requestId can be consumed again until it expires (so an agent that loses the value can re-fetch it); the encrypted payload is erased when the request expires or is deleted.',
    }),
  }),
);

/**
 * PUT /api/sessions/:sessionId/reasoning-effort — Codex "thinking" level.
 * `high` (default) maps to `model_reasoning_effort=high`; `pro` maps to
 * `xhigh`. Applies only to Codex (`codex-cli`) sessions.
 */
export const PutSessionReasoningEffortRequestSchema = z.object({
  effort: z.enum(['high', 'pro'], {
    error: 'Invalid reasoning effort. Must be "high" or "pro".',
  }),
});

/**
 * PUT /api/sessions/:sessionId/mode — set the session mode picker dimension.
 * `chat` (default), `design`, or `scoping`.
 */
export const PutSessionModeRequestSchema = z.object({
  mode: SessionModeSchema,
});

/**
 * PUT /api/sessions/:sessionId/linked-design — link a Design Studio design to
 * the session (or clear it). `designId: null` unlinks. A non-null id must
 * reference a design in the caller's active org.
 */
export const PutSessionLinkedDesignRequestSchema = z.object({
  designId: z
    .string()
    .min(1, 'designId must be a non-empty string or null')
    .nullable()
    .openapi({ description: 'Design id to link, or null to clear the link.' }),
});

/** PUT /api/sessions/:sessionId/target-branch — the session's PR target (base) branch. */
export const PutSessionTargetBranchRequestSchema = z.object({
  branch: z
    .string()
    .trim()
    .min(1, 'branch must be a non-empty string or null')
    .max(255, 'branch name is too long')
    .regex(/^(?!-)(?!.*\.\.)[A-Za-z0-9._][A-Za-z0-9._/-]*$/, 'invalid branch name')
    .nullable()
    .openapi({
      description:
        'Existing remote branch the session should target, or null to defer to the card/epic target and then the repo default.',
    }),
});

export const SessionRetargetOutcomeSchema = z
  .object({
    kind: z.enum(['unchanged', 'stored', 'rebased', 'conflict', 'dirty', 'unsafe']).openapi({
      description:
        '`unchanged`: effective target did not change. `stored`: no worktree yet, the target applies when it is created. `rebased`: session commits now sit on the new target. `conflict` / `dirty` / `unsafe` (merge commits, or the rewritten tree did not match target + session changes): target saved, worktree unchanged, the agent was handed the rebase.',
    }),
    fromBranch: z.string().nullable(),
    toBranch: z.string().nullable(),
    commits: z.number().int().optional(),
    files: z.array(z.string()).optional(),
    reason: z.string().optional(),
    flattened: z
      .object({
        originalHead: z.string(),
        backupRef: z.string(),
        mergeCount: z.number().int(),
      })
      .optional()
      .openapi({
        description:
          'Set when merge commits forced the Hub to combine the session commits into one commit with the identical tree before rebasing; the original history is kept at backupRef.',
      }),
    agentDispatched: z.boolean().optional(),
  })
  .openapi('SessionRetargetOutcome');

export const PutSessionTargetBranchResponseSchema = z.object({
  session: SessionComponent,
  retarget: SessionRetargetOutcomeSchema,
});

/**
 * PUT /api/sessions/:sessionId/worktree-branch: choose (or clear) the existing
 * branch this session's worktree is checked out onto. `branch: null` clears
 * the choice back to the default fresh session branch before the worktree is
 * provisioned. After provisioning, an idle session with no uncommitted changes
 * may switch to any existing local or remote branch except the base branch or
 * one another session holds.
 */
export const PutSessionWorktreeBranchRequestSchema = z.object({
  branch: z
    .string()
    .trim()
    .min(1, 'branch must be a non-empty string or null')
    .max(255, 'branch name is too long')
    // Reject leading '-' (would be read as a git flag), any '..' segment, and
    // anything outside the safe branch-name character set.
    .regex(/^(?!-)(?!.*\.\.)[A-Za-z0-9._][A-Za-z0-9._/-]*$/, 'invalid branch name')
    .nullable()
    .openapi({
      description:
        'Existing local or remote branch to position the session worktree on, or null to clear the choice before provisioning (revert to the default fresh session branch). After provisioning, an idle session with no uncommitted changes may switch to any existing branch except the base branch or one another session holds.',
    }),
});

export const RewindRequestSchema = z.object({
  uuid: z.string({ error: 'uuid is required' }).min(1, 'uuid is required'),
});

export const PatchCheckpointRequestSchema = z.object({
  label: z.string({ error: 'label is required' }),
});

export const ForwardSessionRequestSchema = z.object({
  targetAgentId: z
    .string({ error: 'targetAgentId is required' })
    .min(1, 'targetAgentId is required')
    .openapi({
      description:
        'Agent to forward the conversation to. May belong to a different project than the source session (cross-project forwarding); the caller must be able to view the target agent’s project.',
    }),
  messageIds: z.array(z.string()).optional().openapi({
    description: 'Specific message IDs to include (default: all, capped to the last 200).',
  }),
  prompt: z.string().max(50_000).optional().openapi({
    description: 'Extra instructions prepended to the forwarded context (max 50k chars).',
  }),
  autoStart: z.boolean().optional().openapi({
    description: 'When true, immediately send the forwarded message to the target agent’s CLI.',
  }),
  engine: z.string().optional().openapi({
    description:
      'Override the engine the new session runs. Must be a known engine with a non-empty model allowlist, otherwise 400. Defaults to the target agent’s own engine. Lets the fork run on a different engine than the target agent’s default (e.g. a claude-code agent forked onto a Codex model).',
  }),
  model: z.string().optional().openapi({
    description:
      'Override the model the new session runs. Must be valid for the resolved engine, otherwise 400. Defaults to the target agent’s own effective model.',
  }),
  targetUserId: z.string().optional().openapi({
    description:
      'Hand the new session to another member of the caller’s organization. The recipient owns it and must be able to view the target agent’s project (404 when not a member, 400 when they cannot view the project). Cannot be combined with autoStart. Defaults to the source session’s owner.',
  }),
});

/**
 * Unlike {@link ForwardSessionRequestSchema}, this schema is NOT
 * documentation-only — the handler validates against it via `parseBody`. Keep
 * it that way: `autoStart` must reject a JSON string like `"false"` (truthy in
 * JS) because coercing it spawns a CLI process the caller never asked for.
 */
export const FollowUpSessionRequestSchema = z.object({
  targetAgentId: z
    .string({ error: 'targetAgentId must be a string' })
    .min(1, 'targetAgentId must not be empty')
    .optional()
    .openapi({
      description:
        'Agent to run the follow-up. Defaults to the source session’s own agent. The caller must be able to view the target agent’s project.',
    }),
  prompt: z
    .string({ error: 'prompt must be a string' })
    .max(
      MAX_FOLLOW_UP_PROMPT_LENGTH,
      `prompt exceeds maximum length of ${MAX_FOLLOW_UP_PROMPT_LENGTH} characters`,
    )
    .optional()
    .openapi({
      description: 'What the follow-up should do, prepended to the seeded context (max 50k chars).',
    }),
  autoStart: z.boolean({ error: 'autoStart must be a boolean' }).optional().openapi({
    description: 'When true, immediately dispatch the seeded message to the target agent’s CLI.',
  }),
});

// OpenAPI path registrations

const agentIdParams = z.object({
  agentId: z.string().openapi({ description: 'Agent ID.' }),
});

const sessionIdParams = z.object({
  sessionId: z.string().openapi({ description: 'Session UUID.' }),
});

const sessionParticipantIdParams = sessionIdParams.extend({
  participantId: z.string().openapi({ description: 'Advisor participant instance ID.' }),
});

const sessionCredentialRequestParams = sessionIdParams.extend({
  requestId: z.string().openapi({
    description: 'Agent-supplied credential request id from the chat prompt block.',
  }),
});

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({
  'application/json': { schema },
});

const errorResponse = (description: string) => ({
  description,
  content: jsonContent(SessionErrorResponseComponent),
});

// GET /api/agents/:agentId/sessions
registerPath({
  method: 'get',
  path: '/api/agents/{agentId}/sessions',
  tags: ['Sessions'],
  summary: 'List sessions for an agent',
  description:
    "By default returns the live sidebar sessions the caller owns. With `owner=all`, org Admins/Owners and the break-glass API key get every user's sessions for the agent, including archived (`deleted_at` set), worker and hidden sessions, each with `owner_name`. Other callers passing `owner=all` still get only their own.",
  request: {
    params: agentIdParams,
    query: z.object({
      owner: z.enum(['own', 'all']).optional().openapi({ description: 'Defaults to `own`.' }),
    }),
  },
  responses: {
    200: { description: 'Array of sessions.', content: jsonContent(z.array(SessionComponent)) },
    400: errorResponse('`invalid_owner`: `owner` is neither `own` nor `all`.'),
  },
});

// POST /api/agents/:agentId/sessions
registerPath({
  method: 'post',
  path: '/api/agents/{agentId}/sessions',
  tags: ['Sessions'],
  summary: 'Create a new session for an agent',
  description:
    "Defaults the engine and model to the agent's configured engine/model. Sessions are created with a per-session git worktree.",
  request: {
    params: agentIdParams,
    headers: IdempotencyKeyHeaders,
    body: { content: jsonContent(CreateSessionRequestSchema) },
  },
  responses: {
    200: {
      description:
        'New session, or with a reused Idempotency-Key the session the first attempt created (`Idempotent-Replayed: true`).',
      content: jsonContent(SessionComponent),
    },
    400: errorResponse('Validation failed, or a malformed Idempotency-Key.'),
    403: errorResponse('Reviewer and QA agent sessions cannot be started manually.'),
    409: errorResponse(
      'The session created under this Idempotency-Key has since been deleted, or (`project_folder_required`) the desktop project is linked to a Hub and has no folder on this computer yet.',
    ),
    422: errorResponse('The Idempotency-Key was already used with a different request.'),
  },
});

const BulkArchiveResponse = z.object({
  ok: z.boolean(),
  archived: z.number().int(),
  deleted: z.number().int(),
  failed: z.number().int(),
  archivedIds: z.array(z.string()),
});

// DELETE /api/agents/:agentId/sessions
registerPath({
  method: 'delete',
  path: '/api/agents/{agentId}/sessions',
  tags: ['Sessions'],
  summary: 'Bulk soft-delete (archive) every session for an agent',
  request: { params: agentIdParams },
  responses: {
    200: {
      description:
        'Archive result. `ok` is false when any teardown failed; `archivedIds` is the authoritative removed set.',
      content: jsonContent(BulkArchiveResponse),
    },
    500: {
      description: 'Every candidate teardown failed; nothing was archived.',
      content: jsonContent(BulkArchiveResponse),
    },
  },
});

// DELETE /api/agents/:agentId/sessions/pushed
registerPath({
  method: 'delete',
  path: '/api/agents/{agentId}/sessions/pushed',
  tags: ['Sessions'],
  summary: 'Bulk soft-delete (archive) every *pushed* session for an agent',
  description:
    'Archives only sessions whose resolved lifecycle state is `pushed` (Finalize pushed the branch but it has not merged yet). Sessions in any other state — working, waiting, in-flight Finalize phases, or merged — are left untouched, as are sessions with an active in-flight CLI process.',
  request: { params: agentIdParams },
  responses: {
    200: {
      description:
        'Archive result. `ok` is false when any teardown failed; `archivedIds` is the authoritative removed set.',
      content: jsonContent(BulkArchiveResponse),
    },
    500: {
      description: 'Every candidate teardown failed; nothing was archived.',
      content: jsonContent(BulkArchiveResponse),
    },
  },
});

// DELETE /api/agents/:agentId/sessions/merged
registerPath({
  method: 'delete',
  path: '/api/agents/{agentId}/sessions/merged',
  tags: ['Sessions'],
  summary: 'Bulk soft-delete (archive) every *merged* session for an agent',
  description:
    'Archives only sessions whose resolved lifecycle state is `merged` (the work landed on the default branch). Sessions in any other state — working, waiting, in-flight Finalize phases, or pushed-but-not-merged — are left untouched, as are sessions with an active in-flight CLI process. Companion to the pushed-only bulk clear: under Merge Automatically, shipped sessions settle in `merged`, not `pushed`.',
  request: { params: agentIdParams },
  responses: {
    200: {
      description:
        'Archive result. `ok` is false when any teardown failed; `archivedIds` is the authoritative removed set.',
      content: jsonContent(BulkArchiveResponse),
    },
    500: {
      description: 'Every candidate teardown failed; nothing was archived.',
      content: jsonContent(BulkArchiveResponse),
    },
  },
});

export const EpicCloseImpactResponseSchema = z.object({
  epic: z
    .object({ id: z.string(), name: z.string() })
    .nullable()
    .describe('The epic this session manages, or null when it manages none.'),
  runningWorkers: z
    .array(
      z.object({
        sessionId: z.string(),
        sessionName: z.string(),
        cardId: z.string(),
        cardTitle: z.string(),
      }),
    )
    .describe("Worker sessions on the epic's In Progress / Review cards with a turn in flight."),
  runningWorkerCount: z.number().int().nonnegative(),
});

export const BulkEpicCloseImpactResponseSchema = z.object({
  epics: z
    .array(z.object({ id: z.string(), name: z.string() }))
    .describe('Epics managed by sessions the bulk archive would take.'),
  runningWorkers: EpicCloseImpactResponseSchema.shape.runningWorkers,
  runningWorkerCount: z.number().int().nonnegative(),
});

// GET /api/agents/:agentId/sessions/epic-close-impact
registerPath({
  method: 'get',
  path: '/api/agents/{agentId}/sessions/epic-close-impact',
  tags: ['Sessions'],
  summary: 'What a bulk archive would stop',
  description:
    'Runs the same selection as `DELETE /api/agents/{agentId}/sessions` (`scope=all`), `/sessions/pushed` or `/sessions/merged`, and sums the epic-close impact of every selected session that manages an epic: the epics that would stop and the workers with a turn in flight that would be interrupted.',
  request: {
    params: agentIdParams,
    query: z.object({ scope: z.enum(['all', 'pushed', 'merged']).optional() }),
  },
  responses: {
    200: {
      description: 'Epics and running workers the bulk archive would stop.',
      content: jsonContent(BulkEpicCloseImpactResponseSchema),
    },
    400: errorResponse('Unknown scope.'),
  },
});

// GET /api/sessions/:sessionId/epic-close-impact
registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/epic-close-impact',
  tags: ['Sessions'],
  summary: 'What archiving this session would stop',
  description:
    'Archiving an epic manager session turns the epic and its phases off, unlinks the manager and interrupts every worker on the epic with a turn in flight. This read reports that epic and those workers so clients can confirm first. Sessions that manage no epic return `epic: null` and no workers.',
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'The managed epic (if any) and the workers archiving would stop.',
      content: jsonContent(EpicCloseImpactResponseSchema),
    },
    404: errorResponse('Session not found (or hidden by ownership).'),
  },
});

// GET /api/sessions/:sessionId
registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}',
  tags: ['Sessions'],
  summary: 'Get a single session by id',
  request: { params: sessionIdParams },
  responses: {
    200: { description: 'Session row.', content: jsonContent(SessionComponent) },
    404: errorResponse('Session not found (or hidden by ownership).'),
  },
});

// POST /api/sessions/:sessionId/forward
registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/forward',
  tags: ['Sessions'],
  summary: 'Forward a session’s conversation to another agent',
  description:
    'Creates a new session on the target agent seeded with the forwarded transcript as the initial user message. The target agent may live in a different project (cross-project forwarding); the caller must own the source session and be able to view the target agent’s project, otherwise 404. The new session inherits the source session’s owner, unless targetUserId hands it to another organization member, who then owns it and is notified.',
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(ForwardSessionRequestSchema) },
  },
  responses: {
    201: {
      description:
        'New forwarded session plus the pre-stored forwarded message id (null when autoStart).',
      content: jsonContent(
        z.object({
          session: SessionComponent,
          forwardedMessageId: z.string().nullable(),
          forwardedTo: z
            .object({ userId: z.string(), username: z.string() })
            .optional()
            .openapi({ description: 'Present when the session was handed to another user.' }),
        }),
      ),
    },
    400: errorResponse(
      'Validation failed, no messages to forward, forwarded content too large, the recipient cannot view the target project, or autoStart was combined with another recipient.',
    ),
    404: errorResponse(
      'Source session not found, target agent not found / not viewable, or recipient not in the organization.',
    ),
    503: errorResponse('Auto-start requested but the chat handler is not initialized.'),
  },
});

// POST /api/sessions/:sessionId/follow-up
registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/follow-up',
  tags: ['Sessions'],
  summary: 'Start a follow-up session from this session',
  description:
    'Creates a new session on a fresh worktree branch, seeded with the source session’s Finalize summary (including the follow-up steps it flagged) rather than the whole transcript. Falls back to the tail of the conversation when the session never finalized. Defaults to the source session’s own agent; the new session inherits the source session’s owner.',
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(FollowUpSessionRequestSchema) },
  },
  responses: {
    201: {
      description:
        'New follow-up session plus the pre-stored seeded message id (null when autoStart).',
      content: jsonContent(
        z.object({ session: SessionComponent, seededMessageId: z.string().nullable() }),
      ),
    },
    400: errorResponse('Validation failed (prompt not a string or over the length cap).'),
    404: errorResponse('Source session not found, or target agent not found / not viewable.'),
    503: errorResponse('Auto-start requested but the chat handler is not initialized.'),
  },
});

// GET /api/sessions/:sessionId/messages
registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/messages',
  tags: ['Sessions'],
  summary: 'List messages in a session (oldest first)',
  description:
    'Without `paginated`, returns the full transcript when it fits the JSON response budget, otherwise a truncated envelope with the newest rows; `limit` slices the newest N. With `paginated=1`, returns a DB-limited keyset page (newest page first, `limit` page size, default 40, max 200) as a plain oldest-first array; pass `before` (the oldest loaded message id) to fetch the next older page. Powers the client reverse-infinite-scroll loader.',
  request: {
    params: sessionIdParams,
    query: z.object({
      limit: z.string().optional().openapi({
        description:
          'Newest N messages (positive integer). Legacy: in-memory slice. Paginated: DB page size, clamped to 200 (default 40).',
      }),
      paginated: z.string().optional().openapi({
        description:
          'Set to `1` (or `true`) to opt into DB-side keyset pagination (newest page first).',
      }),
      before: z.string().optional().openapi({
        description:
          'The oldest already-loaded message id. Returns the page of messages immediately older than it. Implies pagination.',
      }),
      strictCursor: z.string().optional().openapi({
        description:
          'Set to `1` to get 404 `cursor_not_found` when `before` names no message in this session, instead of an empty page (which otherwise also means the start of history).',
      }),
    }),
  },
  responses: {
    200: {
      description:
        'Message rows (oldest-first), or a truncated envelope for very large un-paginated transcripts.',
      content: jsonContent(z.union([z.array(MessageComponent), SessionMessagesListComponent])),
    },
    404: errorResponse(
      'Session not found (or hidden by ownership), or with `strictCursor=1` the `before` cursor is unknown (`code: cursor_not_found`).',
    ),
  },
});

// GET /api/sessions/:sessionId/credential-requests/:requestId
registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/credential-requests/{requestId}',
  tags: ['Sessions'],
  summary: 'Get session credential request status',
  description:
    'Returns metadata and status for an ephemeral credential request. Plaintext credential values are never returned by this endpoint.',
  request: { params: sessionCredentialRequestParams },
  responses: {
    200: {
      description: 'Credential request metadata and status.',
      content: jsonContent(SessionCredentialStatusResponse),
    },
    404: errorResponse('Session or credential request not found.'),
  },
});

// PUT /api/sessions/:sessionId/credential-requests/:requestId
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/credential-requests/{requestId}',
  tags: ['Sessions'],
  summary: 'Submit ephemeral session credentials',
  description:
    'Stores user-submitted credentials encrypted with a short TTL. The values are not added to chat history and are not returned by status reads.',
  request: {
    params: sessionCredentialRequestParams,
    body: { content: jsonContent(SubmitSessionCredentialRequestSchema) },
  },
  responses: {
    200: {
      description: 'Credential request accepted.',
      content: jsonContent(SessionCredentialStatusResponse),
    },
    400: errorResponse('Validation failed.'),
    404: errorResponse('Session not found.'),
  },
});

// POST /api/sessions/:sessionId/credential-requests/:requestId/consume
registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/credential-requests/{requestId}/consume',
  tags: ['Sessions'],
  summary: 'Consume ephemeral session credentials',
  description:
    'Returns plaintext values for the owning session. The same requestId can be consumed repeatedly until it expires, so an agent that loses the value (for example inside a throwaway subprocess) can re-fetch it instead of asking the user to resubmit. An expired or missing request returns 404; the encrypted payload is erased on expiry or delete.',
  request: { params: sessionCredentialRequestParams },
  responses: {
    200: {
      description: 'Plaintext values for the requested credentials.',
      content: jsonContent(ConsumeSessionCredentialResponse),
    },
    404: errorResponse('Session or available credential request not found.'),
  },
});

// GET /api/sessions/:sessionId/summary
export const SessionBoardProgressComponent = registerComponent(
  'SessionBoardProgress',
  z
    .object({
      projectId: z.string().nullable(),
      sessionCardId: z.string().nullable().openapi({
        description: 'The card this session works on, if any.',
      }),
      epic: z
        .object({
          id: z.string(),
          name: z.string(),
          state: z.string().nullable(),
          done: z.number().int().nonnegative(),
          total: z.number().int().nonnegative().openapi({
            description:
              'Every card of the epic, cancelled ones excluded, including cards left out of `cards`.',
          }),
        })
        .nullable()
        .openapi({
          description: "The session's linked epic, else its card's epic; null when it has neither.",
        }),
      phases: z
        .array(
          z.object({
            id: z.string(),
            name: z.string(),
            current: z.boolean().openapi({
              description: 'The first phase in saved order that still has work left.',
            }),
            done: z.number().int().nonnegative(),
            total: z.number().int().nonnegative(),
          }),
        )
        .openapi({ description: 'Epic phases in saved order; empty without an epic.' }),
      cards: z
        .array(
          z.object({
            id: z.string(),
            title: z.string(),
            column: z.string(),
            columnState: z.enum(['not_started', 'in_progress', 'review', 'done', 'cancelled']),
            assignee: z.string().nullable(),
            phaseId: z.string().nullable(),
            blocked: z.boolean().openapi({ description: 'A blocker of this card is not done.' }),
          }),
        )
        .openapi({
          description:
            "The epic's cards in phase order, then card order; empty when the session has no epic. Past 300 cards the list is trimmed (`truncated`), dropping finished cards first and never the session's own card; counts and `current` still cover every card.",
        }),
      truncated: z.boolean(),
    })
    .openapi({
      description: "A session's epic progress. Read by the desktop Code mode editor.",
    }),
);

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/board-progress',
  tags: ['Sessions'],
  summary: "Epic progress for a session's editor view",
  description:
    "The session's epic with phases and each card's column, assignee and blocked flag; no cards when the session has no epic. Small enough to poll.",
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'Board progress for the session.',
      content: jsonContent(SessionBoardProgressComponent),
    },
    404: errorResponse('Session not found or not readable.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/summary',
  tags: ['Sessions'],
  summary: 'Get session summary metadata',
  description:
    'Returns the compact metadata used by the chat header: linked kanban-card PR, latest Finalize PR fallback, title-inferred PR fallback, run snapshot, and loaded skills.',
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'Session summary metadata.',
      content: jsonContent(SessionSummaryComponent),
    },
    404: errorResponse('Session not found.'),
  },
});

// POST /api/sessions/:sessionId/extract-skill
registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/extract-skill',
  tags: ['Sessions'],
  summary: 'Turn this session into a skill (Skill Builder Phase 4)',
  description:
    "Hands the session's transcript to the project's Skill Builder coach agent, which mines the repeated context/procedures and drafts a SKILL.md via the skills write API (\"extract, don't invent\"). Spawns a fresh non-worktree coach session and returns its id; the coach streams a draft for the user to review/edit and save.",
  request: { params: sessionIdParams },
  responses: {
    201: {
      description: 'Skill Builder coach session spawned.',
      content: jsonContent(
        z.object({
          sessionId: z.string().openapi({ description: 'The new coach session id.' }),
          agentId: z.string().openapi({ description: 'The Skill Builder agent id.' }),
          session: SessionComponent.nullable(),
        }),
      ),
    },
    400: errorResponse('No messages, no resolvable project, or no Skill Builder coach agent.'),
    404: errorResponse('Session not found (or hidden by ownership).'),
  },
});

// PATCH /api/sessions/:sessionId
registerPath({
  method: 'patch',
  path: '/api/sessions/{sessionId}',
  tags: ['Sessions'],
  summary: 'Update session fields',
  description:
    "Updates the session's name, pin, `max_turns`, mode, ask mode `finalize_automation` and `acceptance_case_approval`. Setting `push` or `merge` from an agent credential (a session's spawn key, the Server Agent's, or the global API key) needs the session owner's approval for `set_level_push` / `set_level_merge` on this session, recorded through the approval ReAct action; without it the whole patch is refused with 403 `approval_required`. A person's login is not gated. Only a person may set `acceptance_case_approval`; an agent credential gets 403 `person_only`.",
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(PatchSessionRequestSchema) },
  },
  responses: {
    200: { description: 'Updated session.', content: jsonContent(SessionComponent) },
    400: errorResponse('Validation failed.'),
    403: levelApprovalRequiredResponse('set the level to Push or Auto Merge'),
    404: errorResponse('Session not found.'),
    503: errorResponse('Session environment transition support is unavailable.'),
  },
});

// PUT /api/sessions/:sessionId/linked-design
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/linked-design',
  tags: ['Sessions'],
  summary: 'Link (or unlink) a Design Studio design to a session',
  description:
    "Sets `linked_design_id` so the web client renders the design's live canvas in a preview pane beside the chat. Pass `designId: null` to clear the link. A non-null id must reference a design in the caller's active org.",
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(PutSessionLinkedDesignRequestSchema) },
  },
  responses: {
    200: { description: 'Updated session.', content: jsonContent(SessionComponent) },
    400: errorResponse('Validation failed.'),
    404: errorResponse('Session or design not found.'),
  },
});

export const SessionGitBranchResponseSchema = z
  .object({
    branch: z
      .string()
      .nullable()
      .openapi({ description: 'Checked-out branch; null on a detached HEAD.' }),
    upstream: z
      .string()
      .nullable()
      .openapi({ description: 'Upstream ref, e.g. `origin/feature/x`; null when none is set.' }),
    ahead: z.number().int().nullable().openapi({
      description:
        'Commits on HEAD missing from the upstream, or from the default branch when there is no upstream.',
    }),
    behind: z.number().int().nullable().openapi({
      description: 'Commits on the upstream missing from HEAD; null without an upstream.',
    }),
    localBranches: z
      .array(z.string())
      .openapi({ description: 'Local branches in the worktree, current first.' }),
  })
  .openapi('SessionGitBranch');

// GET /api/sessions/:sessionId/git-branch
registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/git-branch',
  tags: ['Sessions'],
  summary: "Read the session worktree's branch, upstream and ahead/behind counts",
  description:
    'The branch the session worktree has checked out (which the session follows), its upstream and how far apart they are as of the last fetch, and the local branches it could switch to. A session without a worktree reports its stored branch and nulls.',
  request: { params: sessionIdParams },
  responses: {
    200: { description: 'Branch status.', content: jsonContent(SessionGitBranchResponseSchema) },
    404: errorResponse('Session not found.'),
    500: errorResponse('The worktree could not be read.'),
  },
});

// PUT /api/sessions/:sessionId/worktree-branch
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/worktree-branch',
  tags: ['Sessions'],
  summary: 'Choose (or clear) the existing branch a session worktree checks out onto',
  description:
    'Before provisioning, sets `worktree_checkout_branch` so the session worktree starts directly on the chosen existing remote branch. After provisioning, switches the worktree onto the chosen existing branch: a local branch is checked out as it is, a remote one is fetched and tracked. Commits then land there and Finalize pushes it or updates its open PR. Commits left on the previous branch stay there and are named in a timeline note. Pass `branch: null` only before provisioning to clear the choice and revert to the default fresh `agent-hub/<agent>/session-<id>` branch. Active turns, Finalize runs, uncommitted changes, the repository default or session target branch, a branch another live session holds (`heldBySessionId`), and desktop-run sessions (their worktree is on their machine) are rejected.',
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(PutSessionWorktreeBranchRequestSchema) },
  },
  responses: {
    200: { description: 'Updated session.', content: jsonContent(SessionComponent) },
    400: errorResponse('Validation failed or session does not use a worktree.'),
    404: errorResponse('Session not found.'),
    409: errorResponse('The branch cannot be changed in the current session state.'),
  },
});

// PUT /api/sessions/:sessionId/target-branch
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/target-branch',
  tags: ['Sessions'],
  summary: "Set (or clear) the session's PR target branch",
  description:
    "Sets `pr_base_branch` on the session: the branch Finalize rebases onto and opens the PR against. It wins over the linked card/epic `pr_base_branch`; `branch: null` defers to those, then the repo default. Before provisioning, the worktree forks from the chosen target. On a provisioned worktree the session's own commits are rebased onto the new target (`git rebase --onto`). When that hits conflicts, or the worktree has uncommitted changes, the target is still saved and the agent is given a turn to finish the rebase; `retarget.kind` reports which. Active turns, Finalize runs, and pushed sessions are rejected.",
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(PutSessionTargetBranchRequestSchema) },
  },
  responses: {
    200: {
      description: 'Updated session plus the retarget outcome.',
      content: jsonContent(PutSessionTargetBranchResponseSchema),
    },
    400: errorResponse('Validation failed or session does not use a worktree.'),
    404: errorResponse('Session not found.'),
    409: errorResponse(
      'The target cannot be changed in the current session state (active turn, Finalize, pushed, or a git operation already in progress in the worktree).',
    ),
    502: errorResponse(
      'The worktree could not be rebased (git failure before any history changed).',
    ),
  },
});

// PUT /api/sessions/:sessionId/linked-epic
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/linked-epic',
  tags: ['Sessions'],
  summary: 'Link (or unlink) a kanban epic to a session for scoping mode',
  description:
    "Sets `linked_epic_id` so a scoping-mode session renders the Epic → Phase → Ticket flowchart and loads the epic's spec context. Pass `epicId: null` to clear the link. A non-null id must reference an epic on the session's own project board.",
  request: {
    params: sessionIdParams,
    body: {
      content: jsonContent(
        z.object({
          epicId: z
            .string()
            .nullable()
            .optional()
            .openapi({ description: 'Epic UUID to link, or null to unlink.' }),
        }),
      ),
    },
  },
  responses: {
    200: { description: 'Updated session.', content: jsonContent(SessionComponent) },
    404: errorResponse('Session or epic not found (incl. an epic on a different project).'),
  },
});

// POST /api/sessions/:sessionId/agents
registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/agents',
  tags: ['Sessions'],
  summary: 'Add a read-only advisor agent to a multi-agent session',
  description:
    'Session owner only. Adds a new participant instance, so the same agent (including the executor agent) may be added more than once. An optional model overrides that participant instance only. Advisor may belong to any project the caller can view. Reviewer-role agents are rejected.',
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(AddSessionAgentRequestSchema) },
  },
  responses: {
    200: { description: 'Updated session with roster.', content: jsonContent(SessionComponent) },
    400: errorResponse('Validation failed or model is invalid for the agent engine.'),
    403: errorResponse('Reviewer agents cannot join multi-agent sessions.'),
    404: errorResponse('Session or agent not found.'),
  },
});

// DELETE /api/sessions/:sessionId/agents/:participantId
registerPath({
  method: 'delete',
  path: '/api/sessions/{sessionId}/agents/{participantId}',
  tags: ['Sessions'],
  summary: 'Remove an advisor from a multi-agent session',
  description: 'Session owner only. Removes one advisor participant instance.',
  request: { params: sessionParticipantIdParams },
  responses: {
    200: { description: 'Updated session with roster.', content: jsonContent(SessionComponent) },
    404: errorResponse('Session or participant not found.'),
  },
});

// PUT /api/sessions/:sessionId/agents/:participantId/model
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/agents/{participantId}/model',
  tags: ['Sessions'],
  summary: 'Set the model for one advisor participant instance',
  description:
    'Session owner only. Pass null to restore the agent default for this participant instance.',
  request: {
    params: sessionParticipantIdParams,
    body: { content: jsonContent(PutSessionAgentModelRequestSchema) },
  },
  responses: {
    200: { description: 'Updated session with roster.', content: jsonContent(SessionComponent) },
    400: errorResponse('Model is invalid for the agent engine.'),
    404: errorResponse('Session or participant not found.'),
  },
});

// PUT /api/sessions/:sessionId/agents/:participantId/engine
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/agents/{participantId}/engine',
  tags: ['Sessions'],
  summary: 'Set the engine override for one advisor participant instance',
  description:
    'Session owner only. Forces a specific CLI engine for this advisor instance (so the same agent can run as a Claude / Codex / Cursor / Grok participant). Changing the engine resets that participant instance model to the engine default. Pass null to clear the override and re-inherit the agent engine.',
  request: {
    params: sessionParticipantIdParams,
    body: { content: jsonContent(PutSessionAgentEngineRequestSchema) },
  },
  responses: {
    200: { description: 'Updated session with roster.', content: jsonContent(SessionComponent) },
    400: errorResponse('Invalid engine.'),
    404: errorResponse('Session or participant not found.'),
  },
});

// DELETE /api/sessions/:sessionId
registerPath({
  method: 'delete',
  path: '/api/sessions/{sessionId}',
  tags: ['Sessions'],
  summary: 'Archive (soft-delete) a single session',
  description:
    'Kills any in-flight CLI process, closes the browser session best-effort, and marks the row with `deleted_at`. Recoverable for 24h via `POST /api/sessions/{sessionId}/restore`. When the session manages an epic, the epic stops too: epic and phase dispatch go off, the manager link is cleared (restore does not relink it) and workers with a turn in flight are interrupted, their cards left in place with a comment. `GET /api/sessions/{sessionId}/epic-close-impact` previews that.',
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'Archive ack.',
      content: jsonContent(z.object({ ok: z.literal(true), archived: z.literal(true) })),
    },
    404: errorResponse('Session not found.'),
  },
});

// POST /api/sessions/:sessionId/restore
registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/restore',
  tags: ['Sessions'],
  summary: 'Restore an archived session',
  request: { params: sessionIdParams },
  responses: {
    200: { description: 'Restored session.', content: jsonContent(SessionComponent) },
    404: errorResponse('Session not found.'),
    409: errorResponse(
      'Session is not archived, or (`desktop_cleanup_in_progress`) its desktop machine is removing the session worktree right now.',
    ),
  },
});

// PUT /api/sessions/:sessionId/engine
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/engine',
  tags: ['Sessions'],
  summary: 'Switch the engine for a session',
  description:
    "Resets the model to the new engine's default if the current model isn't valid for the chosen engine. Clears the `engine_session_id` so the next chat starts a fresh CLI side.",
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(PutSessionEngineRequestSchema) },
  },
  responses: {
    200: { description: 'Updated session.', content: jsonContent(SessionComponent) },
    400: errorResponse('Validation failed or invalid engine.'),
    404: errorResponse('Session not found.'),
  },
});

// PUT /api/sessions/:sessionId/model
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/model',
  tags: ['Sessions'],
  summary: 'Switch the model for a session',
  description:
    'Validates the model against the current engine\'s allowed models, including installed Codex capabilities. Returns 409 with `code: "cli_version_unsupported"` when the installed engine CLI is older than the model needs; the error names both versions and the update step. A changed model on a running session interrupts the current turn and sends Continue with the saved model. Idle sessions and unchanged selections do not start a turn.',
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(PutSessionModelRequestSchema) },
  },
  responses: {
    200: { description: 'Updated session.', content: jsonContent(SessionComponent) },
    400: errorResponse('Validation failed or model not valid for the current engine.'),
    404: errorResponse('Session not found.'),
    409: errorResponse(
      'The installed engine CLI is too old for this model, a newer selection superseded this one, or the session engine changed during the check.',
    ),
  },
});

// NOTE: `PUT /api/sessions/{sessionId}/worktree` was removed when Agent
// Hub locked to worktree-only sessions.

// PUT /api/sessions/:sessionId/reasoning-effort
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/reasoning-effort',
  tags: ['Sessions'],
  summary: 'Set the Codex reasoning ("thinking") level for a session',
  description:
    'Codex (`codex-cli`) sessions only. `high` (default) runs at `model_reasoning_effort=high`; `pro` runs at `xhigh` (max thinking, same model). Ignored for non-Codex engines.',
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(PutSessionReasoningEffortRequestSchema) },
  },
  responses: {
    200: { description: 'Updated session.', content: jsonContent(SessionComponent) },
    400: errorResponse('Validation failed.'),
    404: errorResponse('Session not found.'),
  },
});

// PUT /api/sessions/:sessionId/ask-mode
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/ask-mode',
  tags: ['Sessions'],
  summary: 'Legacy Ask toggle alias for Consult mode',
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(ToggleEnabledRequestSchema) },
  },
  responses: {
    200: { description: 'Updated session.', content: jsonContent(SessionComponent) },
    400: errorResponse('Validation failed.'),
    404: errorResponse('Session not found.'),
  },
});

// PUT /api/sessions/:sessionId/mode
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/mode',
  tags: ['Sessions'],
  summary: 'Set the session mode (chat | design)',
  description:
    'Folds the standalone Design Studio into the chat-mode picker. `chat` (default) is a normal coding session; `design` loads the design skill and produces HTML/CSS/JS artifacts in the session worktree. Flipping back to `chat` keeps those artifacts in the same checkout. `design` requires a session with an isolated worktree — setting it on a worktree-less session is rejected with 400 (`design_mode_requires_worktree`), since artifacts must live in the worktree and must not pollute the shared project checkout.',
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(PutSessionModeRequestSchema) },
  },
  responses: {
    200: { description: 'Updated session.', content: jsonContent(SessionComponent) },
    400: errorResponse('Validation failed.'),
    404: errorResponse('Session not found.'),
    503: errorResponse('Session environment transition support is unavailable.'),
  },
});

// GET /api/sessions/:sessionId/design-files
const SessionDesignFileComponent = z
  .object({
    path: z
      .string()
      .openapi({ description: 'Forward-slash path relative to the worktree `design/` dir.' }),
    size: z.number().openapi({ description: 'File size in bytes.' }),
    mtime: z.string().openapi({ description: 'Last-modified time, ISO 8601.' }),
  })
  .openapi('SessionDesignFile');

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/design-files',
  tags: ['Sessions'],
  summary: 'List design-mode artifacts produced in the session worktree',
  description:
    'Returns the regular files a `design`-mode session has written under its worktree `design/` dir. The web client renders these live in an iframe canvas; mobile/Electron (no in-app iframe) show this flat list plus an open-in-browser link to `/session-files/{sessionId}/design/<path>`. A worktree-less session (which can never enter design mode) and a session that wrote no artifacts both return an empty list.',
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'Design artifact listing.',
      content: jsonContent(z.object({ files: z.array(SessionDesignFileComponent) })),
    },
    404: errorResponse('Session not found.'),
  },
});

// PUT /api/sessions/:sessionId/react-loop
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/react-loop',
  tags: ['Sessions'],
  summary: 'Toggle the host-mediated ReAct loop on a session',
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(ToggleEnabledRequestSchema) },
  },
  responses: {
    200: { description: 'Updated session.', content: jsonContent(SessionComponent) },
    400: errorResponse('Validation failed.'),
    404: errorResponse('Session not found.'),
  },
});

// POST /api/sessions/:sessionId/rewind
registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/rewind',
  tags: ['Sessions'],
  summary: 'Rewind a Claude Code session to a checkpoint UUID',
  description:
    'Spawns `claude --resume <engine_session_id> --rewind-files <uuid>`. Supported only when `session.engine` is `claude-code`. Other engines: HTTP 400 with `code: checkpoint_rewind_unsupported_engine`.',
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(RewindRequestSchema) },
  },
  responses: {
    200: {
      description: 'Rewind kicked off.',
      content: jsonContent(
        z.object({ status: z.literal('rewind_started'), uuid: z.string(), sessionId: z.string() }),
      ),
    },
    400: errorResponse(
      'Body validation failed, engine does not support rewind, or session never captured a Claude engine session id.',
    ),
    404: errorResponse('Session or checkpoint not found.'),
    409: errorResponse('Session is actively running.'),
  },
});

// PATCH /api/sessions/:sessionId/checkpoints/:uuid
registerPath({
  method: 'patch',
  path: '/api/sessions/{sessionId}/checkpoints/{uuid}',
  tags: ['Sessions'],
  summary: 'Rename a checkpoint label',
  request: {
    params: sessionIdParams.extend({
      uuid: z.string().openapi({ description: 'Checkpoint UUID.' }),
    }),
    body: { content: jsonContent(PatchCheckpointRequestSchema) },
  },
  responses: {
    200: {
      description: 'Updated checkpoint.',
      content: jsonContent(
        z.object({ session_id: z.string(), uuid: z.string(), label: z.string() }),
      ),
    },
    400: errorResponse('Validation failed.'),
    404: errorResponse('Checkpoint not found.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/preview/ticket',
  tags: ['Sessions'],
  summary: 'Mint a single-use preview iframe ticket',
  description:
    "Returns a short-lived single-use ticket the SPA appends to the preview iframe `src` as `?ticket=…`. Browsers cannot attach `Authorization: Bearer …` to an iframe top-level navigation, so this endpoint is the bridge between the SPA's JWT session and the preview proxy. The ticket is bound to (sessionId, caller) and ~60 s TTL; on first hit the proxy consumes the ticket and writes a path-scoped HttpOnly cookie so sub-resources (.js/.css/images) authenticate automatically.",
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'Ticket minted.',
      content: jsonContent(
        z.object({
          ticket: z.string().openapi({
            description: 'Single-use opaque token (prefixed `ahpt_`). Append as `?ticket=…`.',
          }),
          ttlSeconds: z.number().int().openapi({
            description: 'Seconds the ticket remains valid before it must be re-minted.',
          }),
        }),
      ),
    },
    404: errorResponse('Session not found or not owned by the caller.'),
  },
});

registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/preview/viewing',
  tags: ['Sessions'],
  summary: 'Report the page the human is viewing in the preview pane',
  description:
    "Called by the preview pane as the human browses the session's preview. The route leads each chat turn as a note, and the `preview` tool's browser moves to it before its next action. Held in memory only. A pane renews its report every 5 minutes; one not renewed for 15 minutes stops counting. Send `route: null` when the pane closes.",
  request: {
    params: sessionIdParams,
    body: {
      content: jsonContent(
        z.object({
          route: z.string().nullable().openapi({
            description:
              'Path within the preview app (pathname, query and hash), starting with `/`. `null` clears it.',
          }),
          title: z.string().optional().openapi({ description: 'Document title of the page.' }),
          viewerId: z.string().optional().openapi({
            description:
              'Id of the reporting pane instance (1-64 of `A-Za-z0-9_-`). With `seq`, orders its reports: a report whose `seq` is not above the last one seen from that pane is ignored.',
          }),
          seq: z.number().int().nonnegative().optional().openapi({
            description:
              'Per-pane counter, increased on every report including renewals. Required with `viewerId`.',
          }),
        }),
      ),
    },
  },
  responses: {
    200: {
      description: 'Recorded (or cleared).',
      content: jsonContent(
        z.object({
          ok: z.literal(true),
          route: z.string().nullable(),
          applied: z.boolean().openapi({
            description:
              'False when the report was older than one already seen from the same pane.',
          }),
        }),
      ),
    },
    400: errorResponse('route is not a path starting with `/`, or viewerId/seq is malformed.'),
    404: errorResponse('Session not found or not owned by the caller.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/preview/stop',
  tags: ['Sessions'],
  summary: 'Stop worktree preview for a chat session',
  description:
    "Tears down compose/legacy preview runtimes for this session. Safe while boot is still in progress. For a desktop-run session (`runner_kind: desktop`), asks the owner's desktop app to stop the dev server it started in the linked folder; owner only.",
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'Preview teardown requested.',
      content: jsonContent(z.object({ ok: z.literal(true), stopped: z.literal(true) })),
    },
    404: errorResponse('Session not found.'),
    409: errorResponse(
      'Desktop-run session whose machine is offline, has no linked folder, or runs an app too old to preview.',
    ),
    500: errorResponse('Unexpected server error.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/workspace/ensure',
  tags: ['Sessions'],
  summary: 'Provision session git worktree',
  description:
    'Clones or reuses the per-session worktree so preview and file edits use the same checkout. Chat messages submitted during setup are queued and run automatically when the workspace and environment are ready. Idempotent when `worktree_path` is already set. While Finalize holds an existing worktree it returns at once with `skipped: true`; the next chat turn starts the environment.',
  request: { params: sessionIdParams },
  responses: {
    200: {
      description:
        'Worktree ready (or skipped for workflow / wizard sessions and during Finalize).',
      content: jsonContent(
        z.object({
          ok: z.literal(true),
          skipped: z.boolean(),
          worktreePath: z.string(),
          session: SessionComponent,
        }),
      ),
    },
    404: errorResponse('Session not found.'),
    503: errorResponse('Provisioning not wired on this server.'),
    500: errorResponse('Unexpected server error.'),
  },
});

export const SessionMoveBody = z
  .discriminatedUnion('to', [
    z.object({ to: z.literal('cloud') }),
    z.object({
      to: z.literal('machine'),
      machineId: z.string().min(1).max(256).openapi({
        description: "One of the caller's connected machines with a folder linked to the project.",
      }),
    }),
  ])
  .openapi('SessionMoveRequest');

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/move',
  tags: ['Sessions'],
  summary: "Move a session between the Hub and one of its owner's machines",
  description:
    "Owner only, signed in (agent keys are refused). `to: cloud` moves a desktop-run session to the Hub: the machine pushes the session's branch (everything must be committed) and the Hub checks it out into its own worktree; no Finalize starts. `to: machine` moves a Hub session to the caller's connected machine: the Hub pushes its worktree's branch (everything must be committed), the machine fetches it into its linked repo, and the session becomes desktop-run; its next turn there starts a new CLI conversation seeded with the transcript. The move runs in the background; progress and failures are posted in the session.",
  request: {
    params: sessionIdParams,
    body: { content: jsonContent(SessionMoveBody), required: true },
  },
  responses: {
    202: {
      description: 'Move started.',
      content: jsonContent(z.object({ ok: z.literal(true), message: z.string() })),
    },
    400: errorResponse(
      'Bad body, already where asked, a mode or agent that cannot run on a machine, or no git host.',
    ),
    403: errorResponse('Not signed in, or not the session owner.'),
    404: errorResponse('Session or agent not found.'),
    409: errorResponse(
      'Machine offline, not linked or too old, a turn is running, or a move or Finalize is in progress.',
    ),
  },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/ship',
  tags: ['Sessions'],
  summary: 'Ship session work (Create ticket & PR)',
  description:
    'Operator-initiated publish for ad-hoc sessions: injects the `create-ticket-and-pr` skill, records a system callout in chat, and starts an agent turn without persisting a visible user slash-command message.',
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'Ship workflow started.',
      content: jsonContent(z.object({ ok: z.literal(true) })),
    },
    400: errorResponse('Session has no worktree.'),
    404: errorResponse('Session, agent, or skill not found.'),
    409: errorResponse(
      'Session is streaming, ship is in progress, is a resolve-PR session, or is a spike session.',
    ),
    403: errorResponse('Disabled in workflow mode.'),
    500: errorResponse('Unexpected server error.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/preview/start',
  tags: ['Sessions'],
  summary: 'Start worktree preview for a chat session',
  description:
    "Boots the project preview runtime for this session (human-initiated only; agent `<agenthub:preview>` blocks are ignored). Progress and iframe URL are delivered over WebSocket as `agenthub_preview` events. A desktop-run session (`runner_kind: desktop`) never boots on the Hub: its owner's desktop app runs `prEnv.devServer` (plain env only, no secrets) in the linked folder, and the event carries `fullUrl: http://localhost:<port>` plus `runsOn`. Owner only.",
  request: {
    params: sessionIdParams,
    body: {
      content: jsonContent(
        z
          .object({
            route: z.string().optional().openapi({
              description:
                'In-app route to load (must start with `/`). Defaults to first capture route or `/`.',
            }),
            reason: z.string().optional(),
            mode: z.enum(['rebuild', 'restart-server']).optional().openapi({
              description:
                'Start path. `rebuild` (default) runs the configured `buildCommand` then `startCommand`; `restart-server` skips the build and recycles only the server process, reusing the existing build output.',
            }),
          })
          .openapi({ description: 'Optional preview task overrides.' }),
      ),
    },
  },
  responses: {
    200: {
      description: 'Preview boot kicked off.',
      content: jsonContent(z.object({ ok: z.literal(true), started: z.literal(true) })),
    },
    400: errorResponse(
      'Desktop-run session in a project without `prEnv.devServer`; the machine still watches for an app the user starts.',
    ),
    404: errorResponse('Session not found.'),
    409: errorResponse(
      'Session workspace is not ready yet, or a desktop-run session whose machine is offline, has no linked folder, or runs an app too old to preview.',
    ),
    500: errorResponse('Unexpected server error.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/preview/state',
  tags: ['Sessions'],
  summary: 'Get current preview state for a chat session',
  description:
    'Returns the current `agenthub_preview` event for the session — the same wire shape delivered live over WebSocket and on the WS connect-snapshot — or `{ event: null }` when no compose preview is active. The client uses this to reconcile a preview pane that is stuck on `preview_starting` because a live `ready` event was dropped while the socket stayed open (no reconnect, so the connect-snapshot never replayed).',
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'Current preview event, or null when none is active.',
      content: jsonContent(
        z.object({
          event: z
            .object({
              type: z.literal('agenthub_preview'),
              kind: z.enum(['preview_starting', 'preview', 'preview_failed']),
              sessionId: z.string(),
              previewId: z.string(),
              target: z.literal('client'),
              route: z.string(),
              previewUrl: z.string().optional(),
              fullUrl: z.string().optional(),
              port: z.number().optional(),
              screenshotPath: z.string().nullable(),
              logTail: z.array(z.string()),
              error: z.string().optional(),
              ports: z
                .array(
                  z.object({
                    internalPort: z.number(),
                    label: z.string(),
                    primary: z.boolean(),
                    url: z.string(),
                  }),
                )
                .optional()
                .openapi({ description: 'Every detected port, for a desktop-run session.' }),
              runsOn: z
                .object({ machineId: z.string(), machineName: z.string().nullable() })
                .optional()
                .openapi({
                  description:
                    'Set for a desktop-run session: the app listens on this machine, so `fullUrl` is its localhost and only the desktop app on that machine can load it. Asking also keeps that machine detecting ports for a few minutes.',
                }),
            })
            .nullable()
            .openapi({
              description:
                'The current preview snapshot event, or null when no preview is active for the session.',
            }),
        }),
      ),
    },
    404: errorResponse('Session not found.'),
    500: errorResponse('Unexpected server error.'),
  },
});

// Session code-diff pane

const ChangeStatusSchema = z.enum([
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'type-changed',
]);

export const SessionChangeFileComponent = registerComponent(
  'SessionChangeFile',
  z
    .object({
      path: z.string().openapi({ description: 'Repo-relative path (new path for renames).' }),
      oldPath: z.string().optional().openapi({ description: 'Previous path for renames/copies.' }),
      status: ChangeStatusSchema,
      additions: z.number().int(),
      deletions: z.number().int(),
      binary: z.boolean(),
      untracked: z
        .boolean()
        .openapi({ description: 'True for files git is not tracking yet (freshly created).' }),
    })
    .openapi({ description: 'One changed file in a session worktree.' }),
);

export const SessionChangesComponent = registerComponent(
  'SessionChanges',
  z
    .object({
      diffBase: z.enum(['branch', 'working-tree']).openapi({
        description:
          '`branch`: a session worktree diffed against the merge-base with its base branch. `working-tree`: a local folder edited in place, diffed against its own HEAD, so only uncommitted (staged, unstaged, untracked) changes appear.',
      }),
      notGitRepo: z.boolean().openapi({
        description:
          'True when a work-in-place folder is not a git repository. `files` is then empty.',
      }),
      baseBranch: z.string().nullable(),
      baseSha: z.string().nullable().openapi({
        description:
          'SHA the diff is anchored to: the merge-base for `branch`, HEAD for `working-tree` (null if unresolved or the repo has no commits).',
      }),
      headSha: z.string().nullable(),
      branch: z.string().nullable(),
      dirty: z
        .boolean()
        .openapi({ description: 'True when the worktree has uncommitted changes.' }),
      files: z.array(SessionChangeFileComponent),
      truncated: z
        .boolean()
        .openapi({ description: 'True when the file list was capped at the server limit.' }),
      scope: z.enum(['all', 'committed']).openapi({
        description:
          '`all`: committed, uncommitted and untracked work. `committed`: only what the commits changed, the merge-base against HEAD. A desktop app too old to honor `?scope=committed` answers with `all`.',
      }),
    })
    .openapi({ description: 'Total session delta (committed + uncommitted + untracked) vs base.' }),
);

export const SessionFileDiffComponent = registerComponent(
  'SessionFileDiff',
  z
    .object({
      path: z.string(),
      status: ChangeStatusSchema,
      binary: z.boolean(),
      unifiedDiff: z
        .string()
        .openapi({ description: 'Unified diff body. Empty when binary or tooLarge.' }),
      tooLarge: z
        .boolean()
        .openapi({ description: 'True when the patch exceeded the byte cap and was withheld.' }),
    })
    .openapi({ description: 'Unified diff for a single changed file.' }),
);

// GET /api/sessions/:sessionId/changes
registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/changes',
  tags: ['Sessions'],
  summary: 'List files changed in a session worktree',
  description:
    "For a worktree session, returns the total session delta (committed, uncommitted, and untracked files) diffed against the merge-base of the base branch and the worktree HEAD. For a session that edits a local folder in place, returns the folder's uncommitted changes vs HEAD (`diffBase: working-tree`); a folder that is not a git repository returns `notGitRepo: true` with no files. Owner-filtered; a session the caller does not own returns 404. Other sessions with no worktree return an empty file list.",
  request: {
    params: sessionIdParams,
    query: z.object({
      scope: z.enum(['all', 'committed']).optional().openapi({
        description:
          '`committed` lists only what the session branch committed (merge-base against HEAD), leaving out uncommitted and untracked files. Default `all`. Has no effect on a work-in-place folder.',
      }),
    }),
  },
  responses: {
    200: { description: 'Session change summary.', content: jsonContent(SessionChangesComponent) },
    400: errorResponse('scope is not all or committed.'),
    404: errorResponse('Session not found.'),
    500: errorResponse('Failed to compute session changes.'),
    503: errorResponse(
      'A desktop-run session whose computer is offline, too old to answer, or did not answer in time.',
    ),
  },
});

// GET /api/sessions/:sessionId/changes/diff
registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/changes/diff',
  tags: ['Sessions'],
  summary: 'Unified diff for a single changed file',
  description:
    "Returns the unified diff for one file in a session worktree, or in the project folder (vs HEAD) for a session that edits it in place. The `file` must be a repo-relative path that the server reports as changed for this session — absolute paths and `..` traversal are rejected, and paths outside the changed-file set return 404 (the endpoint is membership-gated so it can't be used as an arbitrary file-read primitive). Whether a file is tracked vs. untracked is determined server-side. Binary and oversized diffs return an empty body with `binary`/`tooLarge` set.",
  request: {
    params: sessionIdParams,
    query: z.object({
      file: z
        .string()
        .openapi({ description: 'Repo-relative path to diff (new path for renames).' }),
    }),
  },
  responses: {
    200: { description: 'File diff.', content: jsonContent(SessionFileDiffComponent) },
    400: errorResponse('Missing or invalid (absolute / out-of-worktree) file path.'),
    404: errorResponse(
      'Session not found, has no worktree or git folder, or file is not a session change.',
    ),
    500: errorResponse('Failed to compute file diff.'),
    503: errorResponse(
      'A desktop-run session whose computer is offline, too old to answer, or did not answer in time.',
    ),
  },
});

export const SessionCommitComponent = registerComponent(
  'SessionCommit',
  z
    .object({
      sha: z.string(),
      shortSha: z.string(),
      subject: z.string(),
      author: z.string(),
      date: z.string().openapi({ description: 'ISO 8601 author date.' }),
    })
    .openapi({ description: 'One commit the session made on top of its base.' }),
);

const commitShaParams = sessionIdParams.extend({
  sha: z.string().openapi({ description: 'Full 40-character commit SHA.' }),
});

// GET /api/sessions/:sessionId/changes/commits
registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/changes/commits',
  tags: ['Sessions'],
  summary: "List a session's commits since its base",
  description:
    "Commits on the session worktree's HEAD since the merge-base with its base branch (the same base as `/changes`), newest first, capped at 200. Owner-filtered.",
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'Session commits.',
      content: jsonContent(
        z.object({
          baseBranch: z.string().nullable(),
          baseSha: z.string().nullable(),
          commits: z.array(SessionCommitComponent),
          truncated: z.boolean(),
        }),
      ),
    },
    404: errorResponse('Session not found or has no worktree.'),
    500: errorResponse('Failed to list commits.'),
    503: errorResponse(
      'A desktop-run session whose computer is offline, too old to answer, or did not answer in time.',
    ),
  },
});

// GET /api/sessions/:sessionId/changes/commits/:sha
registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/changes/commits/{sha}',
  tags: ['Sessions'],
  summary: 'List the files one session commit changed',
  description:
    'Files the commit changed against its first parent (the empty tree for a root commit). The commit must be one of the session commits; any other returns 404.',
  request: { params: commitShaParams },
  responses: {
    200: {
      description: 'Commit files.',
      content: jsonContent(
        z.object({
          sha: z.string(),
          parentSha: z.string().nullable(),
          files: z.array(SessionChangeFileComponent.omit({ untracked: true })),
          truncated: z.boolean(),
        }),
      ),
    },
    400: errorResponse('sha is not a full commit SHA.'),
    404: errorResponse(
      'Session not found, has no worktree, or the commit is not a session commit.',
    ),
    500: errorResponse('Failed to read the commit.'),
    503: errorResponse(
      'A desktop-run session whose computer is offline, too old to answer, or did not answer in time.',
    ),
  },
});

// GET /api/sessions/:sessionId/changes/commits/:sha/diff
registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/changes/commits/{sha}/diff',
  tags: ['Sessions'],
  summary: 'Unified diff for one file in one session commit',
  request: {
    params: commitShaParams,
    query: z.object({ file: z.string().openapi({ description: 'Repo-relative path.' }) }),
  },
  responses: {
    200: { description: 'File diff.', content: jsonContent(SessionFileDiffComponent) },
    400: errorResponse('Missing or invalid file path or sha.'),
    404: errorResponse(
      'Session not found, has no worktree, or the commit is not a session commit.',
    ),
    500: errorResponse('Failed to compute the diff.'),
    503: errorResponse(
      'A desktop-run session whose computer is offline, too old to answer, or did not answer in time.',
    ),
  },
});

export const SessionFileWriteBody = z
  .object({
    path: z.string().min(1).openapi({ description: 'Path relative to the session folder.' }),
    content: z
      .string()
      .openapi({ description: 'The new file text (UTF-8, at most 1,000,000 bytes).' }),
    version: z.string().min(1).openapi({
      description:
        'The `version` the editor read. The save is refused when the file no longer has it.',
    }),
  })
  .openapi('SessionFileWriteRequest');

const SessionFileEntryComponent = registerComponent(
  'SessionFileEntry',
  z.object({ name: z.string(), path: z.string(), directory: z.boolean() }),
);

// GET /api/sessions/:sessionId/files
registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/files',
  tags: ['Sessions'],
  summary: "List one folder of a session's worktree",
  description:
    "Entries of one folder in the session's worktree (or, for a desktop-run session, its folder on that computer), folders first. `.git` is never listed. Capped at 2000 entries.",
  request: {
    params: sessionIdParams,
    query: z.object({
      path: z.string().optional().openapi({ description: 'Folder path; the root when absent.' }),
    }),
  },
  responses: {
    200: {
      description: 'Folder entries.',
      content: jsonContent(
        z.object({
          path: z.string(),
          entries: z.array(SessionFileEntryComponent),
          truncated: z.boolean(),
        }),
      ),
    },
    400: errorResponse('Invalid folder path, or not a folder.'),
    404: errorResponse('Session not found, has no worktree, or the folder does not exist.'),
    500: errorResponse('Failed to list the folder.'),
    503: errorResponse(
      'A desktop-run session whose computer is offline, too old to answer, or did not answer in time.',
    ),
  },
});

const SessionFileReadComponent = registerComponent(
  'SessionFileContent',
  z
    .object({
      path: z.string(),
      size: z.number().int(),
      tooLarge: z.boolean(),
      binary: z.boolean(),
      unsupportedEncoding: z.boolean().optional().openapi({
        description: 'True for a text file that is not valid UTF-8; it is not offered for editing.',
      }),
      version: z.string().nullable().openapi({
        description: 'Opaque version of the bytes read (sha256); send it back to save.',
      }),
      content: z
        .string()
        .optional()
        .openapi({ description: 'UTF-8 text; absent for binary, too large or non-UTF-8 files.' }),
    })
    .openapi({ description: 'One file of the session folder, for the browser editor.' }),
);

// GET /api/sessions/:sessionId/file
registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/file',
  tags: ['Sessions'],
  summary: "Read one file of a session's worktree",
  description:
    'Text and version of one file, for the browser Code view editor. Files over 1,000,000 bytes report `tooLarge` and binary files report `binary`, both without content. Paths in `.git` or outside the folder (symlinks followed) are refused.',
  request: {
    params: sessionIdParams,
    query: z.object({ path: z.string().openapi({ description: 'File path.' }) }),
  },
  responses: {
    200: { description: 'File content.', content: jsonContent(SessionFileReadComponent) },
    400: errorResponse('Missing or invalid path, or not a file.'),
    404: errorResponse('Session not found, has no worktree, or the file does not exist.'),
    500: errorResponse('Failed to read the file.'),
    503: errorResponse(
      'A desktop-run session whose computer is offline, too old to answer, or did not answer in time.',
    ),
  },
});

// PUT /api/sessions/:sessionId/file
registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/file',
  tags: ['Sessions'],
  summary: "Save one file of a session's worktree",
  description:
    "Writes the file only if it still has the `version` the editor read; otherwise answers 409 with the current version, and refuses any save while the session's agent turn is running, so an agent's write is never overwritten silently. A successful save broadcasts `code_changed` for the session, and the agent reads the file from disk on its next turn.",
  request: { params: sessionIdParams, body: { content: jsonContent(SessionFileWriteBody) } },
  responses: {
    200: {
      description: 'Saved.',
      content: jsonContent(
        z.object({ path: z.string(), version: z.string(), size: z.number().int() }),
      ),
    },
    400: errorResponse('Invalid body or path, or not a file.'),
    404: errorResponse('Session not found or has no worktree.'),
    409: {
      description:
        'Not saved: the file changed (or was deleted) since it was read (`stale_version`, with the current version), an agent turn is running in the folder and may be writing files (`agent_running`), a background shell the agent started is still running in the folder (`background_shell_running`), or the session is moving between Cloud and a computer (`session_moving`).',
      content: jsonContent(
        z.object({
          error: z.enum([
            'stale_version',
            'agent_running',
            'background_shell_running',
            'session_moving',
          ]),
          message: z.string(),
          currentVersion: z.string().nullable().optional(),
        }),
      ),
    },
    413: errorResponse('The content is larger than 1,000,000 bytes.'),
    500: errorResponse('Failed to save the file.'),
    503: errorResponse(
      'A desktop-run session whose computer is offline, too old to answer, or did not answer in time.',
    ),
  },
});

registerPath({
  method: 'get',
  path: '/api/active-tasks',
  tags: ['Sessions'],
  summary: 'Read active chat tasks',
  responses: {
    200: {
      description: 'Visible active tasks.',
      content: jsonContent(
        z.array(
          z.object({
            sessionId: z.string(),
            messageId: z.string(),
            agentId: z.string(),
            engine: z.string(),
            model: z.string().nullable(),
            prompt: z.string(),
            content: z.string(),
            startedAt: z.string(),
          }),
        ),
      ),
    },
    500: errorResponse('Task storage unavailable.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/finalize-readiness',
  tags: ['Sessions'],
  summary: 'Whether Finalize may start for this session now',
  description:
    'Owner only. Lists every reason not to start a Finalize run: a non-shipping mode, a pushed session, a desktop-run session (Finalize starts on its machine), uncommitted changes, nothing to ship, a branch behind its base (last fetched ref; no fetch), a running turn (its CLI, or the ReAct actions, approval waits, continuations and turn-end tail after it), or an open or parked run. Read by `finalize.sh readiness|start`.',
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'Readiness and the facts behind it.',
      content: jsonContent(
        z.object({
          sessionId: z.string(),
          projectId: z.string().nullable(),
          ready: z.boolean(),
          blockers: z.array(
            z.object({
              code: z.enum(FINALIZE_READINESS_BLOCKER_CODES),
              message: z.string(),
            }),
          ),
          branch: z.string().nullable(),
          baseBranch: z.string().nullable(),
          behindBase: z.number().int().nonnegative().nullable(),
          hasUncommitted: z.boolean().nullable(),
          committable: z.boolean().nullable(),
          turnRunning: z.boolean(),
          finalizeAutomation: z.string(),
          latestRun: z.object({ id: z.string(), status: z.string() }).nullable(),
        }),
      ),
    },
    404: errorResponse('Session not found or not owned by the caller.'),
    500: errorResponse('Worktree status failed.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/cancel',
  tags: ['Sessions'],
  summary: "Stop the session's running turn",
  description:
    "The REST form of the chat socket's `cancel` frame (the Stop button), with the same owner gate and effects: stops the CLI, the ReAct chain and parked approvals, and clears queued messages. Idempotent.",
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'Stop requested.',
      content: jsonContent(
        z.object({
          ok: z.literal(true),
          sessionId: z.string(),
          wasRunning: z.boolean().describe('A CLI turn was running when the stop landed.'),
        }),
      ),
    },
    404: errorResponse('Session not found or not owned by the caller.'),
    503: errorResponse('Stop is not wired on this server.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/worktree-changes',
  tags: ['Sessions'],
  summary: 'Read session branch and worktree changes, including commits ahead',
  request: { params: sessionIdParams },
  responses: {
    200: {
      description: 'Git status from the session worktree, including desktop-run worktrees.',
      content: jsonContent(
        z.object({
          branch: z.string().nullable(),
          commitsAhead: z
            .number()
            .int()
            .nonnegative()
            .nullable()
            .describe(
              'Commits ahead of upstream, or default branch without upstream; null if unavailable.',
            ),
          hasUncommitted: z.boolean(),
          hasUnpushed: z.boolean(),
          committable: z.boolean(),
          headSha: z.string().nullable(),
        }),
      ),
    },
    404: errorResponse('Session or worktree not found.'),
    500: errorResponse('Worktree status failed.'),
  },
});
