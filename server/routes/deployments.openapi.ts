import cron from 'node-cron';
import { z, registerComponent, registerPath } from '../openapi/registry.js';
import { DEPLOY_HEALTH_STATES } from '../../shared/utils/deployHealth.js';
import { RELEASE_DIGEST_PROMPT_MAX_LENGTH } from '../release-notification-settings.js';
import {
  RELEASE_DIGEST_RESEND_BODY_MAX_LENGTH,
  RELEASE_DIGEST_RESEND_SUBJECT_MAX_LENGTH,
} from '../release-notification-outbox.js';

const DeploymentStatusEnum = z.enum([
  'pending',
  'awaiting_approval',
  'running',
  'success',
  'error',
  'cancelled',
]);

const DeploymentStepStatusEnum = z.enum([
  'pending',
  'running',
  'success',
  'error',
  'skipped',
  'cancelled',
]);

export const TriggerDeploymentRequestSchema = z.object({
  environment: z.string().min(1),
  ref: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  meta: z.unknown().optional(),
});

export const DeploymentListQuerySchema = z.object({
  environment: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export const ApproveDeploymentRequestSchema = z.object({
  note: z.string().max(2000).optional(),
});

export const CancelDeploymentRequestSchema = z.object({
  reason: z.string().max(2000).optional(),
});

export const RollbackDeploymentRequestSchema = z.object({
  sessionId: z.string().min(1).optional(),
  meta: z.unknown().optional(),
});

export const EnvironmentConfigUpdateRequestSchema = z.object({
  enabled: z.boolean(),
});

const DeploySettingsGithubWorkflowSchema = z.object({
  workflow: z.string(),
  ref: z.string(),
  inputs: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  poll_interval_seconds: z.number().int().optional(),
});

const DeploySettingsStepSchema = registerComponent(
  'DeploySettingsStep',
  z.object({
    name: z.string().optional(),
    run: z.string().optional(),
    github_workflow: DeploySettingsGithubWorkflowSchema.optional(),
  }),
);

const DeployHealthSchema = registerComponent(
  'DeployHealthCheck',
  z
    .object({
      url: z.string().openapi({
        description:
          'A path on `origin`, or a full URL. Must be a public address; redirects are not followed.',
        example: '/healthz',
      }),
      status: z.number().int().optional().openapi({
        description: 'The status that counts as healthy. Default 200.',
      }),
      start_timeout_seconds: z.number().int().optional().openapi({
        description:
          'How long the app may keep failing, from 30 to 3600. Default 300. A single failed request never ends the check.',
      }),
      window_seconds: z.number().int().optional().openapi({
        description:
          'How long the app has to stay healthy without a break, from 30 to 3600. Default 300.',
      }),
    })
    .openapi({
      description:
        'Asked after each deploy. A release that fails is replaced by the last verified one (trigger `auto_rollback`). Only in projects created with the self-running option; refused with 400 in any other.',
    }),
);

const HostingSchema = z.enum(['hub']).openapi({
  description:
    'Agent Hub builds and runs this environment on its own hosts (`/api/projects/{projectId}/production`), so it has no steps, runner or timeout. Only in projects created with the self-running option; refused with 400 in any other.',
});
const DeployMigrateSchema = registerComponent(
  'DeployMigrate',
  z
    .object({
      run: z.string().openapi({
        description: 'Shell command, run in the image of the commit and signed in as the app.',
        example: 'npm run db:migrate',
      }),
      service: z.string().optional().openapi({
        description: 'Compose service whose image it runs in. Default: the one visitors reach.',
      }),
      timeout_minutes: z.number().int().optional().openapi({
        description: 'From 1 to 60. Default 10.',
      }),
    })
    .openapi({
      description:
        'Migrates the production database before a commit goes live. A failure stops the deploy. Only in an environment Agent Hub hosts (`hosting: hub`); refused with 400 in any other.',
    }),
);

const DeploySettingsEnvironmentSchema = registerComponent(
  'DeploySettingsEnvironment',
  z.object({
    approval: z.boolean().optional(),
    'runs-on': z.string().optional(),
    timeout_minutes: z.number().int().optional(),
    origin: z.string().nullable().optional(),
    readiness: z.string().nullable().optional(),
    health: DeployHealthSchema.nullable().optional(),
    hosting: HostingSchema.nullable().optional(),
    migrate: DeployMigrateSchema.nullable().optional(),
    steps: z.array(DeploySettingsStepSchema).optional().openapi({
      description: 'At least one, or none at all with `hosting`.',
    }),
  }),
);

const DeploySettingsPreviewSchema = registerComponent(
  'DeploySettingsPreview',
  z.object({
    compose: z.string(),
    service: z.string(),
    port: z.number().int(),
    health: z.string().optional(),
    health_timeout_minutes: z.number().int().optional(),
    steps: z.array(z.object({ name: z.string().optional(), run: z.string() })).optional(),
    secrets: z.array(z.string()).optional(),
  }),
);

export const UpdateDeploySettingsRequestSchema = z.object({
  environments: z.record(z.string(), DeploySettingsEnvironmentSchema),
  preview: DeploySettingsPreviewSchema.nullable().optional(),
});

const DeploySettingsResponseSchema = registerComponent(
  'DeploySettingsResponse',
  z.object({
    projectId: z.string(),
    source: z.enum(['settings', 'repo', 'none']),
    healthAvailable: z.boolean().optional().openapi({
      description:
        'True when environments may have a `health` block: the project was created with the self-running option. Absent otherwise.',
    }),
    environments: z.record(z.string(), DeploySettingsEnvironmentSchema),
    preview: DeploySettingsPreviewSchema.nullable(),
    updatedAt: z.string().nullable(),
    updatedBy: z.string().nullable(),
    repoError: z.string().nullable(),
  }),
);

const DeployTriggerEventEnum = z.enum(['push', 'merge']);
const DEPLOY_TRIGGER_BRANCH_PATTERN_MAX = 200;

const EnvironmentSecretKindEnum = z.enum(['plain', 'secret']);

export const EnvironmentSecretsReplaceRequestSchema = z.object({
  secrets: z
    .array(
      z.object({
        key: z.string(),
        value: z.string(),
        kind: EnvironmentSecretKindEnum.optional(),
      }),
    )
    .max(500),
});

export const CreateDeployTriggerRequestSchema = z.object({
  event: DeployTriggerEventEnum,
  branchPattern: z.string().trim().min(1).max(DEPLOY_TRIGGER_BRANCH_PATTERN_MAX),
  enabled: z.boolean().optional(),
  meta: z.unknown().optional(),
});

export const UpdateDeployTriggerRequestSchema = z
  .object({
    event: DeployTriggerEventEnum.optional(),
    branchPattern: z.string().trim().min(1).max(DEPLOY_TRIGGER_BRANCH_PATTERN_MAX).optional(),
    enabled: z.boolean().optional(),
    meta: z.unknown().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'At least one field is required.',
  });

const DEPLOY_SCHEDULE_REF_MAX = 255;
const DEPLOY_SCHEDULE_CRON_MAX = 200;

const cronExpression = z
  .string()
  .trim()
  .min(1)
  .max(DEPLOY_SCHEDULE_CRON_MAX)
  .refine((s) => cron.validate(s), { message: 'cron must be a valid cron expression' });

const ianaTimezone = z
  .string()
  .trim()
  .min(1)
  .refine(
    (s) => {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: s });
        return true;
      } catch {
        return false;
      }
    },
    { message: 'timezone must be a valid IANA timezone' },
  );

