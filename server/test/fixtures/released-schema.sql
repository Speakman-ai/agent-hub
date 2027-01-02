-- Schema of release 2.31.355. Written by the release workflow; do not edit.
CREATE TABLE hub_database_file (
    key         TEXT PRIMARY KEY CHECK(key = 'file'),
    file        TEXT NOT NULL,
    copied      INTEGER NOT NULL DEFAULT 0,
    second_hub  INTEGER,
    copied_from TEXT
  );
CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      name TEXT NOT NULL,
      title_source TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    , engine TEXT NOT NULL DEFAULT 'claude-code', model TEXT NOT NULL DEFAULT 'claude-opus-4-6', engine_session_id TEXT, use_worktree INTEGER NOT NULL DEFAULT 1, worktree_path TEXT, worktree_branch TEXT, git_worktree_detected INTEGER DEFAULT NULL, resolve_pr_head_branch TEXT DEFAULT NULL, worktree_checkout_branch TEXT DEFAULT NULL, pr_base_branch TEXT DEFAULT NULL, pr_base_pending_from TEXT DEFAULT NULL, pr_base_pending_to_sha TEXT DEFAULT NULL, pr_base_pending_fork_sha TEXT DEFAULT NULL, pr_base_pending_head_sha TEXT DEFAULT NULL, pr_base_target_changed INTEGER NOT NULL DEFAULT 0, changes_ready TEXT DEFAULT NULL, code_changed_at TEXT DEFAULT NULL, stale_pr_notified_at TEXT DEFAULT NULL, cron_id INTEGER, ask_mode INTEGER NOT NULL DEFAULT 0, react_loop_enabled INTEGER NOT NULL DEFAULT 1, computer_tool_enabled INTEGER, session_mode TEXT NOT NULL DEFAULT 'chat', conversation_reset_pending INTEGER NOT NULL DEFAULT 0, conversation_generation INTEGER NOT NULL DEFAULT 0, session_env_adapter TEXT, reasoning_effort TEXT DEFAULT NULL, pending_skill_context TEXT DEFAULT NULL, auto_ship_on_complete INTEGER NOT NULL DEFAULT 0, finalize_automation TEXT NOT NULL DEFAULT 'manual', acceptance_case_approval TEXT NOT NULL DEFAULT 'person', last_turn_error TEXT DEFAULT NULL, failover_exhausted_engines TEXT DEFAULT NULL, deleted_at TEXT DEFAULT NULL, wiki_hybrid_rag_consumed INTEGER NOT NULL DEFAULT 0, web_search_calls_used INTEGER NOT NULL DEFAULT 0, code_rag_consumed INTEGER NOT NULL DEFAULT 0, wiki_hybrid_rag_budget_version INTEGER NOT NULL DEFAULT 0, orchestration_phase TEXT DEFAULT NULL, orchestration_meta TEXT DEFAULT NULL, state TEXT DEFAULT NULL, owner_user_id TEXT DEFAULT NULL, max_turns INTEGER NOT NULL DEFAULT 10, linked_design_id TEXT DEFAULT NULL, resume_attempts INTEGER NOT NULL DEFAULT 0, linked_epic_id TEXT DEFAULT NULL, linked_spec_item_id TEXT DEFAULT NULL, spike_card_id TEXT DEFAULT NULL, epic_planning INTEGER DEFAULT NULL, autopilot_session_config TEXT DEFAULT NULL, discarded_at TEXT DEFAULT NULL, sidebar_parent_id TEXT DEFAULT NULL, fork_from_engine_session_id TEXT DEFAULT NULL, sidebar_seq INTEGER DEFAULT NULL, spawned_from_session_id TEXT DEFAULT NULL, worker_card_id TEXT DEFAULT NULL, hidden INTEGER NOT NULL DEFAULT 0, simple_chat INTEGER NOT NULL DEFAULT 0, runner_kind TEXT DEFAULT NULL, runner_machine_id TEXT DEFAULT NULL, runner_machine_name TEXT DEFAULT NULL, runner_branch TEXT DEFAULT NULL, runner_worktree_name TEXT DEFAULT NULL, runner_history_pending INTEGER NOT NULL DEFAULT 0, finalize_automation_set_by TEXT DEFAULT NULL, session_mode_set_by TEXT DEFAULT NULL, dev_server_wizard_project_id TEXT DEFAULT NULL, pinned_at TEXT DEFAULT NULL);
CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), engine TEXT, model TEXT, attachments TEXT, metadata TEXT, agent_id TEXT, agent_name TEXT, agent_color TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE heartbeat_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      timestamp TEXT NOT NULL DEFAULT (datetime('now')),
      prompt TEXT NOT NULL,
      result TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'success', 'error'))
    );
CREATE TABLE crons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      schedule TEXT NOT NULL,
      timezone TEXT,
      prompt TEXT NOT NULL,
      cwd TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run TEXT,
      last_result TEXT,
      timeout_ms INTEGER,
      notify_on_run INTEGER NOT NULL DEFAULT 0,
      engine TEXT,
      owner_user_id TEXT,
      shared INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    , next_run_at TEXT, model TEXT, skill_principal_agent_id TEXT, routine_skill TEXT, project_id TEXT);
CREATE TABLE session_agents (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      model TEXT,
      engine TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      added_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE request_idempotency (
      scope TEXT NOT NULL,
      route TEXT NOT NULL,
      key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      session_id TEXT NOT NULL,
      -- What the request produced besides the session (a reply's message id).
      result_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (scope, route, key)
    );
CREATE TABLE active_tasks (
      session_id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      pid INTEGER,
      prompt TEXT NOT NULL,
      streamed_output TEXT NOT NULL DEFAULT '',
      engine TEXT NOT NULL,
      model TEXT,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','done','error','cancelled')),
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE restart_resumes (
      session_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      content TEXT NOT NULL,
      work TEXT NOT NULL,
      notice_message_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('waiting','started','owed','stopped','gave_up')),
      interrupted_at INTEGER NOT NULL,
      run_id TEXT,
      run_card_id TEXT,
      run_project_id TEXT,
      run_head_sha TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE slack_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      thread_ts TEXT,
      user_id TEXT NOT NULL,
      user_message TEXT NOT NULL,
      bot_response TEXT,
      timestamp TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE cron_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cron_id INTEGER NOT NULL,
      timestamp TEXT NOT NULL DEFAULT (datetime('now')),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'success', 'error')),
      result TEXT,
      duration_ms INTEGER,
      FOREIGN KEY (cron_id) REFERENCES crons(id) ON DELETE CASCADE
    );
CREATE TABLE slack_bots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      bot_token TEXT NOT NULL,
      app_token TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      channel_map TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE heartbeat_state (
      agent_id TEXT PRIMARY KEY,
      next_run_at TEXT,
      last_run_at TEXT
    );