export const CreateDeployScheduleRequestSchema = z.object({
  ref: z.string().trim().min(1).max(DEPLOY_SCHEDULE_REF_MAX),
  cron: cronExpression,
  timezone: ianaTimezone.nullable().optional(),
  enabled: z.boolean().optional(),
  meta: z.unknown().optional(),
});

export const UpdateDeployScheduleRequestSchema = z
  .object({
    ref: z.string().trim().min(1).max(DEPLOY_SCHEDULE_REF_MAX).optional(),
    cron: cronExpression.optional(),
    timezone: ianaTimezone.nullable().optional(),
    enabled: z.boolean().optional(),
    meta: z.unknown().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'At least one field is required.',
  });

export const NotificationRoutingUpdateRequestSchema = z
  .object({
    ticketReleaseEnabled: z.boolean().optional(),
    releaseDigestEnabled: z.boolean().optional(),
    meta: z.unknown().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'At least one field is required.',
  });

const RELEASE_GATE_REF_MAX = 255;
const RELEASE_GATE_MAX_SELECTIONS = 100;
const releaseGateIdList = z.array(z.string().trim().min(1)).max(RELEASE_GATE_MAX_SELECTIONS);

export const CreateDeployReleaseGateRequestSchema = z.object({
  ref: z.string().trim().min(1).max(RELEASE_GATE_REF_MAX).nullable().optional(),
  sessionIds: releaseGateIdList.optional(),
  epicIds: releaseGateIdList.optional(),
  enabled: z.boolean().optional(),
  meta: z.unknown().optional(),
});

export const UpdateDeployReleaseGateRequestSchema = z
  .object({
    ref: z.string().trim().min(1).max(RELEASE_GATE_REF_MAX).nullable().optional(),
    sessionIds: releaseGateIdList.optional(),
    epicIds: releaseGateIdList.optional(),
    enabled: z.boolean().optional(),
    meta: z.unknown().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'At least one field is required.',
  });

export const AdjustDeploymentReleaseItemRequestSchema = z.object({
  inclusionStatus: z.enum(['included', 'excluded']),
  reason: z.string().trim().min(1).max(2000),
  supportTicketId: z.string().min(1).nullable().optional(),
});

export const GenerateReleaseDigestRequestSchema = z.object({
  releaseDigestPrompt: z
    .string()
    .trim()
    .min(1)
    .max(RELEASE_DIGEST_PROMPT_MAX_LENGTH)
    .optional()
    .openapi({
      description: 'Draft prompt to generate with instead of the saved project prompt.',
    }),
});

export const ResendReleaseDigestRequestSchema = z.object({
  digestMarkdown: z.string().trim().min(1).max(RELEASE_DIGEST_RESEND_BODY_MAX_LENGTH),
  subject: z.string().trim().max(RELEASE_DIGEST_RESEND_SUBJECT_MAX_LENGTH).nullable().optional(),
});

const ReleaseNotificationTypeEnum = z.enum(['ticket_release', 'release_digest']);
const ReleaseNotificationStatusEnum = z.enum(['pending', 'sending', 'sent', 'error']);

const ReleaseNotificationHistoryItemSchema = registerComponent(
  'ReleaseNotificationHistoryItem',
  z.object({
    id: z.string(),
    deployment_id: z.string(),
    release_item_id: z.string().nullable(),
    support_ticket_id: z.string().nullable(),
    notification_type: ReleaseNotificationTypeEnum,
    recipient_type: z.enum(['reporter', 'release_digest']),
    subject: z.string(),
    status: ReleaseNotificationStatusEnum,
    attempts: z.number().int(),
    sent_at: z.string().nullable(),
    next_attempt_at: z.string().nullable(),
    error_summary: z.string().nullable(),
    can_retry: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
  }),
);

const ReleaseNotificationRecipientSchema = registerComponent(
  'ReleaseNotificationRecipient',
  z.object({
    id: z.string(),
    deployment_id: z.string(),
    release_item_id: z.string().nullable(),
    support_ticket_id: z.string().nullable(),
    notification_type: ReleaseNotificationTypeEnum,
    recipient_type: z.enum(['reporter', 'release_digest']),
    recipient_email: z.string(),
    subject: z.string(),
    status: ReleaseNotificationStatusEnum,
    attempts: z.number().int(),
    sent_at: z.string().nullable(),
    next_attempt_at: z.string().nullable(),
    error_summary: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  }),
);

export const DeploymentNotificationRecipientsResponseSchema = registerComponent(
  'DeploymentNotificationRecipientsResponse',
  z.object({
    recipients: z.array(ReleaseNotificationRecipientSchema),
  }),
);

const DeploymentHealthSchema = registerComponent(
  'DeploymentHealth',
  z.object({
    state: z.enum(DEPLOY_HEALTH_STATES).openapi({
      description:
        '`rolled_back`: it failed and the last verified release is live again. `stopped`: a newer deployment replaced it, or self-running was turned off.',
    }),
    url: z.string(),
    expectedStatus: z.number().int(),
    startTimeoutSeconds: z.number().int(),
    windowSeconds: z.number().int().openapi({ description: 'How long it is watched for.' }),
    observedSeconds: z.number().int().nullable().optional().openapi({
      description:
        'How long an app a person started had been up when its deployment was recorded. Null for every other deployment.',
    }),
    startedAt: z.string(),
    settledAt: z.string().nullable(),
    lastPolledAt: z.string().nullable(),
    lastStatus: z.number().int().nullable(),
    lastError: z.string().nullable(),
    rollbackDeploymentId: z.string().nullable(),
    rollbackRef: z.string().nullable(),
    rollsBack: z
      .object({ deploymentId: z.string(), ref: z.string() })
      .nullable()
      .openapi({ description: 'The failed deployment this one was started to undo.' }),
    cardId: z.string().nullable(),
  }),
);