CREATE TABLE session_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_kind TEXT NOT NULL CHECK(parent_kind IN ('message','heartbeat','cron')),
      parent_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      payload TEXT NOT NULL,
      timestamp TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE session_progress (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      message_id TEXT,
      step TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('started','completed','failed')),
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      detail TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE session_context_usage (
      session_id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE session_credential_requests (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      service TEXT NOT NULL,
      purpose TEXT NOT NULL,
      fields_json TEXT NOT NULL,
      values_enc TEXT NOT NULL,
      submitted_at TEXT NOT NULL,
      consumed_at TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, request_id),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE google_chat_message_links (
      id TEXT PRIMARY KEY,
      message_name TEXT NOT NULL,
      space_name TEXT NOT NULL,
      thread_name TEXT,
      session_id TEXT NOT NULL,
      user_id TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      replied_at TEXT,
      reply_message_name TEXT,
      UNIQUE(message_name, session_id),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE google_chat_session_posts (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      space_name TEXT NOT NULL,
      thread_name TEXT,
      message_name TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE google_chat_event_subscriptions (
      user_id TEXT PRIMARY KEY,
      subscription_name TEXT UNIQUE,
      authority TEXT,
      state TEXT NOT NULL,
      expire_time TEXT,
      suspension_reason TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
CREATE TABLE google_chat_unread_messages (
      user_id TEXT NOT NULL,
      message_name TEXT NOT NULL,
      space_name TEXT NOT NULL,
      create_time TEXT NOT NULL,
      PRIMARY KEY (user_id, message_name)
    );
CREATE TABLE google_chat_space_reads (
      user_id TEXT NOT NULL,
      space_name TEXT NOT NULL,
      read_through TEXT NOT NULL,
      PRIMARY KEY (user_id, space_name)
    );
CREATE TABLE google_chat_subscription_owners (
      subscription_name TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      authority TEXT,
      retired_at TEXT
    );
CREATE TABLE google_chat_unrouted_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subscription_name TEXT NOT NULL,
      envelope TEXT NOT NULL,
      received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
CREATE TABLE google_chat_deleted_messages (
      user_id TEXT NOT NULL,
      message_name TEXT NOT NULL,
      deleted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (user_id, message_name)
    );
CREATE TABLE google_chat_user_seq (
      user_id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL
    );
CREATE TABLE google_chat_unread_versions (
      user_id TEXT NOT NULL,
      space_name TEXT NOT NULL,
      version INTEGER NOT NULL,
      PRIMARY KEY (user_id, space_name)
    );
CREATE TABLE hub_channels (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      name TEXT NOT NULL,
      focus TEXT,
      is_main INTEGER NOT NULL DEFAULT 0,
      unread_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      archived_at TEXT
    );
CREATE TABLE hub_relay_sessions (
      session_id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      last_reported_message_id TEXT,
      last_needs_input TEXT,
      pending_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE hub_relay_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE artifacts (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      content_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      storage_kind TEXT NOT NULL,
      storage_key TEXT NOT NULL,
      storage_bucket TEXT,
      storage_region TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE verification_evidence (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      artifact_id TEXT,
      feature_id TEXT NOT NULL,
      feature_name TEXT NOT NULL,
      proof TEXT NOT NULL,
      result TEXT NOT NULL CHECK (result IN ('pass', 'fail', 'unverifiable')),
      commit_sha TEXT,
      fingerprint TEXT,
      note TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE session_replays (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      -- Bumped on every write (insert + chunked append); powers the dashboard's
      -- "live"/in-progress signal for continuous captures. See migration block
      -- below for existing installs.
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      duration_ms INTEGER NOT NULL DEFAULT 0,
      event_count INTEGER NOT NULL DEFAULT 0,
      size INTEGER NOT NULL DEFAULT 0,
      uncompressed_size INTEGER NOT NULL DEFAULT 0,
      storage_kind TEXT NOT NULL,
      storage_key TEXT NOT NULL,
      storage_bucket TEXT,
      storage_region TEXT,
      -- Discriminates how the capture's bytes are laid out in storage:
      --   'monolithic' — legacy single gunzip-concat-regzip blob at storage_key
      --                  (O(n²) append; the record-on-error tier).
      --   'segmented'  — append-only per-segment S3 objects indexed by
      --                  rum_segments; storage_key is unused for byte reads.
      -- Legacy rows and every current storeReplay write are 'monolithic'. This
      -- column is the read-side discriminator; the append-only segment backend
      -- (server/replays/segment-store.ts) only writes rum_segments today and does
      -- NOT create a session_replays row. The 'segmented' value is stamped later,
      -- when the session-level metadata row is created + the playback API is
      -- wired to it (follow-up cards in this epic). Until then it exists so the
      -- monolithic read path stays explicit and the wiring is additive.
      storage_layout TEXT NOT NULL DEFAULT 'monolithic',
      support_ticket_id TEXT,
      card_id TEXT,
      -- Extended-retention flag (two-tier retention). When retained_until is a
      -- future SQLite-UTC instant the retention sweeper skips this row, keeping a
      -- flagged session past the default window (up to 15 months). retained_until
      -- is absolute because the 15-month clock starts when the flag is ENABLED
      -- (retention_flagged_at), not at capture. Both NULL = not flagged.
      -- See server/replays/replay-retention.ts + POST /api/replays/:id/retention.
      retained_until TEXT,
      retention_flagged_at TEXT,
      meta TEXT
    );
CREATE TABLE project_rum_clients (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_by TEXT,
      last_used_at TEXT,
      revoked_at TEXT
    );
CREATE TABLE replay_playlists (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      extended_retention INTEGER NOT NULL DEFAULT 0,
      retained_until TEXT,
      retention_flagged_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE replay_playlist_items (
      playlist_id TEXT NOT NULL,
      replay_id TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      added_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (playlist_id, replay_id),
      FOREIGN KEY (playlist_id) REFERENCES replay_playlists(id) ON DELETE CASCADE
    );
CREATE TABLE delegations (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      parent_message_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_name TEXT,
      task TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','done','error','cancelled')),
      output TEXT,
      error TEXT,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE handoffs (
      id TEXT PRIMARY KEY,
      from_session_id TEXT NOT NULL,
      to_session_id TEXT,
      from_agent_id TEXT NOT NULL,
      to_agent_id TEXT NOT NULL,
      project_id TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','failed')),
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      delivered_at TEXT,
      FOREIGN KEY (from_session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE skill_invocations (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      source TEXT,
      reason TEXT,
      status TEXT NOT NULL CHECK(status IN ('loaded','not-found','malformed')),
      injected_bytes INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE session_injected_lessons (
      session_id TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      lesson_id TEXT NOT NULL,
      skill_dir TEXT NOT NULL,
      is_flat INTEGER NOT NULL DEFAULT 0,
      injected_at TEXT NOT NULL,
      PRIMARY KEY (session_id, skill_id, lesson_id),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE lesson_credits (
      session_id TEXT NOT NULL,
      entry_kind TEXT NOT NULL CHECK(entry_kind IN ('lesson','memory')),
      scope TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK(verdict IN ('helpful','harmful')),
      run_id TEXT,
      credited_at TEXT NOT NULL,
      applied_at TEXT,
      PRIMARY KEY (session_id, entry_kind, scope, entry_id)
    );
CREATE TABLE background_tasks (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','done','error')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE message_queue (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      content TEXT NOT NULL,
      attachments TEXT,
      position INTEGER NOT NULL,
      -- 1 = system-internal turn (e.g. a Finalize fix dispatch) that must run
      -- when the session frees but must NOT render as a human-editable queued
      -- message. Drain still processes it; the client-facing queue hides it.
      internal INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), desktop_turn_source TEXT DEFAULT NULL, desktop_sent_from TEXT DEFAULT NULL, turn_kind TEXT DEFAULT NULL, sent_by_person INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE checkpoints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      message_id TEXT,
      uuid TEXT NOT NULL,
      turn_index INTEGER,
      label TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE device_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT NOT NULL UNIQUE,
      platform TEXT NOT NULL DEFAULT 'ios',
      user_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_used TEXT
    , enabled_events TEXT DEFAULT NULL, server_url TEXT DEFAULT NULL);
CREATE TABLE kanban_boards (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      -- Monotonic per-board counter backing each card's human-readable short id
      -- (e.g. "AH-123"). Only ever incremented — deleting a card never frees its
      -- number, so short ids stay stable and never collide after a delete.
      card_seq INTEGER NOT NULL DEFAULT 0,
      -- Persisted alphabetic prefix for human card ids (the "AH" in "AH-123").
      -- Frozen at board creation from the immutable project slug so that
      -- renaming a project never rewrites existing, already-shared card ids.
      card_prefix TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    , label_facets TEXT DEFAULT NULL, label_facets_dirty INTEGER NOT NULL DEFAULT 1);
CREATE TABLE kanban_columns (
      id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL,
      name TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      color TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), card_count INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (board_id) REFERENCES kanban_boards(id) ON DELETE CASCADE
    );
CREATE TABLE kanban_cards (
      id TEXT PRIMARY KEY,
      column_id TEXT NOT NULL,
      board_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high','urgent')),
      assignee TEXT,
      labels TEXT,
      session_id TEXT,
      github_issue_url TEXT,
      -- Durable source support ticket / customer report link. Reporter PII
      -- remains on support_tickets; cards carry only stable ids.
      support_ticket_id TEXT,
      customer_report_id TEXT,
      -- Capture provenance (spec CAPTURE-PROVENANCE): the shared source triple
      -- with user_todos so a card can be traced back to the Gmail message /
      -- Calendar event / todo it was captured from. NULL for cards created
      -- without a tracked origin. source_meta is a JSON deep-link blob.
      source_type TEXT CHECK(source_type IS NULL OR source_type IN ('manual','email','calendar','todo','log_issue','chat','hub_chat','finalize_review','deploy_health','signal','security_finding','outreach_check','billing_check','scheduled_check','payment_rate')),
      source_id TEXT,
      source_meta TEXT,
      -- 'auto' when the title was derived from the session name and may still
      -- be rewritten when the session or its PR gets a better title.
      title_source TEXT,
      created_by TEXT,
      -- Human-readable per-board sequence number (the "123" in "AH-123").
      -- Assigned by the kanban_card_assign_short_id trigger on insert; NULL only
      -- transiently before the trigger fires (and on pre-migration legacy rows
      -- until backfilled).
      short_id INTEGER,
      position INTEGER NOT NULL DEFAULT 0,
      -- Timestamp the card entered a Done column (NULL = not completed).
      -- Maintained by the kanban_cards_set_completed_at_* triggers (see
      -- stats-completion.ts) so day/week/month completion buckets are accurate
      -- regardless of which code path moved the card. Cleared on move-out.
      completed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')), epic_id TEXT, documented INTEGER NOT NULL DEFAULT 0, autonomous_iterations INTEGER NOT NULL DEFAULT 0, pr_url TEXT, review_status TEXT DEFAULT NULL CHECK(review_status IN ('awaiting_review','reviewing','approved','changes_requested',NULL)), dispatched_by_autonomous INTEGER NOT NULL DEFAULT 0, assign_model TEXT, assign_engine TEXT, triaged_at INTEGER DEFAULT NULL, triaged_by TEXT DEFAULT NULL, suggested_assignee TEXT DEFAULT NULL, pr_base_branch TEXT DEFAULT NULL, last_dispatched_review_id INTEGER DEFAULT NULL, last_dispatched_check_run_id INTEGER DEFAULT NULL, last_dispatched_review_comment_id INTEGER DEFAULT NULL, autofix_dispatch_count INTEGER NOT NULL DEFAULT 0, orphaned_at TEXT DEFAULT NULL, auto_merge INTEGER DEFAULT NULL, machine_wait TEXT DEFAULT NULL, machine_wait_kind TEXT DEFAULT NULL, machine_wait_user_id TEXT DEFAULT NULL, machine_wait_machine_id TEXT DEFAULT NULL, machine_wait_machine_name TEXT DEFAULT NULL, assigned_user_id TEXT DEFAULT NULL, phase_id TEXT DEFAULT NULL, card_kind TEXT NOT NULL DEFAULT 'task',
      FOREIGN KEY (column_id) REFERENCES kanban_columns(id) ON DELETE CASCADE,
      FOREIGN KEY (board_id) REFERENCES kanban_boards(id) ON DELETE CASCADE
    );
CREATE TABLE kanban_card_comments (
      id TEXT PRIMARY KEY,
      card_id TEXT NOT NULL,
      author TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (card_id) REFERENCES kanban_cards(id) ON DELETE CASCADE
    );
CREATE TABLE kanban_epics (
      id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      state TEXT DEFAULT NULL
        CHECK (state IS NULL OR state IN ('not_started', 'in_progress', 'done')),
      color TEXT NOT NULL DEFAULT '#6366F1',
      autonomous INTEGER NOT NULL DEFAULT 0,
      autonomous_interval INTEGER NOT NULL DEFAULT 5,
      autonomous_max_concurrent INTEGER NOT NULL DEFAULT 2,
      autonomous_model TEXT DEFAULT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      -- Timestamp the epic reached state='done' (NULL = not completed).
      -- Maintained by the kanban_epics_set_completed_at_* triggers
      -- (stats-completion.ts). Cleared if the epic leaves the done state.
      completed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')), orchestration_budgets_json TEXT DEFAULT NULL, pr_base_branch TEXT DEFAULT NULL, autonomous_enabled_by TEXT DEFAULT NULL, autonomous_send_it INTEGER NOT NULL DEFAULT 0, labels TEXT DEFAULT NULL, manager_session_id TEXT DEFAULT NULL, run_target_machine_id TEXT DEFAULT NULL, run_target_machine_name TEXT DEFAULT NULL, run_target_user_id TEXT DEFAULT NULL, run_target_wait TEXT DEFAULT NULL, scheduled_start_cron TEXT DEFAULT NULL, scheduled_start_timezone TEXT DEFAULT NULL, scheduled_start_enabled INTEGER NOT NULL DEFAULT 0, scheduled_start_enabled_by TEXT DEFAULT NULL, assigned_user_id TEXT DEFAULT NULL,
      FOREIGN KEY (board_id) REFERENCES kanban_boards(id) ON DELETE CASCADE
    );
CREATE TABLE kanban_card_blockers (
      id TEXT PRIMARY KEY,
      card_id TEXT NOT NULL,
      blocked_by_card_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(card_id, blocked_by_card_id),
      CHECK (card_id != blocked_by_card_id),
      FOREIGN KEY (card_id) REFERENCES kanban_cards(id) ON DELETE CASCADE,
      FOREIGN KEY (blocked_by_card_id) REFERENCES kanban_cards(id) ON DELETE CASCADE
    );
CREATE TABLE skill_registry (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'general',
      author TEXT,
      source_url TEXT,
      repo_url TEXT,
      version TEXT,
      install_count INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE agent_skill_overrides (
      agent_id TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (agent_id, skill_id)
    );
CREATE TABLE project_default_skills (
      project_id TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, skill_id)
    );
CREATE TABLE notes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    , owner_user_id TEXT, shared INTEGER NOT NULL DEFAULT 1);
CREATE TABLE support_tickets (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'other'
        CHECK(type IN ('bug','question','feature_request','incident','other')),
      severity TEXT NOT NULL DEFAULT 'medium'
        CHECK(severity IN ('critical','high','medium','low')),
      status TEXT NOT NULL DEFAULT 'new'
        CHECK(status IN ('new','investigating','converted','closed','duplicate','wont_do')),
      subject TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      reporter TEXT,
      reporter_email TEXT,
      ai_summary TEXT,
      ai_investigation TEXT,
      ai_investigated_at TEXT,
      -- What the investigation judged the ticket to be, on its own merits
      -- (SUPPORT_TICKET_VERDICTS), and the earlier ticket it repeats. NULL when
      -- it did not say, or said something else.
      ai_verdict TEXT,
      ai_duplicate_of TEXT,
      replay_ref TEXT,
      -- Operator-supplied reason a ticket was marked 'wont_do' (NULL otherwise).
      -- See migration block below for existing installs.
      wont_do_reason TEXT,
      -- Optional server-relative ref to a screenshot the reporter attached
      -- (/uploads/support-screenshot-<id>.<ext>). See migration block below for
      -- existing installs.
      screenshot_ref TEXT,
      converted_card_id TEXT,
      -- Timestamp a human first viewed the ticket (NULL = unread). Drives the
      -- per-project unread counter on the Support sidebar item. Global per
      -- project, not per-user (matches escalations.acknowledged). See migration
      -- block below for existing installs.
      read_at TEXT,
      -- Release-facing lifecycle. release_state is derived in route
      -- serialization from these timestamps so support-ticket status remains
      -- independent from card/deploy/customer notification state.
      fixed_at TEXT,
      released_to_prod_at TEXT,
      release_deployment_id TEXT,
      customer_notified_at TEXT,
      -- Timestamp the ticket reached a terminal status (converted/closed/
      -- duplicate/wont_do); NULL while still open. Maintained by the
      -- support_tickets_set_resolved_at_* triggers (stats-completion.ts) so the
      -- Stats page can bucket "tickets resolved" by day/week/month. Cleared if
      -- the ticket is reopened to new/investigating.
      resolved_at TEXT,
      -- Approval workflow for feature_request tickets (Project.voting.enabled).
      -- NULL for non-feature tickets and legacy feature requests (treated as
      -- 'pending' when the owning project has the system on). See migration
      -- block below for existing installs.
      approval_status TEXT
        CHECK(approval_status IS NULL OR approval_status IN ('pending','approved','denied')),
      approved_at TEXT,
      approved_by TEXT,
      -- Per-item voting pause (0/1). When 1 the feature request stays on the
      -- voting feed but is not votable (the vote endpoint 409s) and the API
      -- response carries voting_paused:true. See migration block below for
      -- existing installs.
      voting_paused INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE support_ticket_votes (
      id TEXT PRIMARY KEY,
      support_ticket_id TEXT NOT NULL,
      voter_key TEXT NOT NULL,
      value INTEGER NOT NULL CHECK(value IN (-1, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(support_ticket_id, voter_key),
      FOREIGN KEY (support_ticket_id) REFERENCES support_tickets(id) ON DELETE CASCADE
    );
CREATE TABLE support_ticket_comments (
      id TEXT PRIMARY KEY,
      support_ticket_id TEXT NOT NULL,
      body TEXT NOT NULL,
      display_name TEXT,
      source TEXT NOT NULL CHECK(source IN ('hub', 'external')),
      hidden_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (support_ticket_id) REFERENCES support_tickets(id) ON DELETE CASCADE
    );
CREATE TABLE support_ticket_attachments (
      id TEXT PRIMARY KEY,
      support_ticket_id TEXT NOT NULL,
      ref TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (support_ticket_id) REFERENCES support_tickets(id) ON DELETE CASCADE
    );
CREATE TABLE support_ticket_card_links (
      support_ticket_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      linked_at TEXT,
      unlinked_at TEXT,
      PRIMARY KEY (support_ticket_id, card_id),
      FOREIGN KEY (support_ticket_id) REFERENCES support_tickets(id) ON DELETE CASCADE
    );
CREATE TABLE wiki_pages (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      slug TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'general',
      updated_by TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      version INTEGER NOT NULL DEFAULT 1,
      UNIQUE(project_id, slug)
    );
CREATE TABLE wiki_files (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      folder TEXT NOT NULL DEFAULT '',
      filename TEXT NOT NULL,
      content_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      storage_key TEXT NOT NULL,
      page_id TEXT,
      extracted_chars INTEGER NOT NULL DEFAULT 0,
      extracted_text TEXT NOT NULL DEFAULT '',
      truncated INTEGER NOT NULL DEFAULT 0,
      uploaded_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(project_id, folder, filename)
    );
CREATE TABLE note_processings (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      note_date TEXT NOT NULL,
      note_excerpt TEXT NOT NULL DEFAULT '',
      target TEXT NOT NULL DEFAULT 'auto' CHECK(target IN ('auto', 'wiki', 'memory', 'plan')),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'success', 'error')),
      result TEXT,
      session_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT
    );
CREATE TABLE escalations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('merge_conflict','ci_failure','review_needed','blocker')),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      pr_number INTEGER,
      pr_url TEXT,
      card_id TEXT,
      source TEXT,
      acknowledged INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE ios_builds (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      pr_url TEXT,
      branch TEXT NOT NULL,
      commit_sha TEXT,
      repo_url TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','provisioning','building','archiving','uploading','ready','error','cancelled')),
      error_message TEXT,
      build_log TEXT,
      vm_instance_id TEXT,
      ipa_url TEXT,
      install_url TEXT,
      simulator_recording_url TEXT,
      qr_code_url TEXT,
      duration_seconds INTEGER,
      xcode_version TEXT,
      ios_sdk_version TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE ios_build_artifacts (
      id TEXT PRIMARY KEY,
      build_id TEXT NOT NULL REFERENCES ios_builds(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK(type IN ('ipa', 'simulator_recording', 'screenshot', 'log')),
      name TEXT NOT NULL,
      label TEXT NOT NULL,
      filename TEXT NOT NULL,
      file_path TEXT NOT NULL,
      file_size INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE finalize_runs (
      id TEXT PRIMARY KEY,
      card_id TEXT NOT NULL,
      session_id TEXT,
      project_id TEXT NOT NULL,
      branch TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      phase TEXT,
      trigger_source TEXT NOT NULL,
      worktree_path TEXT,
      triggered_by_user_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      author_email TEXT NOT NULL,
      reviewer_verdict TEXT,
      failure_reason TEXT,
      failed_step_index INTEGER,
      failed_step_name TEXT,
      failed_step_exit_code INTEGER,
      retry_of_run_id TEXT,
      active_seconds_consumed INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      pr_url TEXT,
      validated_head_sha TEXT,
      validated_base_sha TEXT,
      clean_merge_rounds INTEGER,
      mode TEXT NOT NULL DEFAULT 'full'
    , loop_round INTEGER NOT NULL DEFAULT 0, flake_recovered_jobs TEXT, qa_outcome TEXT, phase_changed_at INTEGER, inherited_failures TEXT, test_selection TEXT, pushed_automation_level TEXT, pushed_by_automation INTEGER, pushed_seq INTEGER, pushed_head_sha TEXT, runner_machine_id TEXT, runner_machine_name TEXT, phase_detail TEXT, local_approval_run_id TEXT, reviewer_diff_only TEXT);
CREATE TABLE finalize_push_locks (
      project_id TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      holder_run_id TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, base_branch)
    );
CREATE TABLE finalize_kickoff_claims (
      claim_key TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      branch TEXT NOT NULL,
      mode TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
CREATE TABLE reviewer_threads (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES finalize_runs(id),
      file_path TEXT NOT NULL,
      line_start INTEGER,
      line_end INTEGER,
      body TEXT NOT NULL,
      author TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
CREATE TABLE finalize_review_rounds (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      card_id TEXT,
      session_id TEXT,
      round INTEGER NOT NULL,
      verdict TEXT NOT NULL,
      finding_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, head_sha TEXT, diff_only TEXT, sweep_files TEXT, stuck_files TEXT, person_choice TEXT, person_choice_by TEXT, person_choice_at INTEGER, person_choice_done_at INTEGER,
      UNIQUE(run_id, round)
    );
CREATE TABLE finalize_review_findings (
      id TEXT PRIMARY KEY,
      round_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      line_start INTEGER,
      line_end INTEGER,
      category TEXT NOT NULL,
      severity INTEGER,
      cluster_key TEXT,
      fingerprint TEXT NOT NULL,
      body TEXT NOT NULL,
      still_raised INTEGER,
      created_at INTEGER NOT NULL,
      thread_id TEXT,
      deferred_card_id TEXT
    );
CREATE TABLE finalize_finding_replies (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      finding_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('reply', 'dispute')),
      body TEXT NOT NULL,
      author_user_id TEXT,
      author_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      consumed_run_id TEXT,
      consumed_round INTEGER,
      consumed_at INTEGER,
      outcome TEXT,
      carried_finding_id TEXT
    );
CREATE TABLE finalize_run_steps (
      run_id TEXT NOT NULL REFERENCES finalize_runs(id),
      step_index INTEGER NOT NULL,
      name TEXT NOT NULL,
      state TEXT NOT NULL,
      exit_code INTEGER,
      started_at INTEGER,
      ended_at INTEGER,
      job_id TEXT,
      matrix_key TEXT,
      log_storage_kind TEXT,
      log_storage_bucket TEXT,
      log_storage_region TEXT,
      log_key TEXT,
      log_lines INTEGER,
      log_truncated INTEGER,
      log_attempt TEXT,
      PRIMARY KEY (run_id, step_index)
    );
CREATE TABLE tool_errors (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    observed_at INTEGER NOT NULL,
    tool TEXT NOT NULL,
    action TEXT NOT NULL,
    exit TEXT NOT NULL,
    summary TEXT NOT NULL,
    severity TEXT NOT NULL,
    resolution TEXT NOT NULL,
    session_id TEXT,
    agent_id TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    metadata TEXT NOT NULL DEFAULT '{}',
    raw_line TEXT NOT NULL,
    reported_by TEXT NOT NULL DEFAULT 'hub'
  );
CREATE TABLE finalize_metrics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    metric_name TEXT NOT NULL,
    labels TEXT NOT NULL DEFAULT '{}',
    value REAL NOT NULL DEFAULT 1,
    run_id TEXT,
    observed_at INTEGER NOT NULL
  , agent_id TEXT, engine TEXT, model TEXT, session_id TEXT, card_labels TEXT, final_status TEXT, fix_round_count INTEGER, reviewer_verdict TEXT, failure_reason TEXT);
CREATE TABLE model_spend_turns (
    turn_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    epic_id TEXT,
    session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    engine TEXT NOT NULL,
    model TEXT,
    -- What the engine reported. NULL: it reported none.
    cost_usd REAL,
    -- Tokens times list price, only when cost_usd is NULL.
    estimated_usd REAL,
    -- Excludes cached input when cached_input_tokens is known, else includes it.
    input_tokens INTEGER,
    cached_input_tokens INTEGER,
    cache_write_tokens INTEGER,
    output_tokens INTEGER,
    -- Codex reports a thread's running totals; the next run subtracts these.
    thread_id TEXT,
    thread_totals TEXT,
    recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE TABLE model_spend_backfill (done_at TEXT NOT NULL);
CREATE TABLE reflector_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  trigger_ref TEXT,
  status TEXT NOT NULL,
  model_ran INTEGER NOT NULL DEFAULT 0,
  improvement_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (session_id, trigger_kind)
);
CREATE TABLE skill_eval_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'run',
  candidate_for TEXT,
  skill_hash TEXT NOT NULL,
  evals_hash TEXT NOT NULL,
  triggered_by TEXT,
  engine TEXT,
  model TEXT,
  total INTEGER NOT NULL,
  graded INTEGER NOT NULL,
  with_skill_passed INTEGER NOT NULL,
  baseline_passed INTEGER NOT NULL,
  results_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE lesson_eval_requests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  improvement_id TEXT NOT NULL,
  status TEXT NOT NULL,
  counted INTEGER NOT NULL DEFAULT 1,
  detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE finalize_test_inventory (
    project_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    matrix_key TEXT NOT NULL DEFAULT '',
    test_file TEXT NOT NULL,
    sha TEXT NOT NULL,
    PRIMARY KEY (project_id, job_id, matrix_key, test_file)
  );
CREATE TABLE finalize_test_inventory_state (
    project_id TEXT PRIMARY KEY,
    branch TEXT NOT NULL,
    sha TEXT NOT NULL,
    run_id TEXT,
    recorded_at INTEGER NOT NULL
  );
CREATE TABLE finalize_run_failed_tests (
    run_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    matrix_key TEXT NOT NULL DEFAULT '',
    seq INTEGER NOT NULL,
    name TEXT NOT NULL,
    file TEXT,
    line INTEGER,
    col INTEGER,
    message TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, job_id, matrix_key, seq)
  );
CREATE TABLE on_demand_reviews (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    status TEXT NOT NULL,
    verdict TEXT,
    started_by TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    base_branch TEXT,
    base_sha TEXT,
    head_sha TEXT,
    message TEXT,
    base_note TEXT,
    ran_on TEXT,
    changed_file_count INTEGER,
    partial INTEGER NOT NULL DEFAULT 0,
    changes_in_progress INTEGER NOT NULL DEFAULT 0
  , engine TEXT, engine_choices TEXT, base_source TEXT, base_chosen INTEGER NOT NULL DEFAULT 0, base_remote TEXT, diff_only TEXT);
CREATE TABLE on_demand_review_findings (
    id TEXT PRIMARY KEY,
    review_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    file_path TEXT NOT NULL,
    line_start INTEGER,
    line_end INTEGER,
    severity INTEGER,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
CREATE TABLE on_demand_review_base_choice (
    session_id TEXT PRIMARY KEY,
    base_branch TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
CREATE TABLE finalize_run_log_failures (
    run_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    matrix_key TEXT NOT NULL DEFAULT '',
    seq INTEGER NOT NULL,
    step_index INTEGER NOT NULL,
    kind TEXT NOT NULL,
    file TEXT,
    line INTEGER,
    col INTEGER,
    message TEXT NOT NULL,
    omitted INTEGER NOT NULL DEFAULT 0,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, job_id, matrix_key, seq)
  );
CREATE TABLE finalize_github_parity (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    pr_number INTEGER,
    commit_sha TEXT NOT NULL,
    run_id TEXT,
    finalize_verdict TEXT NOT NULL,
    finalize_jobs TEXT NOT NULL DEFAULT '[]',
    github_verdict TEXT NOT NULL,
    github_jobs TEXT NOT NULL DEFAULT '[]',
    divergence_class TEXT NOT NULL,
    note TEXT,
    observed_at INTEGER NOT NULL
  );
CREATE TABLE finalize_server_ci (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    owner_user_id TEXT,
    yaml_text TEXT NOT NULL,
    updated_by TEXT,
    updated_at INTEGER NOT NULL
  );
CREATE TABLE security_findings (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    ecosystem TEXT NOT NULL,
    package_name TEXT NOT NULL,
    package_version TEXT NOT NULL,
    advisory_id TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'unknown',
    summary TEXT NOT NULL DEFAULT '',
    fixed_version TEXT,
    advisory_url TEXT NOT NULL DEFAULT '',
    manifest_path TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open',
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    scan_ref TEXT,
    -- Unique id of the scan run that last SAW this finding present. The "fixed"
    -- sweep marks open findings whose last_scan_id != the current run, which is
    -- exact regardless of clock resolution (two scans in the same millisecond
    -- would tie on last_seen_at, but never on this marker).
    last_scan_id TEXT
  );
CREATE TABLE security_suppressions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    advisory_id TEXT NOT NULL,
    package_name TEXT NOT NULL DEFAULT '',
    reason TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL
  );
CREATE TABLE security_scan_findings (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    category TEXT NOT NULL,
    scanner TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'unknown',
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    file_path TEXT,
    line INTEGER,
    resource TEXT,
    fingerprint TEXT NOT NULL,
    controls TEXT NOT NULL DEFAULT '[]',
    snippet TEXT,
    scope TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    dismiss_reason TEXT,
    dismissed_by TEXT,
    dismissed_at INTEGER,
    triage TEXT,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    last_scan_id TEXT
  );
CREATE TABLE security_scan_runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    category TEXT NOT NULL,
    scanner TEXT NOT NULL,
    status TEXT NOT NULL,
    ref TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL,
    finding_count INTEGER NOT NULL DEFAULT 0,
    new_count INTEGER NOT NULL DEFAULT 0,
    reopened_count INTEGER NOT NULL DEFAULT 0,
    fixed_count INTEGER NOT NULL DEFAULT 0,
    tool_version TEXT,
    error TEXT,
    not_evaluated TEXT
  );
CREATE TABLE security_scan_card_pending (
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    finding_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, kind, finding_id)
  );
CREATE TABLE security_scan_autofix_handed (
    project_id TEXT NOT NULL,
    finding_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    handed_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, finding_id)
  );
CREATE TABLE release_notification_settings (
    project_id TEXT PRIMARY KEY,
    release_digest_prompt TEXT NOT NULL,
    updated_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE TABLE release_digest_recipients (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    email TEXT NOT NULL,
    email_normalized TEXT NOT NULL,
    display_label TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT,
    updated_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(project_id, email_normalized)
  );
CREATE TABLE hub_chat_channels (
    id                 TEXT PRIMARY KEY,
    org_id             TEXT NOT NULL,
    kind               TEXT NOT NULL
                         CHECK(kind IN ('dm','group','channel','trigger','agent','summary')),
    name               TEXT NOT NULL DEFAULT '',
    topic              TEXT,
    -- Private channels, groups and DMs are member-only; public channels are
    -- joinable by any org member.
    is_private         INTEGER NOT NULL DEFAULT 0,
    project_id         TEXT,
    agent_id           TEXT,
    -- kind='agent': the chat session posts dispatch into or continue.
    session_id         TEXT,
    -- Sorted "userA:userB" for kind='dm', so the same pair always resolves to
    -- one channel. NULL for every other kind.
    dm_key             TEXT,
    created_by_user_id TEXT,
    archived_at        TEXT,
    created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
CREATE TABLE hub_chat_members (
    channel_id     TEXT NOT NULL REFERENCES hub_chat_channels(id) ON DELETE CASCADE,
    user_id        TEXT NOT NULL,
    role           TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','member')),
    last_read_seq  INTEGER NOT NULL DEFAULT 0,
    notify_level   TEXT NOT NULL DEFAULT 'mentions'
                     CHECK(notify_level IN ('all','mentions','none')),
    muted_until    TEXT,
    joined_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (channel_id, user_id)
  );
CREATE TABLE hub_chat_messages (
    id               TEXT PRIMARY KEY,
    channel_id       TEXT NOT NULL REFERENCES hub_chat_channels(id) ON DELETE CASCADE,
    seq              INTEGER NOT NULL,
    author_kind      TEXT NOT NULL CHECK(author_kind IN ('user','agent','system','trigger')),
    author_user_id   TEXT,
    author_agent_id  TEXT,
    body             TEXT NOT NULL DEFAULT '',
    refs_json        TEXT,
    payload_json     TEXT,
    edited_at        TEXT,
    deleted_at       TEXT,
    created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    -- Bumped on every reaction or pin change (see HUB_CHAT_COLUMN_MIGRATIONS).
    meta_rev         INTEGER NOT NULL DEFAULT 0
  );
CREATE TABLE hub_chat_refs (
    message_id  TEXT NOT NULL REFERENCES hub_chat_messages(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK(kind IN ('user','agent','session','card','ticket','pr')),
    target_id   TEXT NOT NULL,
    project_id  TEXT
  );
CREATE TABLE hub_chat_agent_turns (
    turn_id           TEXT PRIMARY KEY,
    channel_id        TEXT NOT NULL REFERENCES hub_chat_channels(id) ON DELETE CASCADE,
    session_id        TEXT,
    started           INTEGER NOT NULL DEFAULT 0,
    -- The turn's latest assistant message, posted once the turn is over.
    reply_message_id  TEXT,
    reply_content     TEXT,
    created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  , agent_id TEXT, project_id TEXT);
CREATE TABLE project_chat_triggers (
    id                 TEXT PRIMARY KEY,
    project_id         TEXT NOT NULL,
    event              TEXT NOT NULL,
    filter_json        TEXT,
    channel_id         TEXT NOT NULL REFERENCES hub_chat_channels(id) ON DELETE CASCADE,
    enabled            INTEGER NOT NULL DEFAULT 1,
    created_by         TEXT,
    created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  , google_chat_space_id TEXT);
CREATE TABLE project_chat_trigger_posts (
    trigger_id      TEXT NOT NULL REFERENCES project_chat_triggers(id) ON DELETE CASCADE,
    occurrence_key  TEXT NOT NULL,
    message_id      TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (trigger_id, occurrence_key)
  );
CREATE TABLE hub_chat_digests (
    id              TEXT PRIMARY KEY,
    channel_id      TEXT NOT NULL REFERENCES hub_chat_channels(id) ON DELETE CASCADE,
    name            TEXT NOT NULL DEFAULT '',
    enabled         INTEGER NOT NULL DEFAULT 1,
    cron            TEXT NOT NULL,
    time_zone       TEXT NOT NULL DEFAULT 'UTC',
    scope           TEXT NOT NULL CHECK(scope IN ('channel','project','my_work','agent')),
    project_ids     TEXT NOT NULL DEFAULT '[]',
    prompt          TEXT,
    -- agent scope: the project agent that runs the prompt, and the skills
    -- (JSON array of ids) preloaded into its session.
    agent_id        TEXT,
    skills          TEXT NOT NULL DEFAULT '[]',
    owner_user_id   TEXT NOT NULL,
    window_start    TEXT NOT NULL,
    last_run_at     TEXT,
    last_status     TEXT CHECK(last_status IS NULL OR last_status IN ('posted','skipped','started','error')),
    last_error      TEXT,
    last_message_id TEXT,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
CREATE TABLE hub_chat_daily_summary_migrations (
    user_id      TEXT PRIMARY KEY,
    migrated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
CREATE TABLE hub_chat_reactions (
    message_id  TEXT NOT NULL REFERENCES hub_chat_messages(id) ON DELETE CASCADE,
    user_id     TEXT NOT NULL,
    emoji       TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (message_id, user_id, emoji)
  );
CREATE TABLE hub_chat_pins (
    message_id         TEXT PRIMARY KEY REFERENCES hub_chat_messages(id) ON DELETE CASCADE,
    channel_id         TEXT NOT NULL REFERENCES hub_chat_channels(id) ON DELETE CASCADE,
    pinned_by_user_id  TEXT,
    pinned_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
CREATE TABLE hub_chat_agent_session_turns (
    session_id  TEXT PRIMARY KEY,
    turn_id     TEXT NOT NULL
  );
CREATE TABLE hub_chat_mention_sessions (
    channel_id  TEXT NOT NULL REFERENCES hub_chat_channels(id) ON DELETE CASCADE,
    agent_id    TEXT NOT NULL,
    user_id     TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (channel_id, agent_id, user_id)
  );
CREATE VIRTUAL TABLE hub_chat_messages_fts USING fts5(
    body,
    content='hub_chat_messages',
    content_rowid='rowid',
    tokenize='unicode61 remove_diacritics 2'
  );
CREATE TABLE pull_requests (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      number INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      head_branch TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      author TEXT NOT NULL,
      merged_sha TEXT,
      merged_by TEXT,
      merge_method TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      merged_at INTEGER,
      closed_at INTEGER,
      review_requested_at INTEGER,
      review_requested_by TEXT,
      agent_review_requested_at INTEGER,
      agent_review_session_id TEXT,
      revert_sha TEXT,
      reverted_at INTEGER,
      reverted_by TEXT, auto_merge INTEGER NOT NULL DEFAULT 0, auto_merge_at INTEGER, auto_merge_attempted_at INTEGER, merged_head_sha TEXT,
      UNIQUE(project_id, number)
    );
CREATE TABLE pull_request_reviews (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      reviewer TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('approved', 'changes_requested', 'commented')),
      body TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    , dismissed_at INTEGER, dismissed_by TEXT, dismissal_reason TEXT);
CREATE TABLE pull_request_comments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      author TEXT NOT NULL,
      file_path TEXT NOT NULL,
      line INTEGER NOT NULL,
      side TEXT NOT NULL DEFAULT 'new' CHECK(side IN ('old', 'new')),
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
CREATE TABLE pull_request_comment_threads (
      project_id TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      line INTEGER NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('old', 'new')),
      resolved_by TEXT NOT NULL,
      resolved_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, pr_number, file_path, line, side)
    );
CREATE TABLE pr_auto_merge_intents (
      project_id TEXT NOT NULL,
      branch TEXT NOT NULL,
      requested_by TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, branch)
    );
CREATE TABLE native_pr_merge_intents (
      pr_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      base_branch TEXT NOT NULL,
      head_branch TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      base_sha_before TEXT NOT NULL,
      merged_sha TEXT NOT NULL,
      merge_method TEXT NOT NULL,
      actor TEXT NOT NULL,
      delete_head_branch INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
CREATE TABLE finalize_run_jobs (
      run_id TEXT NOT NULL REFERENCES finalize_runs(id),
      job_id TEXT NOT NULL,
      matrix_key TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL,
      exit_code INTEGER,
      started_at INTEGER,
      ended_at INTEGER,
      attempt TEXT,
      PRIMARY KEY (run_id, job_id, matrix_key)
    );
CREATE TABLE finalize_run_job_attempts (
      run_id TEXT NOT NULL REFERENCES finalize_runs(id),
      job_id TEXT NOT NULL,
      matrix_key TEXT NOT NULL DEFAULT '',
      round INTEGER NOT NULL,
      state TEXT NOT NULL,
      exit_code INTEGER,
      head_sha TEXT,
      recorded_at INTEGER,
      PRIMARY KEY (run_id, job_id, matrix_key, round)
    );
CREATE TABLE finalize_test_history (
      run_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      matrix_key TEXT NOT NULL DEFAULT '',
      branch TEXT,
      head_sha TEXT,
      final_state TEXT NOT NULL,
      flaked INTEGER NOT NULL DEFAULT 0,
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY (run_id, job_id, matrix_key)
    );
CREATE TABLE finalize_quarantine (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      matrix_key TEXT NOT NULL DEFAULT '',
      owner TEXT NOT NULL,
      reason TEXT,
      quarantined_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_by TEXT,
      UNIQUE (project_id, job_id, matrix_key)
    );
CREATE TABLE default_branch_ci_state (
      project_id TEXT PRIMARY KEY,
      branch TEXT NOT NULL,
      last_sha TEXT NOT NULL,
      range_from_sha TEXT,
      last_status TEXT NOT NULL,
      last_run_id TEXT,
      updated_at INTEGER NOT NULL
    );
CREATE TABLE default_branch_breakages (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      branch TEXT NOT NULL,
      first_failing_sha TEXT NOT NULL,
      last_failing_sha TEXT NOT NULL,
      range_from_sha TEXT,
      status TEXT NOT NULL,
      card_id TEXT,
      opened_run_id TEXT,
      last_run_id TEXT,
      fixed_sha TEXT,
      fixed_run_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (project_id, first_failing_sha)
    );
CREATE TABLE default_branch_failures (
      project_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      matrix_key TEXT NOT NULL DEFAULT '',
      branch TEXT NOT NULL,
      first_failing_sha TEXT NOT NULL,
      last_failing_sha TEXT NOT NULL,
      last_run_id TEXT,
      breakage_id TEXT,
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, job_id, matrix_key)
    );
CREATE TABLE routine_runs (
      session_id TEXT PRIMARY KEY,
      cron_id INTEGER NOT NULL,
      cron_name TEXT NOT NULL,
      log_id INTEGER NOT NULL,
      skill TEXT NOT NULL,
      project_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      owner_user_id TEXT,
      cron_shared INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL
    );
CREATE TABLE stats_completion_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE epic_manager_offers (
      card_id TEXT PRIMARY KEY,
      epic_id TEXT NOT NULL,
      agent_id TEXT,
      offered_at INTEGER,
      offer_count INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      stalled_at INTEGER
    , delivered_at INTEGER, offer_generation INTEGER NOT NULL DEFAULT 0);
CREATE TABLE epic_worker_briefs (
      card_id TEXT PRIMARY KEY REFERENCES kanban_cards(id) ON DELETE CASCADE,
      brief TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
CREATE TABLE epic_plan_approvals (
      epic_id TEXT PRIMARY KEY REFERENCES kanban_epics(id) ON DELETE CASCADE,
      approved_by TEXT,
      approved_at TEXT,
      agent_started INTEGER NOT NULL DEFAULT 0,
      agent_id TEXT,
      agent_session_id TEXT
    );
CREATE TABLE spend_limit_notices (
      project_id TEXT NOT NULL,
      limit_name TEXT NOT NULL,
      window TEXT NOT NULL,
      window_start TEXT NOT NULL,
      percent INTEGER NOT NULL,
      source_key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      settled_users TEXT NOT NULL DEFAULT '[]',
      told_at TEXT,
      PRIMARY KEY (project_id, limit_name, window, window_start, percent)
    );
CREATE TABLE spend_limit_checks (
      project_id TEXT NOT NULL,
      limit_name TEXT NOT NULL,
      window TEXT NOT NULL,
      window_start TEXT NOT NULL,
      cap_usd REAL,
      PRIMARY KEY (project_id, limit_name, window)
    );
CREATE TABLE project_cost_resets (
      project_id TEXT PRIMARY KEY,
      at INTEGER NOT NULL
    );
CREATE TABLE total_cap_stops (
      project_id TEXT NOT NULL,
      month_start TEXT NOT NULL,
      cap_usd REAL NOT NULL,
      held_costs TEXT,
      holds INTEGER NOT NULL DEFAULT 1,
      cleared_at INTEGER,
      PRIMARY KEY (project_id, month_start)
    );
CREATE TABLE goal_measure_values (
      project_id TEXT NOT NULL,
      measure_key TEXT NOT NULL,
      day TEXT NOT NULL,
      value REAL NOT NULL,
      read_at TEXT NOT NULL,
      entered_by TEXT,
      basis TEXT,
      PRIMARY KEY (project_id, measure_key, day)
    ) WITHOUT ROWID;
CREATE TABLE goal_measure_gaps (
      project_id TEXT NOT NULL,
      measure_key TEXT NOT NULL,
      day TEXT NOT NULL,
      reason TEXT NOT NULL,
      read_at TEXT NOT NULL,
      basis TEXT,
      PRIMARY KEY (project_id, measure_key, day)
    ) WITHOUT ROWID;
CREATE TABLE project_goal_edits (
      project_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      user_id TEXT,
      blob TEXT NOT NULL,
      saved_at TEXT NOT NULL
    );
CREATE TABLE epic_manager_wake_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      epic_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      card_id TEXT,
      session_id TEXT,
      agent_id TEXT,
      phase_id TEXT,
      detail TEXT,
      created_at INTEGER NOT NULL
    );
CREATE TABLE finalize_dispute_rulings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      run_id TEXT NOT NULL UNIQUE,
      ruling TEXT NOT NULL,
      note TEXT,
      disputes TEXT NOT NULL,
      ruled_by_session_id TEXT,
      created_at INTEGER NOT NULL,
      completed_at INTEGER
    );
CREATE TABLE epic_manager_holds (
      id TEXT PRIMARY KEY,
      epic_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      card_id TEXT,
      phase_id TEXT,
      question TEXT,
      created_at INTEGER NOT NULL,
      answered_at INTEGER
    );
CREATE TABLE epic_manager_card_columns (
      card_id TEXT PRIMARY KEY,
      epic_id TEXT NOT NULL,
      column_name TEXT NOT NULL
    );
CREATE TABLE kanban_card_templates (
        id TEXT PRIMARY KEY,
        board_id TEXT NOT NULL,
        name TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        description TEXT,
        priority TEXT NOT NULL DEFAULT 'medium',
        labels TEXT,
        epic_id TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (board_id) REFERENCES kanban_boards(id) ON DELETE CASCADE
      );
CREATE TABLE kanban_phases (
        id TEXT PRIMARY KEY,
        epic_id TEXT NOT NULL,
        board_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        -- Phases default to armed for auto-dispatch (1) and Auto Merge (1) so a
        -- multi-phase run flows on its own: each phase dispatches, its tickets
        -- auto-merge (cards reach Done), the phase "completes", and
        -- maybeAdvanceToNextPhase starts the next phase. Without auto-merge on,
        -- PRs stack/conflict, cards never reach Done, and the sequential chain
        -- stalls. The per-phase toggle is now an opt-out ("pause this phase").
        autonomous INTEGER NOT NULL DEFAULT 1,
        autonomous_interval INTEGER NOT NULL DEFAULT 5,
        autonomous_max_concurrent INTEGER NOT NULL DEFAULT 2,
        autonomous_model TEXT DEFAULT NULL,
        autonomous_enabled_by TEXT DEFAULT NULL,
        autonomous_send_it INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')), autonomous_running INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (epic_id) REFERENCES kanban_epics(id) ON DELETE CASCADE,
        FOREIGN KEY (board_id) REFERENCES kanban_boards(id) ON DELETE CASCADE
      );
CREATE TABLE session_dispatch_keys (
      owner_user_id TEXT NOT NULL,
      idem_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      session_id TEXT,
      agent_id TEXT,
      project_id TEXT,
      name TEXT,
      skipped_skills TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), mode TEXT,
      PRIMARY KEY (owner_user_id, idem_key)
    );
CREATE TABLE machine_mentions (
        scope_kind TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        machine_id TEXT NOT NULL DEFAULT '',
        machine_name TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (scope_kind, scope_id, user_id, machine_id, machine_name)
      );
CREATE TABLE session_epic_links (
        session_id TEXT NOT NULL,
        epic_id TEXT NOT NULL,
        PRIMARY KEY (session_id, epic_id)
      );
CREATE TABLE machine_privacy_version (v INTEGER NOT NULL);
CREATE TABLE desktop_runner_cleanups (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      machine_id TEXT NOT NULL,
      machine_name TEXT,
      session_id TEXT NOT NULL UNIQUE,
      remote_project_id TEXT NOT NULL,
      worktree_name TEXT NOT NULL,
      reason TEXT NOT NULL,
      pushed_sha TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    , confirmed_at INTEGER DEFAULT NULL, next_attempt_at INTEGER DEFAULT NULL);
CREATE TABLE kanban_epic_spec_items (
        id TEXT PRIMARY KEY,
        epic_id TEXT NOT NULL,
        board_id TEXT NOT NULL,
        phase_id TEXT DEFAULT NULL,
        tag TEXT NOT NULL,
        title TEXT NOT NULL,
        decision TEXT DEFAULT NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'chosen', 'deferred')),
        position INTEGER NOT NULL DEFAULT 0,
        spike_card_id TEXT DEFAULT NULL,
        resolved_session_id TEXT DEFAULT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (epic_id) REFERENCES kanban_epics(id) ON DELETE CASCADE,
        FOREIGN KEY (board_id) REFERENCES kanban_boards(id) ON DELETE CASCADE
      );
CREATE TABLE project_transfer_imports (
      project_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      source_project_id TEXT,
      format_version INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('receiving', 'applying', 'completed')),
      -- The export run being staged or applied (hash of its header), and when
      -- that run was exported; only this run's rows count.
      export_run TEXT NOT NULL,
      exported_at TEXT NOT NULL,
      imported_by TEXT,
      state_json TEXT NOT NULL DEFAULT '{}',
      counts_json TEXT NOT NULL DEFAULT '{}',
      -- Row count from the bundle's end line, once it has arrived.
      expected_rows INTEGER,
      -- Highest staged position applied so far.
      applied_through INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      PRIMARY KEY (project_id, bundle_id)
    );
CREATE TABLE project_transfer_import_lines (
      project_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      export_run TEXT NOT NULL,
      n INTEGER NOT NULL,
      line TEXT NOT NULL,
      PRIMARY KEY (project_id, bundle_id, export_run, n)
    ) WITHOUT ROWID;
CREATE TABLE user_notification_prefs (
    user_id TEXT NOT NULL,
    category TEXT NOT NULL,
    in_app INTEGER NOT NULL,
    desktop INTEGER NOT NULL,
    push INTEGER NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, category)
  );
CREATE TABLE session_folders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    name TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE TABLE session_folder_assignments (
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL REFERENCES session_folders(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, session_id)
  );
CREATE TABLE project_group_labels (
    user_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    label TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, project_id)
  );
CREATE TABLE project_group_label_order (
    user_id TEXT NOT NULL,
    label TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (user_id, label)
  );
CREATE TABLE review_logs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      card_id TEXT,
      pr_url TEXT NOT NULL,
      reviewer_agent TEXT NOT NULL,
      author_agent TEXT,
      session_id TEXT,
      outcome TEXT NOT NULL CHECK(outcome IN ('approved','changes_requested','merge_conflict','ambiguous','timeout')),
      review_body TEXT,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE pr_creation_logs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      card_id TEXT,
      session_id TEXT,
      pr_url TEXT NOT NULL,
      pr_number INTEGER,
      pr_title TEXT NOT NULL,
      author_agent TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE github_pr_merges (
    project_id TEXT NOT NULL,
    pr_url     TEXT NOT NULL,
    pr_number  INTEGER,
    head_ref   TEXT,
    merged_at  INTEGER NOT NULL,
    PRIMARY KEY (project_id, pr_url)
  );
CREATE TABLE correction_checks (
    id            TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL,
    source_type   TEXT NOT NULL CHECK (source_type IN ('message', 'finding', 'proposal')),
    source_id     TEXT NOT NULL,
    finding_key   TEXT,
    session_id    TEXT UNIQUE,
    rule_name     TEXT,
    status        TEXT NOT NULL DEFAULT 'started'
                  CHECK (status IN ('proposed', 'started', 'shipped', 'dismissed')),
    created_by    TEXT,
    created_at    INTEGER NOT NULL,
    shipped_at    INTEGER,
    trigger_kind  TEXT CHECK (trigger_kind IS NULL OR trigger_kind IN ('qa_failure', 'review_category', 'chat_correction', 'escaped_defect', 'tool_error')),
    check_kind    TEXT CHECK (check_kind IS NULL OR check_kind IN ('lint_rule', 'type', 'test', 'qa_case')),
    title         TEXT,
    mistake       TEXT,
    check_text    TEXT,
    evidence      TEXT CHECK (evidence IS NULL OR json_valid(evidence)),
    card_id       TEXT,
    approved_at   INTEGER,
    dismissed_at  INTEGER,
    decided_by    TEXT,
    CHECK (session_id IS NOT NULL OR source_type = 'proposal')
  );
CREATE TABLE chat_rules (
    message_id    TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL,
    session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    sentence      TEXT NOT NULL,
    asks_for_rule INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL
  );
CREATE TABLE check_proposal_runs (
    id           TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    root_cause   TEXT NOT NULL,
    status       TEXT NOT NULL,
    model_ran    INTEGER NOT NULL DEFAULT 0,
    evidence_at  INTEGER NOT NULL,
    detail       TEXT,
    created_at   INTEGER NOT NULL
  );
CREATE TABLE finding_check_suggestion_settings (
    project_id         TEXT PRIMARY KEY,
    session_threshold  INTEGER NOT NULL,
    updated_by         TEXT,
    updated_at         INTEGER NOT NULL
  );
CREATE TABLE finding_check_suggestion_dismissals (
    project_id    TEXT NOT NULL,
    finding_key   TEXT NOT NULL,
    dismissed_by  TEXT,
    dismissed_at  INTEGER NOT NULL,
    PRIMARY KEY (project_id, finding_key)
  );
CREATE TABLE pr_state (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      repo_full_name TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      head_sha TEXT,
      check_run_id INTEGER,
      status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','in_progress','completed')),
      conclusion TEXT,
      phase TEXT,
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE TABLE designs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      org_id TEXT NOT NULL DEFAULT 'default',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    , agent_model TEXT, agent_engine TEXT, engine_session_id TEXT, imported_session_id TEXT, import_lock TEXT, import_locked_at TEXT);
CREATE TABLE design_projects (
      design_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      PRIMARY KEY (design_id, project_id),
      FOREIGN KEY (design_id) REFERENCES designs(id) ON DELETE CASCADE
    );
CREATE TABLE design_messages (
      id TEXT PRIMARY KEY,
      design_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (design_id) REFERENCES designs(id) ON DELETE CASCADE
    );
CREATE TABLE provisioning_jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running'
        CHECK(status IN ('running','succeeded','partial','failed')),
      repo_url TEXT,
      error_json TEXT,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT
    );
CREATE TABLE user_project_settings (
      user_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      default_finalize_automation TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, project_id)
    );
CREATE TABLE wiki_page_versions (
      page_id TEXT NOT NULL REFERENCES wiki_pages(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      slug TEXT NOT NULL,
      content TEXT NOT NULL,
      category TEXT NOT NULL,
      saved_by TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      PRIMARY KEY (page_id, version)
    );
CREATE VIRTUAL TABLE wiki_pages_fts USING fts5(
        title, content, slug UNINDEXED, project_id UNINDEXED,
        content_rowid='rowid'
      );
CREATE VIRTUAL TABLE notes_fts USING fts5(
        title, content, project_id UNINDEXED,
        content_rowid='rowid'
      );
CREATE TABLE wiki_embeddings (
      page_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      chunk_idx INTEGER NOT NULL,
      chunk_text TEXT NOT NULL,
      embedding BLOB NOT NULL,
      model TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), source_hash TEXT,
      PRIMARY KEY (page_id, chunk_idx)
    );
CREATE TABLE code_chunks (
      project_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      chunk_idx INTEGER NOT NULL,
      chunk_text TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      file_hash TEXT NOT NULL,
      embedding BLOB NOT NULL,
      model TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (project_id, file_path, chunk_idx)
    );
CREATE VIRTUAL TABLE code_chunks_fts USING fts5(
        file_path, chunk_text, project_id UNINDEXED, chunk_idx UNINDEXED,
        content_rowid='rowid'
      );
CREATE TABLE workflows (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    -- MVP: only manual triggers; additional trigger types can be added later without a CHECK migration.
    trigger_type TEXT NOT NULL DEFAULT 'manual',
    default_payload TEXT NOT NULL DEFAULT '{}',
    -- V1.1: optional node-cron expression; when set, server registers a schedule (see workflow-triggers.ts).
    cron_expr TEXT,
    cron_next_run_at TEXT,
    -- Per-workflow webhook: opaque URL token + HMAC signing secret (plain at rest; rotate from UI).
    webhook_path_token TEXT,
    webhook_signing_secret TEXT,
    -- V1.1: when set, moving a card into this kanban column starts a run (see workflow-triggers.ts).
    trigger_column_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE TABLE workflow_steps (
    id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    title TEXT NOT NULL,
    role_prompt TEXT NOT NULL,
    step_order INTEGER NOT NULL,
    timeout_ms INTEGER,
    on_failure TEXT NOT NULL DEFAULT 'abort'
      CHECK(on_failure IN ('abort', 'continue', 'retry')),
    condition_expr TEXT,
    parallel_group INTEGER,
    step_project_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (workflow_id) REFERENCES workflows(id) ON DELETE CASCADE
  );
CREATE TABLE workflow_runs (
    id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending', 'running', 'success', 'error', 'cancelled')),
    run_payload TEXT,
    error TEXT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (workflow_id) REFERENCES workflows(id) ON DELETE CASCADE
  );
CREATE TABLE workflow_step_runs (
    id TEXT PRIMARY KEY,
    workflow_run_id TEXT NOT NULL,
    workflow_step_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending', 'running', 'success', 'error', 'skipped', 'cancelled')),
    output TEXT,
    error TEXT,
    started_at TEXT,
    completed_at TEXT,
    FOREIGN KEY (workflow_run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE,
    FOREIGN KEY (workflow_step_id) REFERENCES workflow_steps(id) ON DELETE CASCADE,
    UNIQUE(workflow_run_id, workflow_step_id)
  );
CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK(status IN ('queued', 'running', 'done', 'dead_letter')),
    priority INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    run_at INTEGER NOT NULL,
    claimed_by TEXT,
    claimed_at INTEGER,
    lease_id TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
CREATE TABLE worktree_previews (
    id              TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL,
    project_id      TEXT NOT NULL,
    pid             INTEGER,
    port            INTEGER NOT NULL UNIQUE,
    url             TEXT NOT NULL,
    log_path        TEXT,
    started_at      TEXT NOT NULL DEFAULT (datetime('now')),
    last_active_at  TEXT NOT NULL DEFAULT (datetime('now')),
    status          TEXT NOT NULL CHECK(status IN ('starting','ready','failed'))
  );
CREATE TABLE worktree_preview_groups (
    id              TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL,
    project_id      TEXT NOT NULL,
    status          TEXT NOT NULL CHECK(status IN ('starting','ready','failed')),
    started_at      TEXT NOT NULL DEFAULT (datetime('now')),
    last_active_at  TEXT NOT NULL DEFAULT (datetime('now')),
    -- Runtime ownership discriminator. 'dev-server' for DevServerRuntime
    -- rows, which is the only runtime that writes here. Retained rather
    -- than assumed so the reap pass can still recognise and clear rows
    -- left behind by a retired runtime.
    runtime TEXT
  );
CREATE TABLE worktree_preview_processes (
    id              TEXT PRIMARY KEY,
    group_id        TEXT NOT NULL REFERENCES worktree_preview_groups(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    pid             INTEGER,
    -- The port the proxy dials. Which space that number lives in is
    -- dial_scope's job: a host port drawn from the shared pool, or a port
    -- inside the session env's own network namespace.
    port            INTEGER NOT NULL,
    url             TEXT NOT NULL,
    log_path        TEXT,
    status          TEXT NOT NULL CHECK(status IN ('pending','starting','ready','failed')),
    started_at      TEXT NOT NULL DEFAULT (datetime('now')),
    -- Dev-server companion columns. internal_port is the port from the
    -- project's devServer portMap (what the process is told to serve inside
    -- the session env). is_primary marks the entry that keeps the
    -- back-compat /preview/proxy/ mount. NULL / 0 on older rows.
    internal_port   INTEGER,
    is_primary      INTEGER NOT NULL DEFAULT 0,
    -- Which port space the port column belongs to. See
    -- ensureHostScopedPreviewPortUniqueness below for why uniqueness can
    -- only apply to the 'host' half.
    dial_scope      TEXT NOT NULL DEFAULT 'host' CHECK(dial_scope IN ('host','env')),
    UNIQUE(group_id, name)
  );
CREATE TABLE session_docker_owners (
    session_id TEXT PRIMARY KEY,
    hub        TEXT NOT NULL
  ) WITHOUT ROWID;
CREATE TABLE worktree_preview_secrets (
    id                TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL,
    key               TEXT NOT NULL,
    -- iv:tag:ciphertext (base64 triple) — produced by encryptSecret().
    value_ciphertext  TEXT NOT NULL,
    -- Kept as separate columns alongside the combined ciphertext blob so
    -- a future tooling pass can inspect the IV/tag halves without
    -- splitting the blob. We populate them at write time and never read
    -- them at decrypt time (decryptSecret reparses value_ciphertext).
    value_iv          TEXT NOT NULL,
    value_tag         TEXT NOT NULL,
    kind              TEXT NOT NULL CHECK(kind IN ('plain','secret')),
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(project_id, key)
  );
CREATE TABLE worktree_preview_secret_audit (
    id              TEXT PRIMARY KEY,
    project_id      TEXT NOT NULL,
    -- Pipe-delimited list of keys touched in one event. We keep them in
    -- a single row rather than one row per key so the read-audit path
    -- (which fires once per spawn) doesn't pay an O(keys) INSERT cost.
    keys            TEXT NOT NULL,
    action          TEXT NOT NULL CHECK(action IN ('upsert','delete','read')),
    actor_user_id   TEXT,
    session_id      TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE TABLE pr_environments (
    id           TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL,
    source       TEXT NOT NULL CHECK(source IN ('native', 'github')),
    pr_number    INTEGER NOT NULL,
    head_sha     TEXT NOT NULL,
    head_branch  TEXT,
    status       TEXT NOT NULL
                 CHECK(status IN ('queued','building','ready','failed','stopped')),
    generation   INTEGER NOT NULL DEFAULT 1,
    url          TEXT,
    runner_ref   TEXT,
    error        TEXT,
    stop_reason  TEXT,
    log_tail     TEXT NOT NULL DEFAULT '[]',
    -- 1 while a requested teardown is unconfirmed (retried on stop/close).
    cleanup_pending INTEGER NOT NULL DEFAULT 0,
    -- JSON {generation, headSha, headBranch, runnerRef, url} of the build the
    -- pending teardown must remove; NULL once the teardown is confirmed.
    cleanup_target TEXT,
    -- While a teardown is unconfirmed: failed attempts, when it was first
    -- wanted, and the last error.
    cleanup_attempts INTEGER NOT NULL DEFAULT 0,
    cleanup_since INTEGER,
    cleanup_error TEXT,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    ready_at     INTEGER,
    stopped_at   INTEGER,
    -- Last request through the ingress proxy (throttled), for the idle TTL.
    last_hit_at  INTEGER,
    -- When the max-lifetime clock last restarted: created, head moved, or
    -- started manually.
    renewed_at   INTEGER,
    UNIQUE(project_id, source, pr_number)
  );
CREATE TABLE finalize_qa_environments (
    id               TEXT PRIMARY KEY,
    run_id           TEXT NOT NULL,
    session_id       TEXT,
    project_id       TEXT NOT NULL,
    org_id           TEXT NOT NULL,
    head_sha         TEXT NOT NULL,
    attempt          INTEGER NOT NULL,
    source           TEXT NOT NULL,
    runner_kind      TEXT NOT NULL CHECK(runner_kind IN ('local','remote')),
    runner_ref       TEXT NOT NULL,
    status           TEXT NOT NULL
                     CHECK(status IN ('pending','starting','ready','failed','lost','stopped')),
    detail           TEXT,
    upstream_host    TEXT,
    upstream_port    INTEGER,
    stop_reason      TEXT,
    log              TEXT NOT NULL DEFAULT '',
    log_cursor       INTEGER NOT NULL DEFAULT -1,
    deadline_at      INTEGER NOT NULL,
    cleanup          TEXT NOT NULL DEFAULT 'none' CHECK(cleanup IN ('none','pending','done')),
    cleanup_attempts INTEGER NOT NULL DEFAULT 0,
    cleanup_next_at  INTEGER,
    cleanup_error    TEXT,
    cleanup_since    INTEGER,
    created_at       INTEGER NOT NULL,
    ready_at         INTEGER,
    settled_at       INTEGER,
    ports            TEXT,
    cleaned_up_at    INTEGER,
    waiting_reason   TEXT,
    launched_at      INTEGER,
    owner_kind       TEXT NOT NULL DEFAULT 'finalize_run'
                     CHECK(owner_kind IN ('finalize_run','readiness_check')),
    UNIQUE(run_id, head_sha, attempt)
  );
CREATE TABLE qa_readiness_checks (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL,
    session_id     TEXT,
    branch         TEXT,
    head_sha       TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'running'
                   CHECK (status IN ('running','finished','could_not_check','cancelled')),
    step           TEXT NOT NULL DEFAULT 'setup' CHECK (step IN ('setup','boot','test')),
    level          TEXT CHECK (level IN ('none','app_runs','testable','production_like')),
    checks         TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(checks)),
    screens        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(screens)),
    error_code     TEXT,
    error          TEXT,
    fingerprint    TEXT,
    plan_id        TEXT,
    qa_run_id      TEXT,
    started_by     TEXT,
    created_at     INTEGER NOT NULL,
    finished_at    INTEGER,
    promoted_at    INTEGER,
    CHECK ((status = 'finished') = (level IS NOT NULL))
  );
CREATE TABLE qa_sign_ins (
    run_id     TEXT NOT NULL REFERENCES qa_runs(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    label      TEXT NOT NULL,
    result     TEXT NOT NULL CHECK (result IN ('signed_in','refused','broken','retry')),
    detail     TEXT NOT NULL DEFAULT '',
    seen_id    INTEGER NOT NULL DEFAULT 0,
    at         INTEGER NOT NULL,
    credentials TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (run_id, account_id)
  );
CREATE TABLE qa_run_credentials (
    run_id      TEXT NOT NULL REFERENCES qa_runs(id) ON DELETE CASCADE,
    account_id  TEXT NOT NULL,
    given       TEXT NOT NULL,
    username    TEXT NOT NULL,
    credentials TEXT NOT NULL,
    PRIMARY KEY (run_id, account_id)
  );
CREATE TABLE qa_account_logins (
    project_id     TEXT NOT NULL,
    account_id     TEXT NOT NULL,
    credentials    TEXT NOT NULL,
    label          TEXT NOT NULL,
    signed_in_at   INTEGER,
    refused_at     INTEGER,
    refused_detail TEXT,
    refused_run_id TEXT,
    PRIMARY KEY (project_id, account_id)
  );
CREATE TABLE qa_health_alerts (
    key           TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL,
    source_key    TEXT NOT NULL,
    raised_at     INTEGER NOT NULL,
    notified_at   INTEGER,
    resolved_at   INTEGER,
    settled_users TEXT NOT NULL DEFAULT '[]'
  );
CREATE TABLE qa_setup (
    project_id  TEXT PRIMARY KEY,
    status      TEXT NOT NULL
                CHECK (status IN ('not_applicable','waiting_for_merge','checking','failed')),
    reason      TEXT,
    session_id  TEXT,
    branch      TEXT,
    head_sha    TEXT,
    proven_at   INTEGER,
    check_id    TEXT,
    attempts    INTEGER NOT NULL DEFAULT 0,
    user_id     TEXT,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );
CREATE TABLE qa_readiness_waiters (
    session_id  TEXT PRIMARY KEY,
    check_id    TEXT NOT NULL
  );
CREATE TABLE qa_setup_offers (
    project_id  TEXT PRIMARY KEY,
    status      TEXT NOT NULL CHECK (status IN ('added','waiting_for_app','ready')),
    created_at  INTEGER NOT NULL
  );
CREATE TABLE qa_setup_previews (
    session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    agent_id    TEXT NOT NULL,
    has_app     INTEGER NOT NULL DEFAULT 0,
    since       INTEGER NOT NULL
  );
CREATE TABLE setup_records (
    project_id       TEXT NOT NULL,
    kind             TEXT NOT NULL CHECK (kind IN ('finalize','dev_server','qa','replay')),
    session_id       TEXT NOT NULL,
    agent_id         TEXT NOT NULL,
    status           TEXT NOT NULL
                     CHECK (status IN ('running','finalizing','complete','stopped')),
    reason           TEXT,
    detail           TEXT,
    decisions        TEXT NOT NULL DEFAULT '[]',
    undecided        TEXT NOT NULL DEFAULT '[]',
    verified         TEXT NOT NULL DEFAULT '[]',
    commit_sha       TEXT,
    branch           TEXT,
    finalize_status  TEXT NOT NULL DEFAULT 'not_started',
    finalize_run_id  TEXT,
    finalize_reason  TEXT,
    pr_url           TEXT,
    undo             TEXT,
    started_at       INTEGER NOT NULL,
    accepted_at      INTEGER,
    ended_at         INTEGER,
    PRIMARY KEY (project_id, kind)
  );
CREATE TABLE product_owner_runs (
    id              TEXT PRIMARY KEY,
    project_id      TEXT NOT NULL,
    trigger         TEXT NOT NULL CHECK (trigger IN ('epic_completed','schedule')),
    state           TEXT NOT NULL CHECK (state IN
                    ('planning','starting','waiting','started','nothing_to_do','denied','failed')),
    session_id      TEXT,
    epic_id         TEXT,
    approval_id     TEXT,
    case_json       TEXT,
    measure_json    TEXT,
    nothing_reason  TEXT,
    left_out_json   TEXT NOT NULL DEFAULT '[]',
    required_json   TEXT NOT NULL DEFAULT '{}',
    reviews_json    TEXT NOT NULL DEFAULT '[]',
    ended_json      TEXT,
    problem         TEXT,
    attempts        INTEGER NOT NULL DEFAULT 0,
    retry_at        INTEGER NOT NULL DEFAULT 0,
    active_ms       INTEGER NOT NULL DEFAULT 0,
    measure_before  REAL,
    measure_before_at INTEGER,
    measure_before_basis TEXT,
    epic_started_at INTEGER,
    epic_shipped_at INTEGER,
    result_json     TEXT,
    notice          TEXT,
    created_at      INTEGER NOT NULL,
    ended_at        INTEGER
  );
CREATE TABLE product_owner_epics (
    epic_id      TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL,
    completed_at INTEGER NOT NULL,
    run_id       TEXT
  );
CREATE TABLE product_owner_projects (
    project_id TEXT PRIMARY KEY,
    since      INTEGER NOT NULL
  );
CREATE TABLE outreach_site_checks (
    project_id    TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    checked_at    INTEGER NOT NULL,
    faults        TEXT NOT NULL CHECK (json_valid(faults)),
    unknown       TEXT NOT NULL CHECK (json_valid(unknown)),
    card_id       TEXT,
    card_faults   TEXT,
    card_body     TEXT
  );
CREATE TABLE billing_site_checks (
    project_id    TEXT NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('live', 'sandbox')),
    deployment_id TEXT NOT NULL,
    version       TEXT NOT NULL,
    version_at    INTEGER NOT NULL,
    checked_at    INTEGER NOT NULL,
    faults        TEXT NOT NULL CHECK (json_valid(faults)),
    unknown       TEXT NOT NULL CHECK (json_valid(unknown)),
    card_id       TEXT,
    card_faults   TEXT,
    card_body     TEXT,
    PRIMARY KEY (project_id, kind)
  );
CREATE TABLE billing_disputes_noted (
    project_id  TEXT NOT NULL,
    dispute_id  TEXT NOT NULL,
    PRIMARY KEY (project_id, dispute_id)
  );
CREATE TABLE billing_rate_signals (
    project_id  TEXT NOT NULL,
    kind        TEXT NOT NULL,
    -- Whose payments it is about. It says nothing about an account that took its place.
    account_id  TEXT NOT NULL,
    since       INTEGER NOT NULL,
    -- The one card of this crossing. A person who closes it does not get another.
    card_id     TEXT,
    PRIMARY KEY (project_id, kind)
  );
CREATE TABLE billing_rate_levels (
    project_id  TEXT NOT NULL,
    kind        TEXT NOT NULL,
    percent     REAL NOT NULL,
    PRIMARY KEY (project_id, kind)
  );
CREATE TABLE outreach_runs (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL,
    trigger        TEXT NOT NULL CHECK (trigger IN ('epic_completed','schedule')),
    state          TEXT NOT NULL CHECK (state IN ('drafting','done','nothing','failed')),
    session_id     TEXT,
    nothing_reason TEXT,
    problem        TEXT,
    attempts       INTEGER NOT NULL DEFAULT 0,
    retry_at       INTEGER NOT NULL DEFAULT 0,
    active_ms      INTEGER NOT NULL DEFAULT 0,
    ended_json     TEXT,
    notice         TEXT,
    created_at     INTEGER NOT NULL,
    ended_at       INTEGER
  );
CREATE TABLE outreach_epics (
    epic_id      TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL,
    completed_at INTEGER NOT NULL,
    run_id       TEXT
  );
CREATE TABLE outreach_projects (
    project_id TEXT PRIMARY KEY,
    since      INTEGER NOT NULL
  );
CREATE TABLE outreach_drafts (
    id              TEXT PRIMARY KEY,
    project_id      TEXT NOT NULL,
    run_id          TEXT,
    kind            TEXT NOT NULL CHECK (kind IN
                    ('community_post','message','directory','announcement')),
    state           TEXT NOT NULL CHECK (state IN ('drafted','approved','sent_by_person','sent_by_hub','unconfirmed','declined')),
    revision        INTEGER NOT NULL DEFAULT 1,
    target_json     TEXT NOT NULL,
    reason          TEXT NOT NULL,
    subject         TEXT NOT NULL DEFAULT '',
    body            TEXT NOT NULL,
    rules_json      TEXT,
    form_json       TEXT,
    campaign        TEXT NOT NULL,
    detail          TEXT,
    person_only     INTEGER NOT NULL DEFAULT 0,
    approved_by     TEXT,
    approved_for    TEXT,
    approved_account TEXT,
    approved_from   TEXT,
    lapse_json      TEXT,
    approval_id     TEXT,
    asked_for       TEXT,
    asked_account   TEXT,
    sending_at      INTEGER,
    tried_at        INTEGER,
    attempts        INTEGER NOT NULL DEFAULT 0,
    retry_at        INTEGER NOT NULL DEFAULT 0,
    sent_at         INTEGER,
    sent_from       TEXT,
    sent_url        TEXT,
    message_id      TEXT,
    thread_id       TEXT,
    announcement_id TEXT,
    result          TEXT,
    replied_at      INTEGER,
    replies_read_at INTEGER,
    created_at      INTEGER NOT NULL,
    decided_at      INTEGER
  );
CREATE TABLE outreach_contacts (
    project_id   TEXT NOT NULL,
    address_key  TEXT NOT NULL,
    name_key     TEXT NOT NULL,
    draft_id     TEXT,
    messaged_at  INTEGER,
    opted_out_at INTEGER,
    PRIMARY KEY (project_id, address_key)
  );
CREATE TABLE outreach_refusals (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    run_id     TEXT,
    what       TEXT NOT NULL,
    reason     TEXT NOT NULL,
    at         INTEGER NOT NULL
  );
CREATE TABLE outreach_pages (
    card_id    TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    run_id     TEXT,
    created_at INTEGER NOT NULL
  );
CREATE TABLE operations_report_settings (
    project_id TEXT PRIMARY KEY,
    every      TEXT NOT NULL CHECK (every IN ('day','week','month')),
    weekday    INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
    hour       INTEGER NOT NULL CHECK (hour BETWEEN 0 AND 23),
    covered_to INTEGER NOT NULL,
    changed_at INTEGER NOT NULL
  );
CREATE TABLE operations_reports (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL,
    period_start   INTEGER NOT NULL,
    period_end     INTEGER NOT NULL,
    created_at     INTEGER NOT NULL,
    headline       TEXT NOT NULL,
    content        TEXT NOT NULL CHECK (json_valid(content)),
    facts          TEXT NOT NULL CHECK (json_valid(facts)),
    summary        TEXT,
    summary_state  TEXT NOT NULL DEFAULT 'pending'
                   CHECK (summary_state IN ('pending','writing','written','held','failed')),
    settled_users  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(settled_users)),
    told_at        INTEGER,
    email_state    TEXT NOT NULL DEFAULT 'pending'
                   CHECK (email_state IN ('pending','sending','sent','not_configured',
                                          'no_address','failed','unknown','skipped')),
    email_tries    INTEGER NOT NULL DEFAULT 0,
    email_retry_at INTEGER NOT NULL DEFAULT 0,
    UNIQUE (project_id, period_end)
  );
CREATE TABLE security_check_state (
    project_id    TEXT PRIMARY KEY,
    scanned_at    INTEGER NOT NULL,
    deployment_id TEXT
  );
CREATE TABLE security_finding_work (
    project_id   TEXT NOT NULL,
    finding_id   TEXT NOT NULL,
    kind         TEXT NOT NULL CHECK (kind IN ('dependency', 'scan')),
    category     TEXT NOT NULL,
    severity     TEXT NOT NULL,
    title        TEXT NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('open', 'fixed', 'dismissed')),
    opened_at    INTEGER NOT NULL,
    closed_at    INTEGER,
    last_seen_at INTEGER NOT NULL,
    agent_fixes  INTEGER NOT NULL DEFAULT 1,
    card_id      TEXT,
    fix_state    TEXT CHECK (fix_state IS NULL OR fix_state IN
                   ('waiting', 'asked', 'running', 'merged', 'next_epic', 'person')),
    fix_note     TEXT,
    attempts     INTEGER NOT NULL DEFAULT 0,
    session_id   TEXT,
    idle_ms      INTEGER NOT NULL DEFAULT 0,
    retry_at     INTEGER NOT NULL DEFAULT 0,
    merged_at    INTEGER,
    approval_id  TEXT,
    approved     INTEGER NOT NULL DEFAULT 0,
    fix_standing TEXT,
    fix_live     INTEGER,
    notice       TEXT,
    PRIMARY KEY (project_id, finding_id)
  );
CREATE TABLE evidence_events (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    at         INTEGER NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('scan', 'finding', 'autonomy')),
    source_key TEXT NOT NULL,
    data       TEXT NOT NULL CHECK (json_valid(data)),
    UNIQUE (project_id, source_key)
  );
CREATE TABLE evidence_settings (
    project_id     TEXT PRIMARY KEY,
    retention_days INTEGER,
    since          INTEGER
  );
CREATE TABLE automatic_work_stops (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    reason     TEXT NOT NULL,
    detail     TEXT,
    started_at INTEGER NOT NULL,
    ended_at   INTEGER
  );
CREATE TABLE launch_runs (
    project_id         TEXT PRIMARY KEY,
    id                 TEXT NOT NULL,
    state              TEXT NOT NULL CHECK (state IN ('running','waiting','failed','done')),
    step               TEXT NOT NULL,
    description        TEXT NOT NULL,
    created_by         TEXT,
    app_size           TEXT,
    epic_id            TEXT,
    setup_after_phases INTEGER NOT NULL DEFAULT 1,
    told_wait          TEXT,
    notice             TEXT,
    created_at         INTEGER NOT NULL,
    ended_at           INTEGER
  );
CREATE TABLE launch_run_steps (
    project_id    TEXT NOT NULL REFERENCES launch_runs(project_id) ON DELETE CASCADE,
    step          TEXT NOT NULL,
    state         TEXT NOT NULL DEFAULT 'pending'
                  CHECK (state IN ('pending','running','waiting','done','skipped','failed')),
    attempts      INTEGER NOT NULL DEFAULT 0,
    reason        TEXT,
    detail        TEXT,
    session_id    TEXT,
    deployment_id TEXT,
    counted       TEXT,
    data          TEXT NOT NULL DEFAULT '{}',
    retry_at      INTEGER NOT NULL DEFAULT 0,
    reason_at     INTEGER,
    active_ms     INTEGER NOT NULL DEFAULT 0,
    started_at    INTEGER,
    ended_at      INTEGER,
    PRIMARY KEY (project_id, step)
  );