const ProductionReleaseSchema = registerComponent(
  'ProductionRelease',
  z.object({
    kind: z.enum(['deploy', 'switch_back', 'started']).openapi({
      description:
        '`switch_back`: visitors got the version before back, because this one failed its health check. `started`: a person had started the app before its first deploy.',
    }),
    fromRef: z.string().nullable().openapi({ description: 'What was live before.' }),
    commits: z.number().int().nullable().openapi({ description: 'Commits since `fromRef`.' }),
    migration: z.enum(['none', 'done', 'failed', 'unknown']).openapi({
      description:
        'How the migration of the new version went; on a switch back, that of the version that failed. Agent Hub undoes none. `unknown`: it began, and nobody can say how it ended.',
    }),
  }),
);

export const DeploymentSchema = registerComponent(
  'Deployment',
  z.object({
    id: z.string(),
    project_id: z.string(),
    environment: z.string(),
    ref: z.string(),
    status: DeploymentStatusEnum,
    trigger: z.string().openapi({
      description:
        '`manual`, `push`, `schedule`, `release_gate`, `rollback`, or `auto_rollback` for one the Hub started because a health check failed.',
    }),
    triggered_by: z.string().nullable(),
    source_deployment_id: z.string().nullable(),
    runner_job_id: z.string().nullable(),
    error: z.string().nullable(),
    meta: z.unknown().nullable(),
    created_at: z.string(),
    started_at: z.string().nullable(),
    completed_at: z.string().nullable(),
    updated_at: z.string(),
    health: DeploymentHealthSchema.optional().openapi({
      description: 'Absent when the deployment has no health check.',
    }),
    release: ProductionReleaseSchema.optional().openapi({
      description:
        "Only on a deploy of a production app to Agent Hub's own hosts, in a project created with the self-running option.",
    }),
  }),
);

export const DeploymentStepSchema = registerComponent(
  'DeploymentStep',
  z.object({
    id: z.string(),
    deployment_id: z.string(),
    name: z.string(),
    step_order: z.number().int(),
    status: DeploymentStepStatusEnum,
    exit_code: z.number().int().nullable(),
    error: z.string().nullable(),
    github_run_id: z.string().nullable(),
    github_run_url: z.string().nullable(),
    github_conclusion: z.string().nullable(),
    started_at: z.string().nullable(),
    completed_at: z.string().nullable(),
    created_at: z.string(),
  }),
);

export const DeploymentApprovalSchema = registerComponent(
  'DeploymentApproval',
  z.object({
    id: z.string(),
    deployment_id: z.string(),
    approver_user_id: z.string(),
    approver_role: z.string(),
    decision: z.enum(['approved', 'rejected']),
    note: z.string().nullable(),
    created_at: z.string(),
  }),
);

export const DeploymentReleaseItemSchema = registerComponent(
  'DeploymentReleaseItem',
  z.object({
    id: z.string(),
    deployment_id: z.string(),
    card_id: z.string(),
    support_ticket_id: z.string().nullable(),
    source: z.enum(['derived', 'operator']),
    inclusion_status: z.enum(['included', 'excluded']),
    operator_adjusted_by: z.string().nullable(),
    operator_adjustment_note: z.string().nullable(),
    operator_adjustment_meta: z.string().nullable(),
    operator_adjusted_at: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  }),
);

export const DeploymentReleaseItemReviewSchema = registerComponent(
  'DeploymentReleaseItemReview',
  DeploymentReleaseItemSchema.extend({
    card: z.object({
      id: z.string(),
      title: z.string(),
      shortId: z.number().int().nullable(),
      priority: z.string().nullable(),
      columnName: z.string().nullable(),
    }),
    supportTicket: z
      .object({
        id: z.string(),
        subject: z.string().nullable(),
        status: z.string().nullable(),
        type: z.string().nullable(),
        releaseState: z
          .enum(['fixed_pending_release', 'released_to_prod', 'customer_notified'])
          .nullable(),
      })
      .nullable(),
  }),
);

export const DeploymentEnvironmentSchema = registerComponent(
  'DeploymentEnvironment',
  z.object({
    id: z.string(),
    project_id: z.string(),
    name: z.string(),
    current_ref: z.string().nullable(),
    current_deployment_id: z.string().nullable(),
    active_deployment_id: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  }),
);

const DeployConfigStepSchema = registerComponent(
  'DeployConfigStep',
  z.object({
    name: z.string(),
    run: z.string(),
  }),
);

const DeployConfigEnvironmentSchema = registerComponent(
  'DeployConfigEnvironment',
  z.object({
    name: z.string(),
    approval: z.boolean(),
    runsOn: z.string(),
    timeoutMinutes: z.number().int(),
    origin: z.string().nullable(),
    readiness: z.string().nullable(),
    health: DeployHealthSchema.optional(),
    hosting: HostingSchema.optional(),
    steps: z.array(DeployConfigStepSchema),
    currentRef: z.string().nullable(),
    currentDeploymentId: z.string().nullable(),
    activeDeploymentId: z.string().nullable(),
    activeDeployment: DeploymentSchema.nullable(),
    currentDeployment: DeploymentSchema.nullable(),
    lastDeployment: DeploymentSchema.nullable(),
    rollbackTarget: DeploymentSchema.nullable(),
  }),
);

const DeployPreviewConfigSchema = registerComponent(
  'DeployPreviewConfig',
  z.object({
    compose: z.string().describe('Repo-relative compose file the PR environment boots.'),
    service: z.string().describe('Compose service whose container port is exposed.'),
    port: z.number().int().describe('Container port on `service`.'),
    health: z.string().describe('Health probe path on the exposed port.'),
    healthTimeoutMinutes: z
      .number()
      .int()
      .describe('Minutes `health` may take to answer after `compose up` before boot fails.'),
    steps: z
      .array(z.object({ name: z.string(), run: z.string() }))
      .describe('Build/seed steps run after `docker compose up`.'),
    secrets: z.array(z.string()).describe('Preview-secret names injected as env.'),
    missingSecrets: z
      .array(z.string())
      .describe('Names in `secrets` that the project secrets store does not hold.'),
  }),
);

const DeployConfigResponseSchema = registerComponent(
  'DeployConfigResponse',
  z.object({
    projectId: z.string(),
    configPath: z.string(),
    environments: z.array(DeployConfigEnvironmentSchema),
    preview: DeployPreviewConfigSchema.nullable().describe(
      'PR environment contract from the deploy.yaml `preview:` block; null when absent.',
    ),
  }),
);