CREATE TABLE qa_run_videos (
    run_id     TEXT PRIMARY KEY,
    plan_id    TEXT NOT NULL,
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    state      TEXT NOT NULL DEFAULT 'recording'
               CHECK (state IN ('recording','saving','ready','none','expired')),
    reason     TEXT,
    events     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(events)),
    created_at INTEGER NOT NULL,
    ended_at   INTEGER,
    expired_at INTEGER
  );
CREATE TABLE qa_run_video_parts (
    run_id         TEXT NOT NULL REFERENCES qa_run_videos(run_id) ON DELETE CASCADE,
    idx            INTEGER NOT NULL,
    status         TEXT NOT NULL DEFAULT 'recording'
                   CHECK (status IN ('recording','saving','stored','lost','deleted')),
    started_at     INTEGER NOT NULL,
    duration_ms    INTEGER NOT NULL DEFAULT 0,
    size           INTEGER NOT NULL DEFAULT 0,
    width          INTEGER NOT NULL,
    height         INTEGER NOT NULL,
    raw_file       TEXT NOT NULL DEFAULT '',
    file_name      TEXT NOT NULL,
    storage_kind   TEXT,
    storage_key    TEXT,
    storage_bucket TEXT,
    storage_region TEXT,
    PRIMARY KEY (run_id, idx)
  );
CREATE TABLE pr_environment_share_links (
    id          TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL,
    pr_number   INTEGER NOT NULL,
    label       TEXT,
    created_by  TEXT,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    revoked_at  INTEGER,
    revoked_by  TEXT
  );
CREATE TABLE pr_environment_share_settings (
    project_id          TEXT PRIMARY KEY,
    password_hash       TEXT,
    password_updated_at INTEGER
  );
CREATE TABLE pr_environment_share_secret (
    id     INTEGER PRIMARY KEY CHECK (id = 1),
    secret TEXT NOT NULL
  );
CREATE TABLE pr_environment_comments (
    project_id  TEXT NOT NULL,
    source      TEXT NOT NULL,
    pr_number   INTEGER NOT NULL,
    comment_ref TEXT NOT NULL,
    -- head sha + ready time of the build the comment describes.
    build_key   TEXT NOT NULL,
    -- ready time (epoch ms) of that build; an older build never overwrites it.
    ready_at    INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (project_id, source, pr_number)
  );
CREATE TABLE background_shells (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  command TEXT NOT NULL,
  label TEXT,
  cwd TEXT,
  pid INTEGER,
  pid_start_time TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  exit_code INTEGER,
  log_path TEXT,
  watch INTEGER NOT NULL DEFAULT 0,
  watch_resolved_at TEXT,
  report_next_turn INTEGER NOT NULL DEFAULT 0,
  timeout_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE deployments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    -- Environment name (e.g. 'dev', 'staging', 'production'). Matches a key in
    -- the project's deploy.yaml environments map and a deployment_environments row.
    environment TEXT NOT NULL,
    -- Git ref/sha being deployed.
    ref TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending', 'awaiting_approval', 'running', 'success', 'error', 'cancelled')),
    -- How the deploy was triggered. No CHECK: new sources (schedule, webhook, …)
    -- can be added without a migration. Known v1 values: manual, push, rollback,
    -- schedule, release_gate, auto_rollback (deploy-health-watch.ts).
    trigger TEXT NOT NULL DEFAULT 'manual',
    -- User id that triggered the deploy (NULL for system/push-driven runs).
    triggered_by TEXT,
    -- For trigger='rollback': the historical deployment whose ref this run re-runs.
    source_deployment_id TEXT,
    -- RunnerBackend job id once the orchestrator (Phase 3) acquires a lease.
    runner_job_id TEXT,
    -- Terminal failure message when status='error'.
    error TEXT,
    -- Free-form JSON stash for forward-compat (commit metadata, etc.).
    meta TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    started_at TEXT,
    completed_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE TABLE deployment_steps (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    name TEXT NOT NULL,
    step_order INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending', 'running', 'success', 'error', 'skipped', 'cancelled')),
    exit_code INTEGER,
    error TEXT,
    -- For a 'github_workflow' step: the dispatched GitHub Actions run this step
    -- polled to completion. Populated by the orchestrator from the step's output
    -- marker so the Deployments page can link the run and show its conclusion.
    github_run_id TEXT,
    github_run_url TEXT,
    github_conclusion TEXT,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE
  );
CREATE TABLE deployment_environments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    -- The ref currently live in this environment; NULL until the first success.
    current_ref TEXT,
    -- The deployment that put current_ref live (last successful deploy).
    current_deployment_id TEXT,
    -- Concurrency lock: the in-flight deployment id, or NULL when idle. The
    -- orchestrator sets this on acquire and clears it on terminal state; a
    -- trigger while it is non-NULL is rejected 409 (one deploy per env).
    active_deployment_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (project_id, name)
  );
CREATE TABLE deployment_approvals (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    approver_user_id TEXT NOT NULL,
    -- The org role held at approval time (Owner / Admin). Recorded for audit so
    -- a later role change doesn't rewrite history.
    approver_role TEXT NOT NULL,
    decision TEXT NOT NULL DEFAULT 'approved'
      CHECK(decision IN ('approved', 'rejected')),
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE
  );
CREATE TABLE deployment_release_items (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    support_ticket_id TEXT,
    -- How this item entered the release set. Known v1 values: derived, operator.
    source TEXT NOT NULL DEFAULT 'derived'
      CHECK(source IN ('derived', 'operator')),
    inclusion_status TEXT NOT NULL DEFAULT 'included'
      CHECK(inclusion_status IN ('included', 'excluded')),
    operator_adjusted_by TEXT,
    operator_adjustment_note TEXT,
    operator_adjustment_meta TEXT,
    operator_adjusted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (deployment_id, card_id),
    FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE
  );
CREATE TABLE deployment_health_checks (
    deployment_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    environment TEXT NOT NULL,
    url TEXT NOT NULL,
    expected_status INTEGER NOT NULL,
    start_timeout_seconds INTEGER NOT NULL,
    -- The setting it is watched with. How long an app a person started had been up by
    -- then is observed_seconds, which is history and never a window.
    window_seconds INTEGER NOT NULL,
    observed_seconds INTEGER,
    state TEXT NOT NULL DEFAULT 'checking'
      CHECK(state IN ('checking', 'verified', 'unhealthy', 'stopped')),
    -- JSON HealthProgress (deploy-health.ts), and JSON list of the latest polls.
    progress TEXT NOT NULL,
    polls TEXT NOT NULL DEFAULT '[]',
    -- The deployment is itself a rollback, started by a person or the Hub.
    is_rollback INTEGER NOT NULL CHECK(is_rollback IN (0, 1)),
    -- The last verified deployment when this one went live: where to go back to.
    from_deployment_id TEXT,
    from_ref TEXT,
    -- JSON ReleaseRangeLinks (release-range.ts) of the commits since from_ref.
    range_links TEXT,
    -- Tail of the output of the deploy steps.
    deploy_log TEXT,
    rollback_deployment_id TEXT UNIQUE,
    rollback_attempts INTEGER NOT NULL DEFAULT 0,
    rollback_error TEXT,
    -- none: there was nothing to go back to. stopped: no longer needed.
    rollback_result TEXT
      CHECK(rollback_result IS NULL OR rollback_result IN ('none', 'verified', 'failed', 'stopped')),
    card_id TEXT,
    -- Failed tries to file the card since the rollback ended.
    card_attempts INTEGER NOT NULL DEFAULT 0,
    told_unhealthy INTEGER NOT NULL DEFAULT 0 CHECK(told_unhealthy IN (0, 1)),
    -- The card has the outcome, or the owner was told it because there is no card.
    told_rollback INTEGER NOT NULL DEFAULT 0 CHECK(told_rollback IN (0, 1)),
    -- Nothing is left to do about this check.
    finished INTEGER NOT NULL DEFAULT 0 CHECK(finished IN (0, 1)),
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    settled_at TEXT,
    CHECK(rollback_deployment_id IS NULL OR (is_rollback = 0 AND state = 'unhealthy')),
    FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE
  );
CREATE TABLE production_releases (
    deployment_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('deploy', 'switch_back', 'started')),
    -- The version visitors get. Written before it is started, so a restart in
    -- between starts no second one.
    instance_id TEXT,
    -- What they had until then. Written before the traffic is moved.
    previous_instance_id TEXT,
    from_ref TEXT,
    commits INTEGER,
    migration TEXT NOT NULL DEFAULT 'none'
      CHECK(migration IN ('none', 'done', 'failed', 'unknown')),
    -- host: the production host asks the app. url: the environment's health block.
    watched_by TEXT NOT NULL CHECK(watched_by IN ('host', 'url')),
    -- Epoch ms. began_at: it may start. switch_started_at: the edge was asked to move
    -- the traffic. switched_at: it did. undo_started_at, undone_at: the same for moving
    -- it back when the deploy was given up in between.
    began_at INTEGER,
    switch_started_at INTEGER,
    switched_at INTEGER,
    undo_started_at INTEGER,
    undone_at INTEGER,
    -- Neither version has to be kept or taken down for it any more.
    finished INTEGER NOT NULL DEFAULT 0 CHECK(finished IN (0, 1)),
    FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE
  );
CREATE TABLE production_deploy_queue (
    project_id TEXT PRIMARY KEY,
    commit_sha TEXT NOT NULL,
    meta TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    requested_at INTEGER NOT NULL
  );
CREATE TABLE release_notification_outbox (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    deployment_id TEXT NOT NULL,
    release_item_id TEXT,
    support_ticket_id TEXT,
    notification_type TEXT NOT NULL
      CHECK(notification_type IN ('ticket_release', 'release_digest')),
    idempotency_key TEXT NOT NULL,
    recipient_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body_text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending', 'sending', 'sent', 'error')),
    attempts INTEGER NOT NULL DEFAULT 0,
    sent_at TEXT,
    next_attempt_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (idempotency_key),
    FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE,
    FOREIGN KEY (release_item_id) REFERENCES deployment_release_items(id) ON DELETE SET NULL
  );
CREATE TABLE signal_cards (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('log_issue', 'bug_report', 'infra_alert')),
    source_id TEXT NOT NULL,
    title TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    is_current INTEGER NOT NULL DEFAULT 1,
    card_id TEXT REFERENCES kanban_cards(id) ON DELETE SET NULL,
    previous_card_id TEXT REFERENCES kanban_cards(id) ON DELETE SET NULL,
    filed_at INTEGER,
    card_moved_at INTEGER,
    session_pending INTEGER NOT NULL DEFAULT 0,
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    held_reason TEXT,
    held_detail TEXT,
    last_comment_at INTEGER,
    resolved_at INTEGER,
    resolve_comment_at INTEGER
  );
CREATE TABLE escaped_defects (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    defect_kind TEXT NOT NULL CHECK (defect_kind IN ('signal_card', 'rollback', 'revert')),
    defect_id TEXT NOT NULL,
    defect_card_id TEXT,
    defect_title TEXT NOT NULL,
    defect_seen_at INTEGER NOT NULL,
    evidence TEXT NOT NULL CHECK (json_valid(evidence)),
    cause_card_id TEXT NOT NULL,
    cause_pr_url TEXT,
    cause_run_id TEXT,
    cause_session_id TEXT,
    cause_agent_id TEXT,
    cause_merged_at INTEGER,
    cause_files TEXT CHECK (cause_files IS NULL OR json_valid(cause_files)),
    cause_features TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(cause_features)),
    matched_by TEXT NOT NULL CHECK (matched_by IN ('revert', 'rollback', 'release_path', 'release_feature', 'release', 'path', 'feature', 'person')),
    confidence TEXT NOT NULL CHECK (confidence IN ('certain', 'high', 'medium', 'low')),
    state TEXT NOT NULL DEFAULT 'unconfirmed' CHECK (state IN ('unconfirmed', 'confirmed', 'removed')),
    decided_by_user_id TEXT,
    decided_at INTEGER,
    proposed_case TEXT CHECK (proposed_case IS NULL OR json_valid(proposed_case)),
    proposed_as TEXT CHECK (proposed_as IS NULL
      OR proposed_as IN ('case', 'pending', 'dismissed', 'comment')),
    created_at INTEGER NOT NULL,
    UNIQUE (project_id, defect_kind, defect_id, cause_card_id)
  );
CREATE TABLE qa_plans (
    id                 TEXT PRIMARY KEY,
    project_id         TEXT NOT NULL,
    title              TEXT NOT NULL,
    goal               TEXT NOT NULL DEFAULT '',
    target_url         TEXT NOT NULL,
    epic_id            TEXT REFERENCES kanban_epics(id) ON DELETE SET NULL,
    card_id            TEXT REFERENCES kanban_cards(id) ON DELETE SET NULL,
    status             TEXT NOT NULL DEFAULT 'new'
                       CHECK (status IN ('new', 'in_progress', 'done')),
    approved_at        TEXT,
    approval_seq       INTEGER NOT NULL DEFAULT 0,
    created_by         TEXT,
    kind               TEXT NOT NULL DEFAULT 'manual'
                       CHECK (kind IN ('manual', 'release_sweep', 'finalize', 'readiness', 'card')),
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    case_state TEXT CHECK (case_state IS NULL OR case_state IN ('drafting', 'draft', 'approved', 'stale', 'not_needed')),
    case_revision INTEGER NOT NULL DEFAULT 0,
    decided_by TEXT CHECK (decided_by IS NULL OR decided_by IN ('user', 'auto')),
    decided_by_user_id TEXT,
    decided_at TEXT,
    stale_at TEXT,
    stale_reason TEXT,
    no_cases_reason TEXT,
    drafting_session_id TEXT,
    draft_error TEXT,
    request_key TEXT
  );
CREATE TABLE qa_cases (
    id         TEXT PRIMARY KEY,
    plan_id    TEXT NOT NULL REFERENCES qa_plans(id) ON DELETE CASCADE,
    position   INTEGER NOT NULL DEFAULT 0,
    title      TEXT NOT NULL,
    steps      TEXT NOT NULL DEFAULT '',
    expected   TEXT NOT NULL DEFAULT '',
    version    INTEGER NOT NULL DEFAULT 1,
    feature_id TEXT,
    covers     TEXT,
    screen_size TEXT NOT NULL DEFAULT 'desktop',
    origin TEXT CHECK (origin IS NULL OR origin IN ('approved', 'diff')),
    escaped_defect_id TEXT,
    missing_data TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE TABLE qa_runs (
    id          TEXT PRIMARY KEY,
    plan_id     TEXT NOT NULL REFERENCES qa_plans(id) ON DELETE CASCADE,
    iteration   INTEGER NOT NULL CHECK (iteration >= 1),
    scope       TEXT NOT NULL DEFAULT 'full' CHECK (scope IN ('full', 'failed_only')),
    status      TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'passed', 'failed', 'cancelled')),
    session_id  TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    approval_seq INTEGER NOT NULL,
    case_ids    TEXT CHECK (case_ids IS NULL OR json_valid(case_ids)),
    finalize_environment_id TEXT,
    head_sha    TEXT,
    agent_error TEXT,
    predates_video INTEGER NOT NULL DEFAULT 0 CHECK (predates_video IN (0, 1)),
    started_by  TEXT,
    started_at  TEXT,
    finished_at TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (plan_id, iteration)
  );
CREATE TABLE qa_results (
    id                      TEXT PRIMARY KEY,
    run_id                  TEXT NOT NULL REFERENCES qa_runs(id) ON DELETE CASCADE,
    case_id                 TEXT NOT NULL REFERENCES qa_cases(id) ON DELETE CASCADE,
    case_version            INTEGER NOT NULL,
    verdict                 TEXT NOT NULL CHECK (verdict IN ('pass', 'fail', 'needs_change', 'blocked')),
    actual                  TEXT NOT NULL DEFAULT '',
    notes                   TEXT NOT NULL DEFAULT '',
    screenshot_artifact_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(screenshot_artifact_ids)),
    finding_card_id         TEXT REFERENCES kanban_cards(id) ON DELETE SET NULL,
    evidence                TEXT CHECK (evidence IS NULL OR json_valid(evidence)),
    missing_data            TEXT,
    login_block             TEXT CHECK (login_block IS NULL OR json_valid(login_block)),
    created_at              TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at              TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (run_id, case_id)
  );
CREATE TABLE qa_environments (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name       TEXT NOT NULL,
    notes      TEXT NOT NULL DEFAULT '',
    accounts   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(accounts)),
    purpose    TEXT NOT NULL DEFAULT 'deployed'
               CHECK (purpose IN ('deployed', 'finalize')),
    position   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE TABLE finalize_qa_plans (
    family_run_id       TEXT PRIMARY KEY,
    project_id          TEXT NOT NULL,
    session_id          TEXT,
    status              TEXT NOT NULL
                        CHECK (status IN ('drafting', 'plan', 'nothing_to_test', 'failed')),
    source              TEXT CHECK (source IS NULL OR source IN ('card_plan', 'agent', 'rule')),
    plan_id             TEXT REFERENCES qa_plans(id) ON DELETE SET NULL,
    omitted_cases       INTEGER NOT NULL DEFAULT 0,
    reason              TEXT,
    head_sha            TEXT NOT NULL,
    diff_fingerprint    TEXT,
    drafting_session_id TEXT,
    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE TABLE qa_old_data_removal (
    key         TEXT PRIMARY KEY CHECK (key = 'done'),
    removed_at  TEXT NOT NULL DEFAULT (datetime('now')),
    export_file TEXT,
    plans       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(plans))
  );
CREATE TABLE finalize_qa_rounds (
    run_id      TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    project_id  TEXT NOT NULL,
    change_name TEXT,
    progress    TEXT NOT NULL CHECK (json_valid(progress)),
    PRIMARY KEY (run_id, recorded_at)
  );
CREATE TABLE finalize_qa_misses (
    family_run_id     TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL,
    note              TEXT NOT NULL DEFAULT '',
    marked_by_user_id TEXT,
    marked_at         INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'person' CHECK (source IN ('person', 'escaped_defect')),
    feature_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(feature_ids)),
    files TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(files))
  );