const EnvironmentRuntimeConfigSchema = registerComponent(
  'EnvironmentRuntimeConfig',
  z.object({
    id: z.string(),
    enabled: z.boolean(),
    meta: z.unknown().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
);

const ResolvedEnvironmentSchema = registerComponent(
  'ResolvedEnvironment',
  z.object({
    name: z.string(),
    // Declared in the current deploy.yaml. Orphaned config rows report false.
    active: z.boolean(),
    // Operator enable/disable switch (a missing config row defaults to enabled).
    enabled: z.boolean(),
    // Deployable only when the environment is both active and enabled.
    deployable: z.boolean(),
    // Declared pipeline metadata; null/[] for inactive (orphaned) environments.
    approval: z.boolean().nullable(),
    runsOn: z.string().nullable(),
    timeoutMinutes: z.number().int().nullable(),
    origin: z.string().nullable(),
    readiness: z.string().nullable(),
    hosting: HostingSchema.optional(),
    steps: z.array(DeployConfigStepSchema),
    currentRef: z.string().nullable(),
    currentDeploymentId: z.string().nullable(),
    lastDeployment: DeploymentSchema.nullable(),
    config: EnvironmentRuntimeConfigSchema.nullable(),
  }),
);

const EnvironmentsReadResponseSchema = registerComponent(
  'EnvironmentsReadResponse',
  z.object({
    projectId: z.string(),
    configPath: z.string(),
    environments: z.array(ResolvedEnvironmentSchema),
  }),
);

const EnvironmentConfigDeleteResponseSchema = registerComponent(
  'EnvironmentConfigDeleteResponse',
  z.object({
    removed: z.boolean(),
    projectId: z.string(),
    configPath: z.string(),
    environments: z.array(ResolvedEnvironmentSchema),
  }),
);

const DeployTriggerSchema = registerComponent(
  'DeployTrigger',
  z.object({
    id: z.string(),
    projectId: z.string(),
    environmentName: z.string(),
    event: DeployTriggerEventEnum,
    branchPattern: z.string(),
    enabled: z.boolean(),
    meta: z.unknown().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
);

const DeployTriggerListResponseSchema = registerComponent(
  'DeployTriggerListResponse',
  z.object({
    projectId: z.string(),
    environmentName: z.string(),
    triggers: z.array(DeployTriggerSchema),
  }),
);

const DeployTriggerResponseSchema = registerComponent(
  'DeployTriggerResponse',
  z.object({ trigger: DeployTriggerSchema }),
);

const DeployTriggerDeleteResponseSchema = registerComponent(
  'DeployTriggerDeleteResponse',
  z.object({ removed: z.boolean() }),
);

const DeployScheduleSchema = registerComponent(
  'DeploySchedule',
  z.object({
    id: z.string(),
    projectId: z.string(),
    environmentName: z.string(),
    ref: z.string(),
    cron: z.string(),
    timezone: z.string().nullable(),
    ownerUserId: z.string().nullable(),
    enabled: z.boolean(),
    meta: z.unknown().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
);

const DeployScheduleListResponseSchema = registerComponent(
  'DeployScheduleListResponse',
  z.object({
    projectId: z.string(),
    environmentName: z.string(),
    schedules: z.array(DeployScheduleSchema),
  }),
);

const DeployScheduleResponseSchema = registerComponent(
  'DeployScheduleResponse',
  z.object({ schedule: DeployScheduleSchema }),
);

const DeployScheduleDeleteResponseSchema = registerComponent(
  'DeployScheduleDeleteResponse',
  z.object({ removed: z.boolean() }),
);

const ReleaseGateSelectionStatusSchema = registerComponent(
  'ReleaseGateSelectionStatus',
  z.object({
    id: z.string(),
    state: z.enum(['complete', 'pending', 'missing']),
  }),
);

const ReleaseGateProgressSchema = registerComponent(
  'ReleaseGateProgress',
  z.object({
    sessions: z.array(ReleaseGateSelectionStatusSchema),
    epics: z.array(ReleaseGateSelectionStatusSchema),
    sessionsComplete: z.number().int(),
    sessionsTotal: z.number().int(),
    epicsComplete: z.number().int(),
    epicsTotal: z.number().int(),
    /** Any selected session/epic no longer exists → the gate can never fire. */
    blocked: z.boolean(),
    /** All selections complete → ready to fire (armed gates only). */
    satisfied: z.boolean(),
  }),
);

const DeployReleaseGateSchema = registerComponent(
  'DeployReleaseGate',
  z.object({
    id: z.string(),
    projectId: z.string(),
    environmentName: z.string(),
    ref: z.string(),
    sessionIds: z.array(z.string()),
    epicIds: z.array(z.string()),
    ownerUserId: z.string().nullable(),
    status: z.enum(['armed', 'fired', 'failed']),
    enabled: z.boolean(),
    firedDeploymentId: z.string().nullable(),
    lastError: z.string().nullable(),
    resolvedAt: z.string().nullable(),
    progress: ReleaseGateProgressSchema,
    meta: z.unknown().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
);

const DeployReleaseGateListResponseSchema = registerComponent(
  'DeployReleaseGateListResponse',
  z.object({
    projectId: z.string(),
    environmentName: z.string(),
    gates: z.array(DeployReleaseGateSchema),
  }),
);

const DeployReleaseGateResponseSchema = registerComponent(
  'DeployReleaseGateResponse',
  z.object({ gate: DeployReleaseGateSchema }),
);

const DeployReleaseGateDeleteResponseSchema = registerComponent(
  'DeployReleaseGateDeleteResponse',
  z.object({ removed: z.boolean() }),
);

const ReleaseGateSessionCandidateSchema = registerComponent(
  'ReleaseGateSessionCandidate',
  z.object({
    id: z.string(),
    label: z.string(),
  }),
);

const ReleaseGateCandidatesResponseSchema = registerComponent(
  'ReleaseGateCandidatesResponse',
  z.object({
    projectId: z.string(),
    sessions: z.array(ReleaseGateSessionCandidateSchema),
  }),
);

const NotificationRoutingSchema = registerComponent(
  'NotificationRouting',
  z.object({
    environmentName: z.string(),
    isProduction: z.boolean(),
    ticketReleaseEnabled: z.boolean(),
    releaseDigestEnabled: z.boolean(),
    isDefault: z.boolean(),
    updatedAt: z.string().nullable(),
  }),
);

const NotificationRoutingResponseSchema = registerComponent(
  'NotificationRoutingResponse',
  z.object({
    projectId: z.string(),
    routing: NotificationRoutingSchema,
  }),
);

const DeploySetupWizardResponseSchema = registerComponent(
  'DeploySetupWizardResponse',
  z.object({
    sessionId: z.string(),
    agentId: z.string(),
    session: z.object({}).passthrough(),
    configPath: z.string(),
  }),
);

const DeploymentListResponseSchema = registerComponent(
  'DeploymentListResponse',
  z.object({
    deployments: z.array(DeploymentSchema),
    limit: z.number().int(),
    offset: z.number().int(),
  }),
);

const DeploymentDetailResponseSchema = registerComponent(
  'DeploymentDetailResponse',
  z.object({
    deployment: DeploymentSchema,
    steps: z.array(DeploymentStepSchema),
    approvals: z.array(DeploymentApprovalSchema),
    releaseItems: z.array(DeploymentReleaseItemReviewSchema),
    releaseNotifications: z.array(ReleaseNotificationHistoryItemSchema),
    environment: DeploymentEnvironmentSchema.nullable(),
    history: z.array(DeploymentSchema),
    logs: z.array(z.object({}).passthrough()),
  }),
);

const DeploymentReleaseItemListResponseSchema = registerComponent(
  'DeploymentReleaseItemListResponse',
  z.object({
    releaseItems: z.array(DeploymentReleaseItemReviewSchema),
  }),
);

const DeploymentReleaseItemResponseSchema = registerComponent(
  'DeploymentReleaseItemResponse',
  z.object({
    releaseItem: DeploymentReleaseItemReviewSchema,
    releaseItems: z.array(DeploymentReleaseItemReviewSchema),
  }),
);

const DeploymentReleaseDigestResponseSchema = registerComponent(
  'DeploymentReleaseDigestResponse',
  z.object({
    digestMarkdown: z.string(),
    subject: z.string(),
    settings: z.object({
      isDefault: z.boolean(),
      updatedAt: z.string().nullable(),
    }),
  }),
);

const ReleaseDigestResendResponseSchema = registerComponent(
  'ReleaseDigestResendResponse',
  z.object({
    queued: z.array(ReleaseNotificationHistoryItemSchema),
    releaseNotifications: z.array(ReleaseNotificationHistoryItemSchema),
  }),
);

const ReleaseNotificationRetryResponseSchema = registerComponent(
  'ReleaseNotificationRetryResponse',
  z.object({
    notification: ReleaseNotificationHistoryItemSchema,
    releaseNotifications: z.array(ReleaseNotificationHistoryItemSchema),
  }),
);

const DeploymentActionResponseSchema = registerComponent(
  'DeploymentActionResponse',
  z.object({
    deployment: DeploymentSchema,
    steps: z.array(DeploymentStepSchema),
    approvals: z.array(DeploymentApprovalSchema),
  }),
);

const ErrorResponse = registerComponent('DeploymentErrorResponse', z.object({ error: z.string() }));

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const errorResponse = (description: string) => ({
  description,
  content: jsonContent(ErrorResponse),
});

const projectParams = z.object({ projectId: z.string() });
const environmentParams = z.object({ projectId: z.string(), environmentName: z.string() });
const environmentSecretParams = z.object({
  projectId: z.string(),
  environmentName: z.string(),
  key: z.string(),
});

const EnvironmentSecretSchema = registerComponent(
  'DeployEnvironmentSecret',
  z.object({
    id: z.string(),
    project_id: z.string(),
    environment_name: z.string(),
    key: z.string(),
    kind: EnvironmentSecretKindEnum,
    value: z.string().describe('Plaintext for `plain` rows; a fixed mask for `secret` rows.'),
    created_at: z.string(),
    updated_at: z.string(),
  }),
);

const EnvironmentSecretsResponseSchema = registerComponent(
  'DeployEnvironmentSecretsResponse',
  z.object({
    projectId: z.string(),
    environmentName: z.string(),
    secrets: z.array(EnvironmentSecretSchema),
  }),
);

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/secrets',
  tags: ['Deployments'],
  summary: 'List secrets scoped to a deploy environment',
  description:
    'Admin+. Secrets injected only into deployments of this environment, layered over project secrets. They are never merged into chat sessions, Finalize CI, or previews. `secret`-kind values are masked; there is no reveal endpoint.',
  request: { params: environmentParams },
  responses: {
    200: {
      description: 'Environment secrets, ordered by key.',
      content: jsonContent(EnvironmentSecretsResponseSchema),
    },
    400: errorResponse('Invalid environment name.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/secrets',
  tags: ['Deployments'],
  summary: 'Replace the secrets scoped to a deploy environment',
  description:
    'Owner only. Replaces the full set: keys missing from the body are deleted. Send the mask value for an existing `secret` row to keep its stored value. `kind` defaults to `secret`. The environment must be declared in deploy.yaml, have a runtime config row, or already have secrets; otherwise 404.',
  request: {
    params: environmentParams,
    body: { content: jsonContent(EnvironmentSecretsReplaceRequestSchema) },
  },
  responses: {
    200: {
      description: 'The stored secrets after the replace.',
      content: jsonContent(EnvironmentSecretsResponseSchema),
    },
    400: errorResponse('Invalid key, value, kind, or deploy.yaml.'),
    403: errorResponse('Owner role required.'),
    404: errorResponse('Project or environment not found.'),
  },
});

registerPath({
  method: 'delete',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/secrets/{key}',
  tags: ['Deployments'],
  summary: 'Delete one deploy environment secret',
  description: 'Owner only. Removes a single key from the environment.',
  request: { params: environmentSecretParams },
  responses: {
    204: { description: 'Deleted.' },
    400: errorResponse('Invalid key.'),
    403: errorResponse('Owner role required.'),
    404: errorResponse('Project or secret not found.'),
  },
});

const deployTriggerParams = z.object({
  projectId: z.string(),
  environmentName: z.string(),
  triggerId: z.string(),
});
const deployScheduleParams = z.object({
  projectId: z.string(),
  environmentName: z.string(),
  scheduleId: z.string(),
});
const deployReleaseGateParams = z.object({
  projectId: z.string(),
  environmentName: z.string(),
  gateId: z.string(),
});
const deploymentParams = z.object({ projectId: z.string(), deploymentId: z.string() });
const deploymentReleaseItemParams = z.object({
  projectId: z.string(),
  deploymentId: z.string(),
  cardId: z.string(),
});
const deploymentReleaseNotificationParams = z.object({
  projectId: z.string(),
  deploymentId: z.string(),
  notificationId: z.string(),
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/deploy/setup-wizard',
  tags: ['Deployments'],
  summary: 'Start an AI deploy.yaml setup workflow',
  description:
    'Admin+. Spawns a worktree-backed setup session loaded with the `deploy-setup` skill so an agent can author `.agent-hub/deploy.yaml` on a reviewable branch.',
  request: {
    params: projectParams,
    body: { content: jsonContent(z.object({}).passthrough()) },
  },
  responses: {
    201: {
      description: 'Deploy setup wizard session created.',
      content: jsonContent(DeploySetupWizardResponseSchema),
    },
    400: errorResponse('Project has no cwd or no agent to host the wizard.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deploy/config',
  tags: ['Deployments'],
  summary: 'Read deploy.yaml environments and live deployment state',
  request: { params: projectParams },
  responses: {
    200: {
      description: 'Deployment environments configured in deploy.yaml with live state.',
      content: jsonContent(DeployConfigResponseSchema),
    },
    400: errorResponse('Invalid deploy.yaml.'),
    404: errorResponse('Project or deploy.yaml not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deploy/preview',
  tags: ['Deployments'],
  summary: 'Validate and read the deploy.yaml preview block',
  description:
    'Strict validation of the PR environment contract. Returns the parsed `preview:` block only when every referenced secret name exists in the project secrets store; an unknown name is a 400 that lists the missing names (never values).',
  request: { params: projectParams },
  responses: {
    200: {
      description: 'Valid preview block.',
      content: jsonContent(
        z.object({
          projectId: z.string(),
          configPath: z.string(),
          preview: DeployPreviewConfigSchema.omit({ missingSecrets: true }),
        }),
      ),
    },
    400: errorResponse('Invalid deploy.yaml or unknown preview secret names.'),
    404: errorResponse('Project, deploy.yaml, or preview block not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deploy/settings',
  tags: ['Deployments'],
  summary: 'Read the editable deploy environment settings',
  description:
    'Returns the environments (steps, approval gate, runner, timeout, origin, readiness, health check) and the PR environment preview block in the deploy.yaml wire shape. source is "settings" once they have been saved from the UI (they then replace deploy.yaml for every deploy path and PR environment), "repo" when they are still read from .agent-hub/deploy.yaml, or "none" when neither exists.',
  request: { params: projectParams },
  responses: {
    200: { description: 'Deploy settings.', content: jsonContent(DeploySettingsResponseSchema) },
    400: errorResponse('Saved settings are invalid.'),
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/deploy/settings',
  tags: ['Deployments'],
  summary: 'Save deploy environment settings',
  description:
    "Admin+. Validates the environments and preview block with the same rules as deploy.yaml and saves them. From then on deploy.yaml is not read: these settings decide which environments exist, how each deploys, and how PR environments boot. preview null means no PR environments; omitting it keeps the current block (saved, else deploy.yaml's). An empty environments map is allowed.",
  request: {
    params: projectParams,
    body: { content: jsonContent(UpdateDeploySettingsRequestSchema) },
  },
  responses: {
    200: { description: 'Saved settings.', content: jsonContent(DeploySettingsResponseSchema) },
    400: errorResponse('Invalid environments.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'delete',
  path: '/api/projects/{projectId}/deploy/settings',
  tags: ['Deployments'],
  summary: 'Discard saved deploy settings',
  description:
    'Admin+. Removes the saved settings so the project reads environments and the preview block from .agent-hub/deploy.yaml again. Returns the resulting settings view.',
  request: { params: projectParams },
  responses: {
    200: {
      description: 'Settings after revert.',
      content: jsonContent(DeploySettingsResponseSchema),
    },
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deploy/environments',
  tags: ['Deployments'],
  summary: 'Read resolved deployment environments (deploy.yaml + operator config)',
  description:
    'Merges deploy.yaml-declared environments with per-environment operator runtime config, tagging each active/enabled/deployable. Also surfaces orphaned config rows whose environment was removed from deploy.yaml (active:false, deployable:false) so they are never silently dropped. A missing deploy.yaml returns those config rows with no declared environments rather than a 404.',
  request: { params: projectParams },
  responses: {
    200: {
      description: 'Resolved environment list.',
      content: jsonContent(EnvironmentsReadResponseSchema),
    },
    400: errorResponse('Invalid deploy.yaml.'),
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'patch',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}',
  tags: ['Deployments'],
  summary: 'Enable or disable an environment (operator runtime config)',
  description:
    'Admin+. Flips the per-environment operator pause switch without a commit. deploy.yaml stays the source of truth for which environments exist; a disabled environment is not deployable. Allowed on any environment declared in deploy.yaml or that already has a config row; an unknown environment name is 404.',
  request: {
    params: environmentParams,
    body: { content: jsonContent(EnvironmentConfigUpdateRequestSchema) },
  },
  responses: {
    200: {
      description: 'Updated resolved environment list.',
      content: jsonContent(EnvironmentsReadResponseSchema),
    },
    400: errorResponse('Invalid body or deploy.yaml.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or environment not found.'),
  },
});

registerPath({
  method: 'delete',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}',
  tags: ['Deployments'],
  summary: 'Remove an environment runtime config row',
  description:
    'Admin+. Deletes the per-environment operator config row. For a still-declared environment this resets it to the enabled default; for an orphaned environment (removed from deploy.yaml) this cleans up the stale row. Idempotent: `removed` is false when there was no row.',
  request: { params: environmentParams },
  responses: {
    200: {
      description: 'Removal result plus the refreshed resolved environment list.',
      content: jsonContent(EnvironmentConfigDeleteResponseSchema),
    },
    400: errorResponse('Invalid deploy.yaml.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/triggers',
  tags: ['Deployments'],
  summary: 'List deploy triggers for an environment',
  description:
    'Operator-editable git-event triggers keyed by (project, environment). Each trigger fires a deployment for its environment when a matching push/merge updates a branch matching its pattern. Triggers whose environment was removed from deploy.yaml are retained and listed (they never fire).',
  request: { params: environmentParams },
  responses: {
    200: {
      description: 'Deploy triggers for the environment.',
      content: jsonContent(DeployTriggerListResponseSchema),
    },
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/triggers',
  tags: ['Deployments'],
  summary: 'Create a deploy trigger for an environment',
  description:
    'Admin+. Creates a git-event deploy trigger without a commit. The environment must be declared in deploy.yaml or already have a runtime config row; an unknown environment name is 404. A duplicate (event, branchPattern) on the same environment is 409.',
  request: {
    params: environmentParams,
    body: { content: jsonContent(CreateDeployTriggerRequestSchema) },
  },
  responses: {
    201: {
      description: 'Created deploy trigger.',
      content: jsonContent(DeployTriggerResponseSchema),
    },
    400: errorResponse('Invalid body or deploy.yaml.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or environment not found.'),
    409: errorResponse('Duplicate trigger for this event and branch pattern.'),
  },
});

registerPath({
  method: 'patch',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/triggers/{triggerId}',
  tags: ['Deployments'],
  summary: 'Update a deploy trigger',
  description:
    'Admin+. Partial update: omitted fields keep their current value. A change that collides with another trigger (event, branchPattern) on the environment is 409.',
  request: {
    params: deployTriggerParams,
    body: { content: jsonContent(UpdateDeployTriggerRequestSchema) },
  },
  responses: {
    200: {
      description: 'Updated deploy trigger.',
      content: jsonContent(DeployTriggerResponseSchema),
    },
    400: errorResponse('Invalid body.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or trigger not found.'),
    409: errorResponse('Duplicate trigger for this event and branch pattern.'),
  },
});

registerPath({
  method: 'delete',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/triggers/{triggerId}',
  tags: ['Deployments'],
  summary: 'Delete a deploy trigger',
  description: 'Admin+. Removes the trigger row.',
  request: { params: deployTriggerParams },
  responses: {
    200: {
      description: 'Deletion result.',
      content: jsonContent(DeployTriggerDeleteResponseSchema),
    },
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or trigger not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/schedules',
  tags: ['Deployments'],
  summary: 'List deploy schedules for an environment',
  description:
    'Operator-editable cron deploy schedules keyed by (project, environment). Each schedule fires a deployment for its environment when its node-cron expression ticks, running under the owner identity. Schedules whose environment was removed from deploy.yaml are retained and listed (they never fire).',
  request: { params: environmentParams },
  responses: {
    200: {
      description: 'Deploy schedules for the environment.',
      content: jsonContent(DeployScheduleListResponseSchema),
    },
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/schedules',
  tags: ['Deployments'],
  summary: 'Create a deploy schedule for an environment',
  description:
    'Admin+. Creates a cron deploy schedule without a commit. The environment must be declared in deploy.yaml or already have a runtime config row; an unknown environment name is 404. A duplicate (ref, cron) on the same environment is 409. The schedule runs under the creating caller identity.',
  request: {
    params: environmentParams,
    body: { content: jsonContent(CreateDeployScheduleRequestSchema) },
  },
  responses: {
    201: {
      description: 'Created deploy schedule.',
      content: jsonContent(DeployScheduleResponseSchema),
    },
    400: errorResponse('Invalid body or deploy.yaml.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or environment not found.'),
    409: errorResponse('Duplicate schedule for this ref and cron.'),
  },
});

registerPath({
  method: 'patch',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/schedules/{scheduleId}',
  tags: ['Deployments'],
  summary: 'Update a deploy schedule',
  description:
    'Admin+. Partial update: omitted fields keep their current value. The owner identity is fixed at create time and cannot be changed. A change that collides with another schedule (ref, cron) on the environment is 409.',
  request: {
    params: deployScheduleParams,
    body: { content: jsonContent(UpdateDeployScheduleRequestSchema) },
  },
  responses: {
    200: {
      description: 'Updated deploy schedule.',
      content: jsonContent(DeployScheduleResponseSchema),
    },
    400: errorResponse('Invalid body.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or schedule not found.'),
    409: errorResponse('Duplicate schedule for this ref and cron.'),
  },
});

registerPath({
  method: 'delete',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/schedules/{scheduleId}',
  tags: ['Deployments'],
  summary: 'Delete a deploy schedule',
  description: 'Admin+. Removes the schedule row.',
  request: { params: deployScheduleParams },
  responses: {
    200: {
      description: 'Deletion result.',
      content: jsonContent(DeployScheduleDeleteResponseSchema),
    },
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or schedule not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deploy/release-gate-candidates',
  tags: ['Deployments'],
  summary: 'List candidate sessions for a release gate',
  description:
    'Project-wide, server-validated list of in-flight sessions the operator may add to a release gate. Derived from non-terminal board cards but filtered to sessions that still exist and are not yet merged, so a purged or corrupt session id left on an old card is never offered.',
  request: { params: projectParams },
  responses: {
    200: {
      description: 'Candidate sessions for a release gate.',
      content: jsonContent(ReleaseGateCandidatesResponseSchema),
    },
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/release-gates',
  tags: ['Deployments'],
  summary: 'List release gates for an environment',
  description:
    'Operator-editable one-shot release gates keyed by (project, environment). A gate fires a single deployment once every selected session is merged AND every selected epic is done, then is consumed (status → fired). Each gate carries live completion `progress`. Gates whose environment was removed from deploy.yaml are retained and listed (they never fire).',
  request: { params: environmentParams },
  responses: {
    200: {
      description: 'Release gates for the environment.',
      content: jsonContent(DeployReleaseGateListResponseSchema),
    },
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/release-gates',
  tags: ['Deployments'],
  summary: 'Create a release gate for an environment',
  description:
    'Admin+. Creates a one-shot release gate without a commit. The gate must watch at least one session or epic. The environment must be declared in deploy.yaml or already have a runtime config row; an unknown environment name is 404. The deployment fires under the creating caller identity, with ref defaulting to `main`.',
  request: {
    params: environmentParams,
    body: { content: jsonContent(CreateDeployReleaseGateRequestSchema) },
  },
  responses: {
    201: {
      description: 'Created release gate.',
      content: jsonContent(DeployReleaseGateResponseSchema),
    },
    400: errorResponse('Invalid body or deploy.yaml.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or environment not found.'),
  },
});

registerPath({
  method: 'patch',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/release-gates/{gateId}',
  tags: ['Deployments'],
  summary: 'Update a release gate',
  description:
    'Admin+. Partial update of an armed gate: omitted fields keep their current value. The owner identity and lifecycle status are fixed. Use it to add or remove sessions/epics on an existing gate. A fired/failed gate is terminal: changing its ref or selections is 409 (retry by delete + recreate). The gate must still watch at least one session or epic.',
  request: {
    params: deployReleaseGateParams,
    body: { content: jsonContent(UpdateDeployReleaseGateRequestSchema) },
  },
  responses: {
    200: {
      description: 'Updated release gate.',
      content: jsonContent(DeployReleaseGateResponseSchema),
    },
    400: errorResponse('Invalid body.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or gate not found.'),
    409: errorResponse('Gate already released or failed; its ref and selections are frozen.'),
  },
});

registerPath({
  method: 'delete',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/release-gates/{gateId}',
  tags: ['Deployments'],
  summary: 'Delete a release gate',
  description: 'Admin+. Removes the gate row (the way to cancel a pending release).',
  request: { params: deployReleaseGateParams },
  responses: {
    200: {
      description: 'Deletion result.',
      content: jsonContent(DeployReleaseGateDeleteResponseSchema),
    },
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or gate not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/notification-routing',
  tags: ['Deployments'],
  summary: 'Get notification routing for an environment',
  description:
    'Resolves which release notification types (ticket_release, release_digest) fire when a deployment to this environment succeeds. When no operator override is saved, the resolved default is prod → reporter + digest, non-prod → nothing (isDefault=true).',
  request: { params: environmentParams },
  responses: {
    200: {
      description: 'Resolved notification routing for the environment.',
      content: jsonContent(NotificationRoutingResponseSchema),
    },
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/deploy/environments/{environmentName}/notification-routing',
  tags: ['Deployments'],
  summary: 'Update notification routing for an environment',
  description:
    'Admin+. Saves which release notification types fire for this environment without a commit. Partial update: omitted fields keep their current value (a new row seeds from the env-name default). The environment must be declared in deploy.yaml or already have a runtime config row; an unknown environment name is 404.',
  request: {
    params: environmentParams,
    body: { content: jsonContent(NotificationRoutingUpdateRequestSchema) },
  },
  responses: {
    200: {
      description: 'Resolved notification routing after the update.',
      content: jsonContent(NotificationRoutingResponseSchema),
    },
    400: errorResponse('Invalid body or deploy.yaml.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or environment not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deployments',
  tags: ['Deployments'],
  summary: 'List deployments',
  request: { params: projectParams, query: DeploymentListQuerySchema },
  responses: {
    200: { description: 'Deployment history.', content: jsonContent(DeploymentListResponseSchema) },
    400: errorResponse('Invalid query.'),
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/deployments/{deploymentId}/release-notifications/{notificationId}/retry',
  tags: ['Deployments'],
  summary: 'Retry a failed release notification',
  description:
    'Admin+. Requeues the existing failed release notification outbox row. Sent rows are never duplicated.',
  request: {
    params: deploymentReleaseNotificationParams,
    body: { content: jsonContent(z.object({}).passthrough()) },
  },
  responses: {
    200: {
      description: 'Existing notification row requeued for delivery.',
      content: jsonContent(ReleaseNotificationRetryResponseSchema),
    },
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project, deployment, or release notification not found.'),
    409: errorResponse('Notification is already sent or not failed.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/deployments',
  tags: ['Deployments'],
  summary: 'Trigger a deployment',
  request: {
    params: projectParams,
    body: { content: jsonContent(TriggerDeploymentRequestSchema) },
  },
  responses: {
    202: {
      description: 'Deployment accepted.',
      content: jsonContent(DeploymentActionResponseSchema),
    },
    400: errorResponse('Invalid body, deploy.yaml, or ref.'),
    403: errorResponse(
      'The environment is the production app Agent Hub hosts, and the caller is not an Admin (`production_requires_admin`). An agent of someone else may ask while the project always asks a person before a production deploy.',
    ),
    404: errorResponse('Project or environment not found.'),
    409: errorResponse('Environment is already busy.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deployments/{deploymentId}',
  tags: ['Deployments'],
  summary: 'Get deployment status',
  request: { params: deploymentParams },
  responses: {
    200: {
      description: 'Deployment detail.',
      content: jsonContent(DeploymentDetailResponseSchema),
    },
    404: errorResponse('Project or deployment not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deployments/{deploymentId}/release-items',
  tags: ['Deployments'],
  summary: 'List reviewed release items for a deployment',
  request: { params: deploymentParams },
  responses: {
    200: {
      description: 'Release items with card and support-ticket review context.',
      content: jsonContent(DeploymentReleaseItemListResponseSchema),
    },
    404: errorResponse('Project or deployment not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/deployments/{deploymentId}/notification-recipients',
  tags: ['Deployments'],
  summary: 'List a deployment’s release notification recipients',
  description:
    'Admin+. Returns the deployment’s release notification outbox rows projected with their actual `recipient_email` so operators can audit exactly who was (or will be) notified, along with status, attempts, sent time, and a sanitized error summary. Unlike the safe `releaseNotifications` history embedded in the deployment detail response, this endpoint exposes recipient addresses and therefore requires Admin.',
  request: { params: deploymentParams },
  responses: {
    200: {
      description: 'Release notification recipients with delivery status.',
      content: jsonContent(DeploymentNotificationRecipientsResponseSchema),
    },
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or deployment not found.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/deployments/{deploymentId}/release-digest',
  tags: ['Deployments'],
  summary: 'Generate a deployment release digest draft',
  description:
    'Admin+. Generates a customer-facing markdown release digest draft from included release items. The model prompt always wraps the operator prompt (the stored project prompt, or `releaseDigestPrompt` when supplied) inside the fixed fact-bounded generation template. Nothing is sent.',
  request: {
    params: deploymentParams,
    body: { content: jsonContent(GenerateReleaseDigestRequestSchema) },
  },
  responses: {
    200: {
      description: 'Generated release digest draft.',
      content: jsonContent(DeploymentReleaseDigestResponseSchema),
    },
    400: errorResponse('Invalid prompt.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or deployment not found.'),
    500: errorResponse('Digest generation failed.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/deployments/{deploymentId}/release-digest/resend',
  tags: ['Deployments'],
  summary: 'Send an edited release digest again',
  description:
    'Admin+. Queues the supplied (operator-reviewed) digest markdown to every enabled release digest recipient as a new send. Earlier notification rows for the deployment are kept, so history shows both. Delivery happens on the next outbox worker tick.',
  request: {
    params: deploymentParams,
    body: { content: jsonContent(ResendReleaseDigestRequestSchema) },
  },
  responses: {
    202: {
      description: 'Digest queued for every enabled recipient.',
      content: jsonContent(ReleaseDigestResendResponseSchema),
    },
    400: errorResponse('Invalid digest text or subject.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or deployment not found.'),
    409: errorResponse('Deployment did not succeed, or no recipients are enabled.'),
  },
});

registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/deployments/{deploymentId}/release-items/{cardId}',
  tags: ['Deployments'],
  summary: 'Include or exclude a linked card in a deployment release',
  description:
    'Admin+. Creates a release item for a missed card or updates an existing item, stamping operator audit fields with the caller, timestamp, and reason.',
  request: {
    params: deploymentReleaseItemParams,
    body: { content: jsonContent(AdjustDeploymentReleaseItemRequestSchema) },
  },
  responses: {
    200: {
      description: 'Adjusted release item and refreshed release item list.',
      content: jsonContent(DeploymentReleaseItemResponseSchema),
    },
    400: errorResponse('Invalid request body or support-ticket link.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project, deployment, or card not found.'),
    409: errorResponse('Deployment release items are no longer reviewable.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/deployments/{deploymentId}/cancel',
  tags: ['Deployments'],
  summary: 'Cancel a deployment',
  request: {
    params: deploymentParams,
    body: { content: jsonContent(CancelDeploymentRequestSchema) },
  },
  responses: {
    202: { description: 'Action accepted.', content: jsonContent(DeploymentActionResponseSchema) },
    400: errorResponse('Invalid request or action is not applicable.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or deployment not found.'),
    409: errorResponse('Deployment is no longer actionable.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/deployments/{deploymentId}/approve',
  tags: ['Deployments'],
  summary: 'Approve a gated deployment',
  request: {
    params: deploymentParams,
    body: { content: jsonContent(ApproveDeploymentRequestSchema) },
  },
  responses: {
    202: { description: 'Action accepted.', content: jsonContent(DeploymentActionResponseSchema) },
    400: errorResponse('Invalid request or action is not applicable.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or deployment not found.'),
    409: errorResponse('Deployment is no longer awaiting approval.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/deployments/{deploymentId}/rollback',
  tags: ['Deployments'],
  summary: 'Rollback by redeploying a historical ref',
  request: {
    params: deploymentParams,
    body: { content: jsonContent(RollbackDeploymentRequestSchema) },
  },
  responses: {
    202: { description: 'Action accepted.', content: jsonContent(DeploymentActionResponseSchema) },
    400: errorResponse('Invalid request or action is not applicable.'),
    403: errorResponse('Admin role required.'),
    404: errorResponse('Project or deployment not found.'),
    409: errorResponse('Environment is already busy.'),
  },
});