CREATE TABLE session_case_gates (
    session_id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('holding', 'released', 'dropped', 'passed')),
    held_message_id TEXT,
    held_flags TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    asked TEXT,
    waived_key TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
CREATE TABLE deployment_env_runtime_config (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    -- Environment name; matches a key in the project's deploy.yaml environments
    -- map WHILE that environment is declared. A row whose environment was
    -- removed from deploy.yaml is retained and resolves as inactive.
    environment_name TEXT NOT NULL,
    -- Operator on/off switch for this environment's automation. 1 = enabled
    -- (default). A disabled environment is retained (a pause, not a delete) and
    -- resolves as not deployable.
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    -- Free-form JSON stash for forward-compat.
    meta TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (project_id, environment_name)
  );
CREATE TABLE deployment_env_secrets (
    id                TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL,
    environment_name  TEXT NOT NULL,
    key               TEXT NOT NULL,
    -- iv:tag:ciphertext (base64 triple) produced by encryptSecret().
    value_ciphertext  TEXT NOT NULL,
    value_iv          TEXT NOT NULL,
    value_tag         TEXT NOT NULL,
    kind              TEXT NOT NULL CHECK(kind IN ('plain','secret')),
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(project_id, environment_name, key)
  );
CREATE TABLE deployment_env_secret_audit (
    id                TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL,
    environment_name  TEXT NOT NULL,
    keys              TEXT NOT NULL,
    action            TEXT NOT NULL CHECK(action IN ('upsert','delete','read')),
    actor_user_id     TEXT,
    deployment_id     TEXT,
    created_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE TABLE deployment_project_settings (
    project_id TEXT PRIMARY KEY,
    -- JSON object in the deploy.yaml "environments:" wire shape.
    environments TEXT NOT NULL,
    -- JSON object in the deploy.yaml "preview:" wire shape; NULL = no PR environments.
    preview TEXT,
    updated_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE TABLE deployment_env_trigger (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    -- Environment name; matches a key in the project's deploy.yaml environments
    -- map WHILE that environment is declared. A trigger whose environment was
    -- removed from deploy.yaml is retained and simply never fires.
    environment_name TEXT NOT NULL,
    -- Git event that fires this trigger.
    event TEXT NOT NULL CHECK(event IN ('push', 'merge')),
    -- Glob matched against the updated branch name (see branchMatchesPattern).
    branch_pattern TEXT NOT NULL,
    -- Operator on/off switch. 1 = enabled (default). A disabled trigger is
    -- retained (a pause, not a delete) and never fires.
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    -- Free-form JSON stash for forward-compat.
    meta TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (project_id, environment_name, event, branch_pattern)
  );
CREATE TABLE production_merge_triggers (
    project_id TEXT PRIMARY KEY,
    trigger_id TEXT NOT NULL,
    branch     TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
CREATE TABLE deployment_env_schedule (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    -- Environment name; matches a key in the project's deploy.yaml environments
    -- map WHILE that environment is declared. A schedule whose environment was
    -- removed from deploy.yaml is retained and simply never fires.
    environment_name TEXT NOT NULL,
    -- Git ref (branch / tag / sha) the schedule deploys.
    ref TEXT NOT NULL,
    -- node-cron expression (validated at the write boundary).
    cron TEXT NOT NULL,
    -- Optional IANA timezone used to interpret the cron expression. NULL falls
    -- back to the server scheduler timezone (matches crons/heartbeats).
    timezone TEXT,
    -- Identity the scheduled run spawns under. NULL = system-owned / legacy.
    owner_user_id TEXT,
    -- Operator on/off switch. 1 = enabled (default). A disabled schedule is
    -- retained (a pause, not a delete) and never fires.
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    -- Free-form JSON stash for forward-compat.
    meta TEXT,
    handled_through_ms INTEGER,
    last_slot_ms INTEGER,
    last_slot_status TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (project_id, environment_name, ref, cron)
  );
CREATE TABLE deployment_env_notification_routing (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    -- Environment name; matches a key in the project's deploy.yaml environments
    -- map WHILE that environment is declared. A row whose environment was
    -- removed from deploy.yaml is retained and simply never consulted.
    environment_name TEXT NOT NULL,
    -- Whether the ticket_release (reporter) notification fires for a successful
    -- deployment to this environment.
    ticket_release_enabled INTEGER NOT NULL DEFAULT 0 CHECK(ticket_release_enabled IN (0, 1)),
    -- Whether the release_digest notification fires for a successful deployment
    -- to this environment.
    release_digest_enabled INTEGER NOT NULL DEFAULT 0 CHECK(release_digest_enabled IN (0, 1)),
    -- Free-form JSON stash for forward-compat.
    meta TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (project_id, environment_name)
  );
CREATE TABLE deployment_env_release_gate (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    -- Environment name; matches a key in the project's deploy.yaml environments
    -- map WHILE that environment is declared. A gate whose environment was
    -- removed from deploy.yaml is retained and simply never fires.
    environment_name TEXT NOT NULL,
    -- Git ref (branch / tag / sha) the gate deploys when it fires. Defaults to
    -- 'main' at the write boundary unless the operator overrides it.
    ref TEXT NOT NULL,
    -- JSON array of session ids that must be merged before the gate fires.
    session_ids TEXT NOT NULL DEFAULT '[]',
    -- JSON array of epic ids that must be done before the gate fires.
    epic_ids TEXT NOT NULL DEFAULT '[]',
    -- Identity the fired deployment spawns under. NULL = system-owned / legacy.
    owner_user_id TEXT,
    -- Lifecycle: armed (waiting on its conditions), fired (released — the
    -- deployment was enqueued), failed (the enqueue threw). A fired/failed gate
    -- is terminal and never re-evaluated.
    status TEXT NOT NULL DEFAULT 'armed' CHECK(status IN ('armed', 'fired', 'failed')),
    -- Operator on/off switch. 1 = enabled (default). A disabled gate is retained
    -- (a pause, not a delete) and never fires while paused.
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    -- Set when the gate fires: the deployment row it enqueued.
    fired_deployment_id TEXT,
    -- Set when the gate's fire attempt failed: the enqueue error message.
    last_error TEXT,
    -- Timestamp the gate reached a terminal (fired/failed) status.
    resolved_at TEXT,
    -- Free-form JSON stash for forward-compat.
    meta TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE INDEX idx_sessions_agent ON sessions(agent_id);
CREATE INDEX idx_messages_session ON messages(session_id);
CREATE INDEX idx_session_agents_session ON session_agents(session_id);
CREATE INDEX idx_cron_logs_cron ON cron_logs(cron_id);
CREATE INDEX idx_cron_logs_timestamp ON cron_logs(timestamp);
CREATE INDEX idx_heartbeat_agent ON heartbeat_logs(agent_id);
CREATE INDEX idx_heartbeat_timestamp ON heartbeat_logs(timestamp);
CREATE INDEX idx_slack_agent ON slack_messages(agent_id);
CREATE INDEX idx_slack_timestamp ON slack_messages(timestamp);
CREATE INDEX idx_session_events_parent
      ON session_events(parent_kind, parent_id, seq);
CREATE INDEX idx_session_progress_session
      ON session_progress(session_id, started_at ASC);
CREATE INDEX idx_session_credential_requests_session
      ON session_credential_requests(session_id, updated_at);
CREATE INDEX idx_google_chat_message_links_space
      ON google_chat_message_links(space_name, created_at);
CREATE INDEX idx_google_chat_message_links_session
      ON google_chat_message_links(session_id);
CREATE INDEX idx_google_chat_session_posts_session
      ON google_chat_session_posts(session_id, space_name, created_at);
CREATE INDEX idx_google_chat_unread_messages_space
      ON google_chat_unread_messages(user_id, space_name);
CREATE INDEX idx_google_chat_subscription_owners_user
      ON google_chat_subscription_owners(user_id);
CREATE INDEX idx_google_chat_unrouted_events_name
      ON google_chat_unrouted_events(subscription_name, id);
CREATE INDEX idx_hub_channels_owner ON hub_channels(owner_user_id);
CREATE UNIQUE INDEX idx_hub_channels_session ON hub_channels(session_id);
CREATE UNIQUE INDEX idx_hub_channels_main
      ON hub_channels(owner_user_id) WHERE is_main = 1;
CREATE INDEX idx_hub_relay_sessions_channel ON hub_relay_sessions(channel_id);
CREATE INDEX idx_hub_relay_reports_channel ON hub_relay_reports(channel_id, id);
CREATE INDEX idx_artifacts_session
      ON artifacts(session_id, created_at DESC);
CREATE INDEX idx_verification_evidence_session
      ON verification_evidence(session_id, created_at DESC);
CREATE INDEX idx_session_replays_project
      ON session_replays(project_id, created_at DESC);
CREATE INDEX idx_session_replays_ticket
      ON session_replays(support_ticket_id);
CREATE INDEX idx_project_rum_clients_project
      ON project_rum_clients(project_id, created_at DESC);
CREATE INDEX idx_project_rum_clients_prefix
      ON project_rum_clients(prefix);
CREATE INDEX idx_replay_playlists_project
      ON replay_playlists(project_id, created_at DESC);
CREATE INDEX idx_replay_playlist_items_playlist
      ON replay_playlist_items(playlist_id, position, added_at);
CREATE INDEX idx_replay_playlist_items_replay
      ON replay_playlist_items(replay_id);
CREATE INDEX idx_delegations_session ON delegations(session_id);
CREATE INDEX idx_delegations_parent ON delegations(parent_message_id);
CREATE INDEX idx_handoffs_from_session ON handoffs(from_session_id);
CREATE INDEX idx_handoffs_to_session ON handoffs(to_session_id);
CREATE INDEX idx_skill_invocations_session ON skill_invocations(session_id);
CREATE INDEX idx_background_tasks_status ON background_tasks(status, created_at DESC);
CREATE INDEX idx_message_queue_session ON message_queue(session_id, position ASC);
CREATE INDEX idx_checkpoints_session ON checkpoints(session_id, created_at ASC);
CREATE UNIQUE INDEX idx_checkpoints_uuid ON checkpoints(uuid);
CREATE INDEX idx_kanban_boards_project ON kanban_boards(project_id);
CREATE INDEX idx_kanban_columns_board ON kanban_columns(board_id);
CREATE INDEX idx_kanban_cards_column ON kanban_cards(column_id);
CREATE INDEX idx_kanban_cards_board ON kanban_cards(board_id);
CREATE INDEX idx_kanban_cards_column_position
      ON kanban_cards(column_id, position, id);
CREATE INDEX idx_kanban_comments_card ON kanban_card_comments(card_id);
CREATE INDEX idx_kanban_epics_board ON kanban_epics(board_id);
CREATE INDEX idx_kanban_card_blockers_card
      ON kanban_card_blockers(card_id);
CREATE INDEX idx_kanban_card_blockers_blocked_by
      ON kanban_card_blockers(blocked_by_card_id);
CREATE INDEX idx_skill_registry_category ON skill_registry(category);
CREATE INDEX idx_notes_project ON notes(project_id);
CREATE INDEX idx_support_tickets_project ON support_tickets(project_id);
CREATE INDEX idx_support_tickets_status
      ON support_tickets(project_id, status);
CREATE INDEX idx_support_ticket_votes_ticket
      ON support_ticket_votes(support_ticket_id);
CREATE INDEX idx_support_ticket_comments_ticket
      ON support_ticket_comments(support_ticket_id);
CREATE INDEX idx_support_ticket_attachments_ticket
      ON support_ticket_attachments(support_ticket_id);
CREATE INDEX idx_support_ticket_card_links_card
      ON support_ticket_card_links(card_id);
CREATE INDEX idx_wiki_project ON wiki_pages(project_id);
CREATE INDEX idx_wiki_category ON wiki_pages(project_id, category);
CREATE INDEX idx_wiki_files_project ON wiki_files(project_id, folder);
CREATE INDEX idx_note_processings_project ON note_processings(project_id);
CREATE INDEX idx_note_processings_date ON note_processings(project_id, note_date);
CREATE INDEX idx_escalations_project ON escalations(project_id);
CREATE INDEX idx_escalations_type ON escalations(project_id, type);
CREATE INDEX idx_escalations_ack ON escalations(acknowledged);
CREATE INDEX idx_ios_builds_project ON ios_builds(project_id);
CREATE INDEX idx_ios_builds_pr ON ios_builds(project_id, pr_number);
CREATE INDEX idx_ios_builds_status ON ios_builds(status);
CREATE INDEX idx_ios_build_artifacts_build ON ios_build_artifacts(build_id);
CREATE INDEX finalize_runs_card ON finalize_runs(card_id, started_at DESC);
CREATE INDEX finalize_runs_session ON finalize_runs(session_id);
CREATE INDEX idx_finalize_runs_project_started
      ON finalize_runs(project_id, started_at);
CREATE INDEX idx_finalize_runs_unsettled ON finalize_runs(started_at DESC, id DESC)
      WHERE status NOT IN ('pushed', 'succeeded', 'failed', 'timed_out', 'infra_error', 'cancelled', 'stalled_no_response', 'disputed');
CREATE INDEX reviewer_threads_run
      ON reviewer_threads(run_id, file_path, line_start);
CREATE INDEX finalize_review_rounds_project
      ON finalize_review_rounds(project_id, created_at DESC);
CREATE INDEX finalize_review_findings_run
      ON finalize_review_findings(run_id, round);
CREATE INDEX finalize_review_findings_fingerprint
      ON finalize_review_findings(project_id, fingerprint);
CREATE INDEX finalize_review_findings_file_category
      ON finalize_review_findings(project_id, file_path, category);
CREATE INDEX finalize_finding_replies_run
      ON finalize_finding_replies(run_id, finding_id, created_at);
CREATE INDEX finalize_run_steps_run
      ON finalize_run_steps(run_id, step_index);
CREATE INDEX tool_errors_project_time ON tool_errors(project_id, observed_at);
CREATE INDEX tool_errors_tool_time ON tool_errors(tool, observed_at);
CREATE INDEX tool_errors_severity_time ON tool_errors(severity, observed_at);
CREATE INDEX tool_errors_session_time ON tool_errors(session_id, observed_at);
CREATE INDEX tool_errors_agent_time ON tool_errors(agent_id, observed_at);
CREATE INDEX idx_finalize_metrics_project_time
    ON finalize_metrics(project_id, observed_at);
CREATE INDEX idx_finalize_metrics_project_metric_time
    ON finalize_metrics(project_id, metric_name, observed_at);
CREATE INDEX idx_finalize_metrics_run
    ON finalize_metrics(run_id) WHERE run_id IS NOT NULL;
CREATE INDEX idx_model_spend_project
    ON model_spend_turns(project_id, recorded_at);
CREATE INDEX idx_model_spend_epic
    ON model_spend_turns(epic_id, recorded_at) WHERE epic_id IS NOT NULL;
CREATE INDEX idx_model_spend_session
    ON model_spend_turns(session_id);
CREATE TRIGGER finalize_outcome_follow_run
      AFTER UPDATE OF status, failure_reason, reviewer_verdict ON finalize_runs
      WHEN NEW.ended_at IS NOT NULL
      BEGIN
        UPDATE finalize_metrics
           SET final_status = NEW.status,
               labels = json_set(labels, '$.status', NEW.status),
               failure_reason = NEW.failure_reason,
               reviewer_verdict = NEW.reviewer_verdict
         WHERE run_id = NEW.id AND metric_name = 'finalize_run_completed'
           AND final_status IS NOT NULL;
      END;
CREATE INDEX idx_reflector_runs_project_created ON reflector_runs(project_id, created_at);
CREATE INDEX idx_skill_eval_runs_skill
  ON skill_eval_runs(project_id, skill_id, kind, created_at);
CREATE INDEX idx_skill_eval_runs_candidate
  ON skill_eval_runs(candidate_for);
CREATE INDEX idx_lesson_eval_requests_project
  ON lesson_eval_requests(project_id, created_at);
CREATE INDEX on_demand_reviews_session
    ON on_demand_reviews(session_id, started_at DESC);
CREATE INDEX on_demand_review_findings_review
    ON on_demand_review_findings(review_id, position);
CREATE UNIQUE INDEX idx_finalize_parity_commit
    ON finalize_github_parity(project_id, commit_sha);
CREATE INDEX idx_finalize_parity_project_time
    ON finalize_github_parity(project_id, observed_at);
CREATE INDEX idx_finalize_parity_class
    ON finalize_github_parity(project_id, divergence_class);
CREATE UNIQUE INDEX idx_finalize_server_ci_scope
    ON finalize_server_ci(project_id, IFNULL(owner_user_id, ''));
CREATE UNIQUE INDEX idx_security_findings_key
    ON security_findings(project_id, advisory_id, package_name, package_version, manifest_path);
CREATE INDEX idx_security_findings_project
    ON security_findings(project_id, status);
CREATE UNIQUE INDEX idx_security_suppressions_key
    ON security_suppressions(project_id, advisory_id, package_name);
CREATE UNIQUE INDEX idx_security_scan_findings_key
    ON security_scan_findings(project_id, scanner, rule_id, fingerprint);
CREATE INDEX idx_security_scan_findings_project
    ON security_scan_findings(project_id, status, category);
CREATE INDEX idx_security_scan_runs_project
    ON security_scan_runs(project_id, scanner, finished_at);
CREATE UNIQUE INDEX idx_hub_chat_channels_dm_key
    ON hub_chat_channels(org_id, dm_key) WHERE dm_key IS NOT NULL;
CREATE INDEX idx_hub_chat_channels_org_kind
    ON hub_chat_channels(org_id, kind);
CREATE INDEX idx_hub_chat_members_user
    ON hub_chat_members(user_id);
CREATE UNIQUE INDEX idx_hub_chat_messages_channel_seq
    ON hub_chat_messages(channel_id, seq);
CREATE UNIQUE INDEX idx_hub_chat_refs_unique
    ON hub_chat_refs(message_id, kind, target_id, IFNULL(project_id, ''));
CREATE INDEX idx_hub_chat_refs_target
    ON hub_chat_refs(kind, target_id);
CREATE INDEX idx_hub_chat_agent_turns_session
    ON hub_chat_agent_turns(session_id);
CREATE INDEX idx_hub_chat_agent_turns_channel
    ON hub_chat_agent_turns(channel_id);
CREATE INDEX idx_project_chat_triggers_project_event
    ON project_chat_triggers(project_id, event);
CREATE INDEX idx_project_chat_trigger_posts_created
    ON project_chat_trigger_posts(created_at);
CREATE INDEX idx_hub_chat_digests_channel
    ON hub_chat_digests(channel_id, created_at);
CREATE INDEX idx_hub_chat_pins_channel
    ON hub_chat_pins(channel_id, pinned_at);
CREATE INDEX idx_hub_chat_channels_session
    ON hub_chat_channels(session_id) WHERE session_id IS NOT NULL;
CREATE TRIGGER hub_chat_messages_fts_ai AFTER INSERT ON hub_chat_messages BEGIN
    INSERT INTO hub_chat_messages_fts(rowid, body) VALUES (new.rowid, new.body);
  END;
CREATE TRIGGER hub_chat_messages_fts_ad AFTER DELETE ON hub_chat_messages BEGIN
    INSERT INTO hub_chat_messages_fts(hub_chat_messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  END;
CREATE TRIGGER hub_chat_messages_fts_au AFTER UPDATE OF body ON hub_chat_messages BEGIN
    INSERT INTO hub_chat_messages_fts(hub_chat_messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
    INSERT INTO hub_chat_messages_fts(rowid, body) VALUES (new.rowid, new.body);
  END;
CREATE INDEX pull_requests_project
      ON pull_requests(project_id, status, updated_at DESC);
CREATE INDEX pull_requests_head
      ON pull_requests(project_id, head_branch);
CREATE INDEX pull_request_reviews_pr
      ON pull_request_reviews(project_id, pr_number, created_at ASC);
CREATE INDEX pull_request_comments_pr
      ON pull_request_comments(project_id, pr_number, file_path, line);
CREATE INDEX idx_pull_requests_auto_merge_at ON pull_requests(auto_merge_at) WHERE auto_merge_at IS NOT NULL;
CREATE INDEX finalize_run_jobs_run
      ON finalize_run_jobs(run_id, job_id);
CREATE INDEX finalize_run_job_attempts_run
      ON finalize_run_job_attempts(run_id);
CREATE INDEX finalize_test_history_instance
      ON finalize_test_history(project_id, job_id, matrix_key, recorded_at DESC);
CREATE INDEX finalize_quarantine_project
      ON finalize_quarantine(project_id);
CREATE INDEX default_branch_breakages_open
      ON default_branch_breakages(project_id, status);
CREATE INDEX idx_crons_owner ON crons(owner_user_id);
CREATE INDEX idx_crons_shared ON crons(shared);
CREATE UNIQUE INDEX ux_routine_runs_cron ON routine_runs(cron_id);
CREATE INDEX idx_support_tickets_unread ON support_tickets(project_id, read_at);
CREATE TRIGGER kanban_card_assign_short_id
  AFTER INSERT ON kanban_cards
  FOR EACH ROW WHEN NEW.short_id IS NULL
  BEGIN
    UPDATE kanban_boards SET card_seq = card_seq + 1 WHERE id = NEW.board_id;
    UPDATE kanban_cards
       SET short_id = (SELECT card_seq FROM kanban_boards WHERE id = NEW.board_id)
     WHERE id = NEW.id;
  END;
CREATE TRIGGER kanban_cards_set_completed_at_on_move
  AFTER UPDATE OF column_id ON kanban_cards
  FOR EACH ROW
  BEGIN
    UPDATE kanban_cards
       SET completed_at = CASE
         WHEN EXISTS (
           SELECT 1 FROM kanban_columns
            WHERE id = NEW.column_id AND lower(name) LIKE '%done%'
         )
         THEN COALESCE(NEW.completed_at, datetime('now'))
         ELSE NULL
       END
     WHERE id = NEW.id;
  END;
CREATE TRIGGER kanban_cards_set_completed_at_on_insert
  AFTER INSERT ON kanban_cards
  FOR EACH ROW WHEN NEW.completed_at IS NULL AND EXISTS (
    SELECT 1 FROM kanban_columns
     WHERE id = NEW.column_id AND lower(name) LIKE '%done%'
  )
  BEGIN
    UPDATE kanban_cards SET completed_at = datetime('now') WHERE id = NEW.id;
  END;
CREATE TRIGGER kanban_epics_set_completed_at_on_state
  AFTER UPDATE OF state ON kanban_epics
  FOR EACH ROW
  BEGIN
    UPDATE kanban_epics
       SET completed_at = CASE
         WHEN NEW.state = 'done' THEN COALESCE(NEW.completed_at, datetime('now'))
         ELSE NULL
       END
     WHERE id = NEW.id;
  END;
CREATE TRIGGER kanban_epics_set_completed_at_on_insert
  AFTER INSERT ON kanban_epics
  FOR EACH ROW WHEN NEW.completed_at IS NULL AND NEW.state = 'done'
  BEGIN
    UPDATE kanban_epics SET completed_at = datetime('now') WHERE id = NEW.id;
  END;
CREATE TRIGGER support_tickets_set_resolved_at_on_status
  AFTER UPDATE OF status ON support_tickets
  FOR EACH ROW
  BEGIN
    UPDATE support_tickets
       SET resolved_at = CASE
         WHEN NEW.status IN ('converted', 'closed', 'duplicate', 'wont_do')
           THEN COALESCE(NEW.resolved_at, datetime('now'))
         ELSE NULL
       END
     WHERE id = NEW.id;
  END;
CREATE TRIGGER support_tickets_set_resolved_at_on_insert
  AFTER INSERT ON support_tickets
  FOR EACH ROW WHEN NEW.resolved_at IS NULL AND NEW.status IN ('converted', 'closed', 'duplicate', 'wont_do')
  BEGIN
    UPDATE support_tickets SET resolved_at = datetime('now') WHERE id = NEW.id;
  END;
CREATE INDEX idx_kanban_cards_board_created_at ON kanban_cards(board_id, created_at);
CREATE INDEX idx_kanban_cards_board_completed_at ON kanban_cards(board_id, completed_at);
CREATE INDEX idx_kanban_epics_board_completed_at ON kanban_epics(board_id, completed_at);
CREATE INDEX idx_support_tickets_project_resolved_at ON support_tickets(project_id, resolved_at);
CREATE INDEX idx_pull_requests_project_status_merged_at ON pull_requests(project_id, status, merged_at);
CREATE INDEX idx_messages_session_created_at ON messages(session_id, created_at);
CREATE INDEX idx_sessions_live ON sessions(deleted_at, updated_at DESC);
CREATE INDEX idx_sessions_stale_pr ON sessions(updated_at)
         WHERE changes_ready IS NOT NULL AND stale_pr_notified_at IS NULL;
CREATE INDEX idx_sessions_cron ON sessions(cron_id, updated_at DESC)
         WHERE cron_id IS NOT NULL;
CREATE INDEX idx_sessions_owner ON sessions(owner_user_id);
CREATE INDEX idx_kanban_cards_support_ticket ON kanban_cards(support_ticket_id);
CREATE INDEX idx_kanban_cards_customer_report ON kanban_cards(customer_report_id);
CREATE INDEX idx_kanban_cards_source ON kanban_cards(source_type, source_id);
CREATE INDEX idx_epic_manager_offers_epic ON epic_manager_offers(epic_id);
CREATE INDEX idx_project_goal_edits_project
      ON project_goal_edits(project_id);
CREATE INDEX idx_epic_manager_wake_queue_epic
      ON epic_manager_wake_queue(epic_id, id);
CREATE INDEX idx_finalize_dispute_rulings_session
      ON finalize_dispute_rulings(session_id, id);
CREATE INDEX idx_epic_manager_holds_epic
      ON epic_manager_holds(epic_id, session_id);
CREATE INDEX idx_epic_manager_holds_session
      ON epic_manager_holds(session_id);
CREATE INDEX idx_epic_manager_card_columns_epic
      ON epic_manager_card_columns(epic_id);
CREATE TRIGGER trg_epic_manager_release_stall
    AFTER UPDATE OF column_id, phase_id, labels, title, description, priority ON kanban_cards
    WHEN OLD.column_id IS NOT NEW.column_id
      OR OLD.phase_id IS NOT NEW.phase_id
      OR OLD.labels IS NOT NEW.labels
      OR OLD.title IS NOT NEW.title
      OR OLD.description IS NOT NEW.description
      OR OLD.priority IS NOT NEW.priority
    BEGIN
      UPDATE epic_manager_offers
         SET stalled_at = NULL, attempts = 0, offer_count = 0
       WHERE card_id = NEW.id AND stalled_at IS NOT NULL;
    END;
CREATE INDEX idx_kanban_card_templates_board ON kanban_card_templates(board_id);
CREATE INDEX idx_kanban_cards_session ON kanban_cards(session_id);
CREATE INDEX idx_kanban_cards_epic ON kanban_cards(epic_id);
CREATE INDEX idx_kanban_cards_phase ON kanban_cards(phase_id);
CREATE INDEX idx_kanban_cards_board_title_ci ON kanban_cards(board_id, kanban_title_norm(title));
CREATE TRIGGER trg_kanban_cards_labels_ai
    AFTER INSERT ON kanban_cards
    BEGIN
      UPDATE kanban_boards SET label_facets_dirty = 1 WHERE id = NEW.board_id;
    END;
CREATE TRIGGER trg_kanban_cards_labels_ad
    AFTER DELETE ON kanban_cards
    BEGIN
      UPDATE kanban_boards SET label_facets_dirty = 1 WHERE id = OLD.board_id;
    END;
CREATE TRIGGER trg_kanban_cards_labels_au
    AFTER UPDATE OF labels, board_id ON kanban_cards
    BEGIN
      UPDATE kanban_boards SET label_facets_dirty = 1
       WHERE id = NEW.board_id OR id = OLD.board_id;
    END;
CREATE TRIGGER trg_kanban_cards_colcount_ai
    AFTER INSERT ON kanban_cards
    BEGIN
      UPDATE kanban_columns SET card_count = card_count + 1 WHERE id = NEW.column_id;
    END;
CREATE TRIGGER trg_kanban_cards_colcount_ad
    AFTER DELETE ON kanban_cards
    BEGIN
      UPDATE kanban_columns SET card_count = card_count - 1 WHERE id = OLD.column_id;
    END;
CREATE TRIGGER trg_kanban_cards_colcount_au
    AFTER UPDATE OF column_id ON kanban_cards
    WHEN OLD.column_id IS NOT NEW.column_id
    BEGIN
      UPDATE kanban_columns SET card_count = card_count - 1 WHERE id = OLD.column_id;
      UPDATE kanban_columns SET card_count = card_count + 1 WHERE id = NEW.column_id;
    END;
CREATE TRIGGER trg_sessions_mode_change_resets_conversation
    AFTER UPDATE OF session_mode ON sessions
    WHEN COALESCE(OLD.session_mode, 'chat') IS NOT COALESCE(NEW.session_mode, 'chat')
    BEGIN
      UPDATE sessions SET
        engine_session_id = NULL,
        fork_from_engine_session_id = NULL,
        conversation_generation = conversation_generation + 1,
        conversation_reset_pending = CASE
          WHEN OLD.engine_session_id IS NOT NULL
            OR EXISTS (SELECT 1 FROM messages WHERE session_id = NEW.id AND role IN ('user', 'assistant'))
          THEN conversation_reset_pending + 1 ELSE conversation_reset_pending END
      WHERE id = NEW.id;
    END;
CREATE INDEX idx_sessions_sidebar_parent ON sessions(sidebar_parent_id) WHERE sidebar_parent_id IS NOT NULL;
CREATE INDEX idx_sessions_spawned_from ON sessions(spawned_from_session_id) WHERE spawned_from_session_id IS NOT NULL;
CREATE INDEX idx_sessions_worker_card ON sessions(worker_card_id) WHERE worker_card_id IS NOT NULL;
CREATE INDEX idx_session_dispatch_keys_created
      ON session_dispatch_keys(created_at);
CREATE TRIGGER trg_sessions_detach_spawned_au
    AFTER UPDATE OF session_mode, deleted_at, epic_planning ON sessions
    WHEN NEW.deleted_at IS NOT NULL
      OR NOT (
        COALESCE(NEW.session_mode, '') IN ('orchestrate', 'hub')
        OR (COALESCE(NEW.session_mode, '') = 'scoping'
            AND (COALESCE(NEW.epic_planning, 1) = 0 OR NEW.spawned_from_session_id IS NULL))
      )
    BEGIN
      UPDATE sessions SET spawned_from_session_id = NULL
       WHERE spawned_from_session_id = NEW.id;
    END;
CREATE TRIGGER trg_sessions_detach_spawned_ad
    AFTER DELETE ON sessions
    BEGIN
      UPDATE sessions SET spawned_from_session_id = NULL
       WHERE spawned_from_session_id = OLD.id;
    END;
CREATE TRIGGER trg_model_spend_session_epic_au
  AFTER UPDATE OF linked_epic_id, worker_card_id ON sessions
  WHEN NEW.linked_epic_id IS NOT NULL OR NEW.worker_card_id IS NOT NULL
  BEGIN 
  UPDATE model_spend_turns
     SET epic_id = joining.epic_id
    FROM (SELECT ids.id, COALESCE(
  (SELECT id FROM kanban_epics WHERE manager_session_id = ids.id
    ORDER BY updated_at DESC LIMIT 1),
  (SELECT c.epic_id FROM sessions s JOIN kanban_cards c ON c.id = s.worker_card_id
    WHERE s.id = ids.id),
  (SELECT epic_id FROM kanban_cards WHERE session_id = ids.id AND epic_id IS NOT NULL
    ORDER BY updated_at DESC LIMIT 1),
  (SELECT linked_epic_id FROM sessions WHERE id = ids.id)
) AS epic_id
            FROM (SELECT NEW.id AS id) ids
           WHERE NOT EXISTS (SELECT 1 FROM model_spend_turns t
                              WHERE t.session_id = ids.id AND t.epic_id IS NOT NULL)) joining
   WHERE model_spend_turns.session_id = joining.id AND model_spend_turns.epic_id IS NULL; END;
CREATE TRIGGER trg_model_spend_epic_manager_ai
  AFTER INSERT ON kanban_epics WHEN NEW.manager_session_id IS NOT NULL
  BEGIN 
  UPDATE model_spend_turns
     SET epic_id = joining.epic_id
    FROM (SELECT ids.id, COALESCE(
  (SELECT id FROM kanban_epics WHERE manager_session_id = ids.id
    ORDER BY updated_at DESC LIMIT 1),
  (SELECT c.epic_id FROM sessions s JOIN kanban_cards c ON c.id = s.worker_card_id
    WHERE s.id = ids.id),
  (SELECT epic_id FROM kanban_cards WHERE session_id = ids.id AND epic_id IS NOT NULL
    ORDER BY updated_at DESC LIMIT 1),
  (SELECT linked_epic_id FROM sessions WHERE id = ids.id)
) AS epic_id
            FROM (SELECT NEW.manager_session_id AS id) ids
           WHERE NOT EXISTS (SELECT 1 FROM model_spend_turns t
                              WHERE t.session_id = ids.id AND t.epic_id IS NOT NULL)) joining
   WHERE model_spend_turns.session_id = joining.id AND model_spend_turns.epic_id IS NULL; END;
CREATE TRIGGER trg_model_spend_epic_manager_au
  AFTER UPDATE OF manager_session_id ON kanban_epics WHEN NEW.manager_session_id IS NOT NULL
  BEGIN 
  UPDATE model_spend_turns
     SET epic_id = joining.epic_id
    FROM (SELECT ids.id, COALESCE(
  (SELECT id FROM kanban_epics WHERE manager_session_id = ids.id
    ORDER BY updated_at DESC LIMIT 1),
  (SELECT c.epic_id FROM sessions s JOIN kanban_cards c ON c.id = s.worker_card_id
    WHERE s.id = ids.id),
  (SELECT epic_id FROM kanban_cards WHERE session_id = ids.id AND epic_id IS NOT NULL
    ORDER BY updated_at DESC LIMIT 1),
  (SELECT linked_epic_id FROM sessions WHERE id = ids.id)
) AS epic_id
            FROM (SELECT NEW.manager_session_id AS id) ids
           WHERE NOT EXISTS (SELECT 1 FROM model_spend_turns t
                              WHERE t.session_id = ids.id AND t.epic_id IS NOT NULL)) joining
   WHERE model_spend_turns.session_id = joining.id AND model_spend_turns.epic_id IS NULL; END;
CREATE TRIGGER trg_model_spend_card_epic_ai
  AFTER INSERT ON kanban_cards WHEN NEW.epic_id IS NOT NULL AND NEW.session_id IS NOT NULL
  BEGIN 
  UPDATE model_spend_turns
     SET epic_id = joining.epic_id
    FROM (SELECT ids.id, COALESCE(
  (SELECT id FROM kanban_epics WHERE manager_session_id = ids.id
    ORDER BY updated_at DESC LIMIT 1),
  (SELECT c.epic_id FROM sessions s JOIN kanban_cards c ON c.id = s.worker_card_id
    WHERE s.id = ids.id),
  (SELECT epic_id FROM kanban_cards WHERE session_id = ids.id AND epic_id IS NOT NULL
    ORDER BY updated_at DESC LIMIT 1),
  (SELECT linked_epic_id FROM sessions WHERE id = ids.id)
) AS epic_id
            FROM (SELECT NEW.session_id AS id) ids
           WHERE NOT EXISTS (SELECT 1 FROM model_spend_turns t
                              WHERE t.session_id = ids.id AND t.epic_id IS NOT NULL)) joining
   WHERE model_spend_turns.session_id = joining.id AND model_spend_turns.epic_id IS NULL; END;
CREATE TRIGGER trg_model_spend_card_epic_au
  AFTER UPDATE OF epic_id, session_id ON kanban_cards
  WHEN NEW.epic_id IS NOT NULL
    AND (NEW.epic_id IS NOT OLD.epic_id OR NEW.session_id IS NOT OLD.session_id)
  BEGIN 
  UPDATE model_spend_turns
     SET epic_id = joining.epic_id
    FROM (SELECT ids.id, COALESCE(
  (SELECT id FROM kanban_epics WHERE manager_session_id = ids.id
    ORDER BY updated_at DESC LIMIT 1),
  (SELECT c.epic_id FROM sessions s JOIN kanban_cards c ON c.id = s.worker_card_id
    WHERE s.id = ids.id),
  (SELECT epic_id FROM kanban_cards WHERE session_id = ids.id AND epic_id IS NOT NULL
    ORDER BY updated_at DESC LIMIT 1),
  (SELECT linked_epic_id FROM sessions WHERE id = ids.id)
) AS epic_id
            FROM (SELECT NEW.session_id AS id UNION SELECT id FROM sessions WHERE worker_card_id = NEW.id) ids
           WHERE NOT EXISTS (SELECT 1 FROM model_spend_turns t
                              WHERE t.session_id = ids.id AND t.epic_id IS NOT NULL)) joining
   WHERE model_spend_turns.session_id = joining.id AND model_spend_turns.epic_id IS NULL; END;
CREATE TRIGGER trg_messages_hub_channel_unread_ai
    AFTER INSERT ON messages
    WHEN NEW.role = 'assistant'
    BEGIN
      UPDATE hub_channels SET unread_count = unread_count + 1
       WHERE session_id = NEW.session_id;
    END;
CREATE TRIGGER trg_sessions_hub_channel_ad
    AFTER DELETE ON sessions
    BEGIN
      DELETE FROM hub_channels WHERE session_id = OLD.id AND is_main = 0;
    END;
CREATE TRIGGER mm_session_insert AFTER INSERT ON sessions
      BEGIN
        INSERT OR IGNORE INTO machine_mentions
          SELECT 'session', NEW.id, NEW.owner_user_id, COALESCE(NEW.runner_machine_id, ''),
                 COALESCE(NEW.runner_machine_name, '')
           WHERE NEW.owner_user_id IS NOT NULL
             AND (NEW.runner_machine_id IS NOT NULL OR NEW.runner_machine_name IS NOT NULL);
        INSERT OR IGNORE INTO machine_mentions
          SELECT 'epic', c.epic_id, NEW.owner_user_id, COALESCE(NEW.runner_machine_id, ''),
                 COALESCE(NEW.runner_machine_name, '')
            FROM kanban_cards c
           WHERE c.id = NEW.worker_card_id AND c.epic_id IS NOT NULL
             AND NEW.owner_user_id IS NOT NULL
             AND (NEW.runner_machine_id IS NOT NULL OR NEW.runner_machine_name IS NOT NULL);
        INSERT OR IGNORE INTO session_epic_links
          SELECT NEW.id, NEW.linked_epic_id WHERE NEW.linked_epic_id IS NOT NULL;
        INSERT OR IGNORE INTO session_epic_links
          SELECT NEW.id, c.epic_id FROM kanban_cards c
           WHERE c.id = NEW.worker_card_id AND c.epic_id IS NOT NULL;
        UPDATE machine_privacy_version SET v = v + 1;
      END;
CREATE TRIGGER mm_session_update
        AFTER UPDATE OF runner_machine_id, runner_machine_name, owner_user_id, worker_card_id,
          linked_epic_id ON sessions
      BEGIN
        INSERT OR IGNORE INTO machine_mentions
          SELECT 'session', NEW.id, NEW.owner_user_id, COALESCE(NEW.runner_machine_id, ''),
                 COALESCE(NEW.runner_machine_name, '')
           WHERE NEW.owner_user_id IS NOT NULL
             AND (NEW.runner_machine_id IS NOT NULL OR NEW.runner_machine_name IS NOT NULL);
        INSERT OR IGNORE INTO machine_mentions
          SELECT 'epic', c.epic_id, NEW.owner_user_id, COALESCE(NEW.runner_machine_id, ''),
                 COALESCE(NEW.runner_machine_name, '')
            FROM kanban_cards c
           WHERE c.id = NEW.worker_card_id AND c.epic_id IS NOT NULL
             AND NEW.owner_user_id IS NOT NULL
             AND (NEW.runner_machine_id IS NOT NULL OR NEW.runner_machine_name IS NOT NULL);
        INSERT OR IGNORE INTO session_epic_links
          SELECT NEW.id, NEW.linked_epic_id WHERE NEW.linked_epic_id IS NOT NULL;
        INSERT OR IGNORE INTO session_epic_links
          SELECT NEW.id, c.epic_id FROM kanban_cards c
           WHERE c.id = NEW.worker_card_id AND c.epic_id IS NOT NULL;
        UPDATE machine_privacy_version SET v = v + 1;
      END;
CREATE TRIGGER mm_finalize_insert AFTER INSERT ON finalize_runs
        WHEN NEW.session_id IS NOT NULL
          AND (NEW.runner_machine_id IS NOT NULL OR NEW.runner_machine_name IS NOT NULL)
      BEGIN
        INSERT OR IGNORE INTO machine_mentions
          SELECT 'session', NEW.session_id, s.owner_user_id, COALESCE(NEW.runner_machine_id, ''),
                 COALESCE(NEW.runner_machine_name, '')
            FROM sessions s WHERE s.id = NEW.session_id AND s.owner_user_id IS NOT NULL;
        UPDATE machine_privacy_version SET v = v + 1;
      END;
CREATE TRIGGER mm_finalize_update
        AFTER UPDATE OF runner_machine_id, runner_machine_name, session_id ON finalize_runs
        WHEN NEW.session_id IS NOT NULL
          AND (NEW.runner_machine_id IS NOT NULL OR NEW.runner_machine_name IS NOT NULL)
      BEGIN
        INSERT OR IGNORE INTO machine_mentions
          SELECT 'session', NEW.session_id, s.owner_user_id, COALESCE(NEW.runner_machine_id, ''),
                 COALESCE(NEW.runner_machine_name, '')
            FROM sessions s WHERE s.id = NEW.session_id AND s.owner_user_id IS NOT NULL;
        UPDATE machine_privacy_version SET v = v + 1;
      END;
CREATE TRIGGER mm_epic_target
        AFTER UPDATE OF run_target_machine_id, run_target_machine_name, run_target_user_id
        ON kanban_epics
      BEGIN
        INSERT OR IGNORE INTO machine_mentions
          SELECT 'epic', NEW.id, NEW.run_target_user_id, NEW.run_target_machine_id,
                 COALESCE(NEW.run_target_machine_name, '')
           WHERE NEW.run_target_machine_id IS NOT NULL AND NEW.run_target_user_id IS NOT NULL;
        UPDATE machine_privacy_version SET v = v + 1;
      END;
CREATE TRIGGER mm_epic_manager AFTER UPDATE OF manager_session_id ON kanban_epics
      BEGIN
        INSERT OR IGNORE INTO session_epic_links
          SELECT NEW.manager_session_id, NEW.id WHERE NEW.manager_session_id IS NOT NULL;
        UPDATE machine_privacy_version SET v = v + 1;
      END;
CREATE TRIGGER mm_card_wait
        AFTER UPDATE OF machine_wait_user_id, machine_wait_machine_id, machine_wait_machine_name
        ON kanban_cards
      BEGIN
        INSERT OR IGNORE INTO machine_mentions
          SELECT 'epic', NEW.epic_id, NEW.machine_wait_user_id, NEW.machine_wait_machine_id,
                 COALESCE(NEW.machine_wait_machine_name, '')
           WHERE NEW.machine_wait_machine_id IS NOT NULL AND NEW.epic_id IS NOT NULL
             AND NEW.machine_wait_user_id IS NOT NULL;
        UPDATE machine_privacy_version SET v = v + 1;
      END;
CREATE TRIGGER mm_card_epic AFTER UPDATE OF epic_id ON kanban_cards
        WHEN NEW.epic_id IS NOT NULL
      BEGIN
        INSERT OR IGNORE INTO session_epic_links
          SELECT s.id, NEW.epic_id FROM sessions s WHERE s.worker_card_id = NEW.id;
        -- The card brings its machines to the epic it moves into.
        INSERT OR IGNORE INTO machine_mentions
          SELECT 'epic', NEW.epic_id, NEW.machine_wait_user_id, NEW.machine_wait_machine_id,
                 COALESCE(NEW.machine_wait_machine_name, '')
           WHERE NEW.machine_wait_machine_id IS NOT NULL AND NEW.machine_wait_user_id IS NOT NULL;
        INSERT OR IGNORE INTO machine_mentions
          SELECT 'epic', NEW.epic_id, s.owner_user_id, COALESCE(s.runner_machine_id, ''),
                 COALESCE(s.runner_machine_name, '')
            FROM sessions s
           WHERE s.worker_card_id = NEW.id AND s.owner_user_id IS NOT NULL
             AND (s.runner_machine_id IS NOT NULL OR s.runner_machine_name IS NOT NULL);
        UPDATE machine_privacy_version SET v = v + 1;
      END;
CREATE TRIGGER mm_epic_insert AFTER INSERT ON kanban_epics
      BEGIN
        INSERT OR IGNORE INTO machine_mentions
          SELECT 'epic', NEW.id, NEW.run_target_user_id, NEW.run_target_machine_id,
                 COALESCE(NEW.run_target_machine_name, '')
           WHERE NEW.run_target_machine_id IS NOT NULL AND NEW.run_target_user_id IS NOT NULL;
        INSERT OR IGNORE INTO session_epic_links
          SELECT NEW.manager_session_id, NEW.id WHERE NEW.manager_session_id IS NOT NULL;
        UPDATE machine_privacy_version SET v = v + 1;
      END;
CREATE INDEX idx_desktop_runner_cleanups_machine
      ON desktop_runner_cleanups(owner_user_id, machine_id);
CREATE INDEX idx_kanban_spec_items_epic ON kanban_epic_spec_items(epic_id);
CREATE INDEX idx_session_folders_user_agent
    ON session_folders(user_id, agent_id);
CREATE INDEX idx_session_folder_assignments_folder
    ON session_folder_assignments(folder_id);
CREATE INDEX idx_project_group_labels_project
    ON project_group_labels(project_id);
CREATE INDEX idx_review_logs_project ON review_logs(project_id);
CREATE INDEX idx_review_logs_card ON review_logs(card_id);
CREATE INDEX idx_review_logs_pr ON review_logs(pr_url);
CREATE INDEX idx_pr_creation_logs_project ON pr_creation_logs(project_id);
CREATE INDEX idx_pr_creation_logs_card ON pr_creation_logs(card_id);
CREATE INDEX idx_pr_creation_logs_session ON pr_creation_logs(session_id);
CREATE INDEX idx_github_pr_merges_head
    ON github_pr_merges(project_id, head_ref) WHERE head_ref IS NOT NULL;
CREATE INDEX idx_correction_checks_project_created
    ON correction_checks(project_id, created_at);
CREATE INDEX idx_correction_checks_source
    ON correction_checks(source_type, source_id);
CREATE UNIQUE INDEX idx_correction_checks_open_proposal
    ON correction_checks(project_id, trigger_kind, source_id)
    WHERE source_type = 'proposal' AND status IN ('proposed', 'started');
CREATE INDEX idx_correction_checks_card
    ON correction_checks(card_id) WHERE card_id IS NOT NULL;
CREATE INDEX idx_chat_rules_project ON chat_rules(project_id, created_at);
CREATE INDEX idx_chat_rules_session ON chat_rules(session_id);
CREATE INDEX idx_check_proposal_runs_project
    ON check_proposal_runs(project_id, created_at);
CREATE INDEX idx_correction_checks_finding_key
    ON correction_checks(project_id, finding_key) WHERE finding_key IS NOT NULL;
CREATE INDEX finalize_review_findings_thread ON finalize_review_findings(thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX finalize_finding_replies_pending ON finalize_finding_replies(session_id, created_at) WHERE consumed_at IS NULL;
CREATE UNIQUE INDEX idx_pr_creation_logs_project_pr_url
     ON pr_creation_logs(project_id, pr_url);
CREATE UNIQUE INDEX idx_pr_state_repo_pr
      ON pr_state(repo_full_name, pr_number);
CREATE INDEX idx_pr_state_project ON pr_state(project_id);
CREATE INDEX idx_pr_state_check_run ON pr_state(check_run_id);
CREATE INDEX idx_design_messages_design ON design_messages(design_id, created_at);
CREATE INDEX idx_design_projects_design ON design_projects(design_id);
CREATE INDEX idx_provisioning_jobs_project
      ON provisioning_jobs(project_id);
CREATE TRIGGER trg_wiki_pages_keep_version
    AFTER UPDATE OF title, slug, content, category ON wiki_pages
    WHEN OLD.title IS NOT NEW.title OR OLD.slug IS NOT NEW.slug
      OR OLD.content IS NOT NEW.content OR OLD.category IS NOT NEW.category
    BEGIN
      INSERT OR REPLACE INTO wiki_page_versions
        (page_id, version, title, slug, content, category, saved_by, saved_at)
      VALUES (OLD.id, OLD.version, OLD.title, OLD.slug, OLD.content, OLD.category,
              OLD.updated_by, OLD.updated_at);
      UPDATE wiki_pages SET version = OLD.version + 1 WHERE id = NEW.id;
      DELETE FROM wiki_page_versions
      WHERE page_id = OLD.id AND version <= OLD.version - 50;
    END;
CREATE INDEX idx_wiki_embeddings_project ON wiki_embeddings(project_id);
CREATE INDEX idx_code_chunks_project ON code_chunks(project_id);
CREATE INDEX idx_code_chunks_file ON code_chunks(project_id, file_path);
CREATE INDEX idx_workflows_project ON workflows(project_id);
CREATE INDEX idx_workflow_steps_workflow ON workflow_steps(workflow_id);
CREATE INDEX idx_workflow_steps_workflow_order ON workflow_steps(workflow_id, step_order ASC);
CREATE INDEX idx_workflow_runs_workflow ON workflow_runs(workflow_id);
CREATE INDEX idx_workflow_runs_status ON workflow_runs(workflow_id, status);
CREATE INDEX idx_workflow_step_runs_run ON workflow_step_runs(workflow_run_id);
CREATE INDEX idx_workflow_step_runs_step ON workflow_step_runs(workflow_step_id);
CREATE INDEX idx_jobs_claim
    ON jobs(status, run_at, priority ASC, created_at ASC);
CREATE INDEX idx_jobs_reaper
    ON jobs(status, claimed_at);
CREATE INDEX idx_worktree_previews_session ON worktree_previews(session_id);
CREATE INDEX idx_worktree_previews_status  ON worktree_previews(status);
CREATE INDEX idx_worktree_preview_groups_session
    ON worktree_preview_groups(session_id);
CREATE INDEX idx_worktree_preview_groups_status
    ON worktree_preview_groups(status);
CREATE INDEX idx_worktree_preview_processes_group
    ON worktree_preview_processes(group_id);
CREATE INDEX idx_worktree_preview_processes_status
    ON worktree_preview_processes(status);
CREATE UNIQUE INDEX idx_worktree_preview_processes_host_port
    ON worktree_preview_processes(port) WHERE dial_scope = 'host';
CREATE INDEX idx_worktree_preview_secrets_project
    ON worktree_preview_secrets(project_id);
CREATE INDEX idx_worktree_preview_secret_audit_project
    ON worktree_preview_secret_audit(project_id, created_at);
CREATE INDEX idx_pr_environments_project_status
    ON pr_environments(project_id, status);
CREATE INDEX idx_finalize_qa_environments_owed
    ON finalize_qa_environments(created_at) WHERE cleanup != 'done';
CREATE INDEX idx_finalize_qa_environments_session
    ON finalize_qa_environments(session_id);
CREATE UNIQUE INDEX idx_qa_readiness_checks_running
    ON qa_readiness_checks(project_id) WHERE status = 'running';
CREATE INDEX idx_qa_readiness_checks_project
    ON qa_readiness_checks(project_id, created_at DESC);
CREATE INDEX setup_records_session ON setup_records(session_id);
CREATE INDEX product_owner_runs_project
    ON product_owner_runs(project_id, created_at);
CREATE UNIQUE INDEX product_owner_runs_open
    ON product_owner_runs(project_id) WHERE state IN ('planning','starting','waiting');
CREATE INDEX product_owner_runs_session ON product_owner_runs(session_id);
CREATE INDEX outreach_runs_project ON outreach_runs(project_id, created_at);
CREATE UNIQUE INDEX outreach_runs_open
    ON outreach_runs(project_id) WHERE state = 'drafting';
CREATE INDEX outreach_runs_session ON outreach_runs(session_id);
CREATE INDEX outreach_drafts_project ON outreach_drafts(project_id, created_at);
CREATE INDEX outreach_refusals_project ON outreach_refusals(project_id, at);
CREATE INDEX idx_security_finding_work_card
    ON security_finding_work(card_id) WHERE card_id IS NOT NULL;
CREATE INDEX idx_evidence_events_project ON evidence_events(project_id, at);
CREATE TRIGGER evidence_events_never_change
    BEFORE UPDATE ON evidence_events
    BEGIN SELECT RAISE(ABORT, 'evidence is never changed'); END;
CREATE UNIQUE INDEX idx_automatic_work_stops_open
    ON automatic_work_stops(project_id, reason) WHERE ended_at IS NULL;
CREATE INDEX idx_automatic_work_stops_project
    ON automatic_work_stops(project_id, started_at);
CREATE INDEX launch_run_steps_session ON launch_run_steps(session_id);
CREATE INDEX idx_qa_run_videos_live
    ON qa_run_videos(created_at) WHERE expired_at IS NULL;
CREATE INDEX idx_qa_run_video_parts_open
    ON qa_run_video_parts(status) WHERE status IN ('recording','saving','stored');
CREATE INDEX idx_pr_env_share_links_pr
    ON pr_environment_share_links(project_id, pr_number);
CREATE INDEX idx_background_shells_session ON background_shells(session_id);
CREATE INDEX idx_background_shells_status ON background_shells(status);
CREATE INDEX idx_deployments_project_created
    ON deployments(project_id, created_at DESC);
CREATE INDEX idx_deployments_env_created
    ON deployments(project_id, environment, created_at DESC);
CREATE INDEX idx_deployment_steps_deployment
    ON deployment_steps(deployment_id, step_order ASC);
CREATE INDEX idx_deployment_environments_project
    ON deployment_environments(project_id);
CREATE INDEX idx_deployment_approvals_deployment
    ON deployment_approvals(deployment_id, created_at ASC);
CREATE INDEX idx_deployment_release_items_deployment
    ON deployment_release_items(deployment_id, created_at ASC);
CREATE INDEX idx_deployment_release_items_card
    ON deployment_release_items(card_id);
CREATE INDEX idx_deployment_release_items_ticket
    ON deployment_release_items(support_ticket_id);
CREATE INDEX idx_deployment_health_checks_open
    ON deployment_health_checks(started_at) WHERE finished = 0;
CREATE INDEX idx_deployment_health_checks_env
    ON deployment_health_checks(project_id, environment, state);
CREATE TRIGGER deployment_health_checks_one_rollback
    BEFORE UPDATE OF rollback_deployment_id ON deployment_health_checks
    WHEN OLD.rollback_deployment_id IS NOT NULL
      AND NEW.rollback_deployment_id IS NOT OLD.rollback_deployment_id
    BEGIN
      SELECT RAISE(ABORT, 'a failed deployment gets one automatic rollback');
    END;
CREATE INDEX idx_production_releases_open
    ON production_releases(project_id) WHERE finished = 0;
CREATE INDEX idx_production_releases_instance
    ON production_releases(instance_id);
CREATE INDEX idx_release_notification_outbox_project_status
    ON release_notification_outbox(project_id, status, created_at ASC);
CREATE INDEX idx_release_notification_outbox_deployment
    ON release_notification_outbox(deployment_id);
CREATE INDEX idx_release_notification_outbox_ticket
    ON release_notification_outbox(support_ticket_id);
CREATE UNIQUE INDEX idx_signal_cards_current
    ON signal_cards(project_id, source, source_id) WHERE is_current = 1;
CREATE INDEX idx_signal_cards_list
    ON signal_cards(project_id, last_seen_at, id) WHERE is_current = 1;
CREATE INDEX idx_signal_cards_filed ON signal_cards(project_id, filed_at);
CREATE INDEX idx_signal_cards_card ON signal_cards(card_id);
CREATE INDEX idx_signal_cards_previous ON signal_cards(previous_card_id);
CREATE INDEX idx_signal_cards_session ON signal_cards(session_id);
CREATE INDEX idx_signal_cards_pending
    ON signal_cards(project_id, filed_at) WHERE session_pending = 1;
CREATE TRIGGER trg_signal_cards_card_moved
  AFTER UPDATE OF column_id ON kanban_cards
  FOR EACH ROW WHEN NEW.column_id <> OLD.column_id
  BEGIN
    UPDATE signal_cards SET card_moved_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE card_id = NEW.id;
    UPDATE signal_cards SET held_reason = NULL, held_detail = NULL
     WHERE card_id = NEW.id AND held_reason IN ('card_cancelled', 'daily_limit');
  END;
CREATE TRIGGER trg_signal_cards_card_deleted
  BEFORE DELETE ON kanban_cards
  FOR EACH ROW
  BEGIN
    UPDATE signal_cards SET card_moved_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE card_id = OLD.id;
  END;
CREATE INDEX idx_escaped_defects_seen
    ON escaped_defects(project_id, defect_seen_at, id);
CREATE INDEX idx_escaped_defects_cause ON escaped_defects(cause_card_id);
CREATE INDEX idx_escaped_defects_card
    ON escaped_defects(defect_card_id) WHERE defect_card_id IS NOT NULL;
CREATE INDEX idx_qa_plans_project_status ON qa_plans(project_id, status);
CREATE INDEX idx_qa_plans_epic ON qa_plans(epic_id) WHERE epic_id IS NOT NULL;
CREATE INDEX idx_qa_plans_card ON qa_plans(card_id) WHERE card_id IS NOT NULL;
CREATE INDEX idx_qa_cases_plan_position ON qa_cases(plan_id, position, id);
CREATE INDEX idx_qa_runs_session ON qa_runs(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX idx_qa_results_case ON qa_results(case_id);
CREATE INDEX idx_qa_results_finding_card
    ON qa_results(finding_card_id) WHERE finding_card_id IS NOT NULL;
CREATE INDEX idx_qa_environments_project
    ON qa_environments(project_id, position, id);
CREATE INDEX idx_finalize_qa_plans_drafting
    ON finalize_qa_plans(created_at) WHERE status = 'drafting';
CREATE INDEX idx_finalize_runs_qa
    ON finalize_runs(project_id, started_at) WHERE qa_outcome IS NOT NULL;
CREATE INDEX idx_finalize_runs_retry_of
    ON finalize_runs(retry_of_run_id) WHERE retry_of_run_id IS NOT NULL;
CREATE INDEX idx_qa_runs_finalize_environment
    ON qa_runs(finalize_environment_id) WHERE finalize_environment_id IS NOT NULL;
CREATE UNIQUE INDEX idx_qa_plans_card_cases
    ON qa_plans(card_id) WHERE kind = 'card' AND card_id IS NOT NULL;
CREATE INDEX idx_qa_plans_session
    ON qa_plans(session_id) WHERE session_id IS NOT NULL;
CREATE TRIGGER kanban_cards_stale_acceptance_cases
  AFTER UPDATE OF description ON kanban_cards
  FOR EACH ROW WHEN COALESCE(NEW.description, '') <> COALESCE(OLD.description, '')
  BEGIN
    UPDATE qa_plans
       SET case_state = CASE case_state WHEN 'drafting' THEN 'drafting' ELSE 'stale' END,
           stale_reason = 'description_changed',
           stale_at = datetime('now'), approved_at = NULL,
           decided_by = NULL, decided_by_user_id = NULL, decided_at = NULL,
           case_revision = case_revision + (case_state <> 'drafting'),
           updated_at = datetime('now')
     WHERE kind = 'card' AND card_id = NEW.id
       AND (case_state IN ('approved', 'not_needed')
            OR (case_state = 'drafting' AND decided_by IS NOT NULL));
  END;
CREATE TRIGGER kanban_cards_take_acceptance_cases_on_insert
  AFTER INSERT ON kanban_cards
  FOR EACH ROW WHEN NEW.session_id IS NOT NULL
  BEGIN
    DELETE FROM qa_plans
     WHERE kind = 'card' AND card_id = NEW.id AND case_state IS NULL
       AND EXISTS (SELECT 1 FROM qa_plans
                    WHERE kind = 'card' AND card_id IS NULL AND session_id = NEW.session_id
                      AND case_state IS NOT NULL);
    UPDATE qa_plans
       SET card_id = NEW.id
     WHERE id = (SELECT id FROM qa_plans
                  WHERE kind = 'card' AND card_id IS NULL AND session_id = NEW.session_id
                    AND project_id = (SELECT project_id FROM kanban_boards WHERE id = NEW.board_id)
                  ORDER BY updated_at DESC, rowid DESC LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM qa_plans WHERE kind = 'card' AND card_id = NEW.id)
       AND NOT EXISTS (SELECT 1 FROM kanban_cards
                        WHERE session_id = NEW.session_id AND id <> NEW.id);
  END;
CREATE TRIGGER kanban_cards_take_acceptance_cases_on_link
  AFTER UPDATE OF session_id ON kanban_cards
  FOR EACH ROW WHEN NEW.session_id IS NOT NULL
  BEGIN
    DELETE FROM qa_plans
     WHERE kind = 'card' AND card_id = NEW.id AND case_state IS NULL
       AND EXISTS (SELECT 1 FROM qa_plans
                    WHERE kind = 'card' AND card_id IS NULL AND session_id = NEW.session_id
                      AND case_state IS NOT NULL);
    UPDATE qa_plans
       SET card_id = NEW.id
     WHERE id = (SELECT id FROM qa_plans
                  WHERE kind = 'card' AND card_id IS NULL AND session_id = NEW.session_id
                    AND project_id = (SELECT project_id FROM kanban_boards WHERE id = NEW.board_id)
                  ORDER BY updated_at DESC, rowid DESC LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM qa_plans WHERE kind = 'card' AND card_id = NEW.id)
       AND NOT EXISTS (SELECT 1 FROM kanban_cards
                        WHERE session_id = NEW.session_id AND id <> NEW.id);
  END;
CREATE INDEX idx_deployment_env_runtime_config_project
    ON deployment_env_runtime_config(project_id);
CREATE INDEX idx_deployment_env_secrets_env
    ON deployment_env_secrets(project_id, environment_name);
CREATE INDEX idx_deployment_env_secret_audit_env
    ON deployment_env_secret_audit(project_id, environment_name, created_at);
CREATE INDEX idx_deployment_env_trigger_project
    ON deployment_env_trigger(project_id);
CREATE INDEX idx_deployment_env_trigger_event
    ON deployment_env_trigger(project_id, event, enabled);
CREATE INDEX idx_deployment_env_schedule_project
    ON deployment_env_schedule(project_id);
CREATE INDEX idx_deployment_env_schedule_enabled
    ON deployment_env_schedule(enabled);
CREATE INDEX idx_deployment_env_notification_routing_project
    ON deployment_env_notification_routing(project_id);
CREATE INDEX idx_deployment_env_release_gate_project
    ON deployment_env_release_gate(project_id);
CREATE INDEX idx_deployment_env_release_gate_active
    ON deployment_env_release_gate(status, enabled);
CREATE UNIQUE INDEX idx_workflows_webhook_token ON workflows(webhook_path_token)
  WHERE webhook_path_token IS NOT NULL;
