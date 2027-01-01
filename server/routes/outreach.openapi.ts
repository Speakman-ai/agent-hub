/** Schemas of `outreach.ts`. */
import { z, registerComponent, registerPath } from '../openapi/registry.js';
import {
  OUTREACH_ATTENTION,
  OUTREACH_DAILY_LIMITS,
  OUTREACH_DECLINE_REASON_MAX,
  OUTREACH_ERROR,
  OUTREACH_EVERY_DAYS,
  OUTREACH_HOLDS,
  OUTREACH_KINDS,
  OUTREACH_LAPSES,
  OUTREACH_RUN_STATES,
  OUTREACH_SENDABLE,
  OUTREACH_SENDER_ADDRESS_MAX,
  OUTREACH_SENDER_NAME_MAX,
  OUTREACH_SENT_URL_MAX,
  OUTREACH_STATES,
  type OutreachSendable,
} from '../../shared/utils/outreach.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string().optional() })),
});

const Form = z
  .object({
    fields: z
      .array(
        z
          .object({
            selector: z.string().min(1).max(300),
            label: z.string().min(1).max(200),
            value: z.string().max(3000),
          })
          .strict(),
      )
      .min(1)
      .max(30),
    submit: z.string().min(1).max(300),
  })
  .strict();
const revision = z.number().int().optional().openapi({
  description:
    'The revision the person read. A draft that was changed since is refused with `outreach_draft_changed`.',
});

export const EditSchema = z
  .object({
    revision,
    subject: z.string().max(300).optional(),
    text: z.string().max(12_000).optional(),
    form: Form.optional(),
  })
  .strict();
export const ApproveSchema = z
  .object({
    revision,
    sendsFrom: z.string().max(254).optional().openapi({
      description:
        'The Gmail account the person read in `sendsFrom`. With another one now it is refused with `outreach_account_changed`.',
    }),
    fingerprint: z.string().max(100).optional().openapi({
      description:
        'The fingerprint the person read. When the text, the sender or the Gmail account is another one by now, the approval is refused with `outreach_draft_changed`.',
    }),
  })
  .strict();
export const DeclineSchema = z
  .object({
    reason: z.string().trim().max(OUTREACH_DECLINE_REASON_MAX).optional().openapi({
      description: 'Why not. The outreach agent reads it on its next run.',
    }),
    neverContact: z.boolean().optional().openapi({
      description: 'Message: this project never writes to this person, also in later drafts.',
    }),
  })
  .strict();

export const SentSchema = z
  .object({
    sentAt: z.string().datetime({ offset: true }).optional().openapi({
      description: 'When it was sent, from a day before it was written until now. Left out: now.',
    }),
    url: z
      .string()
      .trim()
      .max(OUTREACH_SENT_URL_MAX)
      .url()
      .regex(/^https?:\/\//i, 'It has to start with http:// or https://')
      .optional()
      .openapi({ description: 'Where it can be seen.' }),
  })
  .strict();

const perKind = <T extends z.ZodTypeAny>(of: (kind: OutreachSendable) => T) =>
  z
    .object(
      Object.fromEntries(OUTREACH_SENDABLE.map((kind) => [kind, of(kind).optional()])) as Record<
        OutreachSendable,
        z.ZodOptional<T>
      >,
    )
    .strict();

export const SettingsSchema = z
  .object({
    everyDays: z
      .number()
      .int()
      .min(OUTREACH_EVERY_DAYS.min)
      .max(OUTREACH_EVERY_DAYS.max)
      .optional()
      .openapi({
        description: 'Days without a run after which it runs again. 0: only after an epic ships.',
      }),
    senderName: z.string().trim().max(OUTREACH_SENDER_NAME_MAX).optional(),
    senderAddress: z.string().trim().max(OUTREACH_SENDER_ADDRESS_MAX).optional().openapi({
      description: 'Postal address. No message is sent without one.',
    }),
    dailyLimits: perKind((kind) =>
      z.number().int().min(OUTREACH_DAILY_LIMITS[kind].min).max(OUTREACH_DAILY_LIMITS[kind].max),
    ).optional(),
    sendWithoutAsking: perKind(() => z.boolean())
      .optional()
      .openapi({
        description:
          'Takes the kind off the list of actions that always wait for a person (`autonomy.alwaysAsk`), or puts it back. Only the person the project runs as may take one off.',
      }),
  })
  .strict();

const Counts = z.object({
  drafted: z.number().int().openapi({
    description:
      'Every draft in the state `drafted`, also those that need nothing from the caller.',
  }),
  toAnswer: z.number().int().openapi({
    description:
      'Drafts that wait for the answer of the caller. Without those that go out by themselves while "send without asking" is on, now or on a later day, and those the caller may not decide about.',
  }),
  toCheck: z.number().int().openapi({
    description: 'In the state `unconfirmed`: the caller has to look whether it arrived.',
  }),
  needsAttention: z.number().int().openapi({
    description: 'Everything the caller has to do something about: `toAnswer` and `toCheck`.',
  }),
});

const Draft = z.object({
  id: z.string(),
  kind: z.enum(OUTREACH_KINDS),
  state: z.enum(OUTREACH_STATES).openapi({
    description:
      '`unconfirmed`: Agent Hub tried and cannot tell whether it arrived; `detail` says what it saw. It is not tried again, and a person marks it as sent or declines it.',
  }),
  stateLabel: z.string(),
  revision: z.number().int(),
  target: z.object({
    name: z.string(),
    url: z.string().optional(),
    address: z.string().optional().openapi({
      description: 'Shortened for a caller who may not decide about the draft.',
    }),
    sourceUrl: z.string().optional(),
  }),
  reason: z.string(),
  rules: z
    .object({ quotes: z.array(z.string()), url: z.string(), found: z.boolean().nullable() })
    .nullable()
    .openapi({
      description:
        'The rules of the community. `found` is null when Agent Hub did not look, as on a social platform.',
    }),
  subject: z.string(),
  text: z.string(),
  fullText: z.string().openapi({
    description: 'Exactly what goes out, with the lines Agent Hub adds to a message.',
  }),
  form: Form.nullable(),
  campaign: z.string(),
  onApproval: z
    .object({
      action: z.enum(['send', 'copy', 'none']),
      text: z.string(),
      code: z.enum(Object.values(OUTREACH_ERROR) as [string, ...string[]]).nullable(),
    })
    .openapi({
      description:
        'What an approval does now. `copy`: Agent Hub does not send it; `text` and `code` say why.',
    }),
  detail: z.string().nullable(),
  lapse: z
    .object({
      code: z.enum(Object.keys(OUTREACH_LAPSES) as [string, ...string[]]),
      text: z.string(),
    })
    .nullable()
    .openapi({
      description:
        'The draft was approved before, and why that does not count any more. Only a new approval by a person sends it, also after an edit. Null once it has one.',
    }),
  sendsFrom: z.string().nullable(),
  fingerprint: z.string().openapi({
    description: 'Stands for all that would leave, sender and Gmail account included.',
  }),
  recipients: z.number().int().nullable().openapi({
    description: 'Announcement that was not sent: how many people get it as of now.',
  }),
  approvalId: z.string().nullable(),
  canDecide: z.boolean(),
  attention: z.enum(OUTREACH_ATTENTION).nullable().openapi({
    description:
      '`answer`: it waits for the answer of the caller. `check`: the caller has to look whether it arrived. Null: nothing for this caller to do, also because it goes out by itself.',
  }),
  result: z.object({
    sentAt: z.string().nullable(),
    messageId: z.string().nullable(),
    announcementId: z.string().nullable(),
    text: z.string().nullable(),
    repliedAt: z.string().nullable(),
    url: z.string().nullable().openapi({ description: 'Where a person says it can be seen.' }),
    visits: z.number().int().nullable().openapi({
      description: 'Brought by its links in the last 30 days. Null when no visits are counted.',
    }),
    signUps: z.number().int().nullable(),
  }),
  withoutAsking: z.boolean(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});

const Outreach = registerComponent(
  'ProjectOutreach',
  z
    .object({
      projectId: z.string(),
      settings: z.object({
        everyDays: z.number().int(),
        senderName: z.string(),
        senderAddress: z.string(),
        kinds: z.array(
          z.object({
            kind: z.enum(OUTREACH_SENDABLE),
            label: z.string(),
            sendWithoutAsking: z.boolean(),
            dailyLimit: z.number().int().openapi({
              description:
                'Most per UTC day without asking. What a person approves goes out beyond it.',
            }),
            sentToday: z.number().int(),
            note: z.string().openapi({ description: 'To show beside the switch.' }),
            lapsed: z.string().nullable().openapi({
              description:
                'Why sending without asking ended by itself, as after the Gmail account changed. Send `sendWithoutAsking` again to turn it on for the account of now.',
            }),
          }),
        ),
      }),
      canChange: z.boolean(),
      canSendWithoutAsking: z.boolean().openapi({
        description: 'Whether the caller is the person the project runs as.',
      }),
      gmail: z.object({
        email: z.string().nullable(),
        problem: z.string().nullable(),
        seesReplies: z.boolean(),
      }),
      hold: z
        .object({
          code: z.enum(Object.keys(OUTREACH_HOLDS) as [string, ...string[]]),
          text: z.string(),
        })
        .nullable(),
      nextRunAt: z.string().nullable(),
      runs: z.array(
        z.object({
          id: z.string(),
          trigger: z.enum(['epic_completed', 'schedule']),
          state: z.enum(OUTREACH_RUN_STATES),
          sessionId: z.string().nullable(),
          drafts: z.number().int(),
          refused: z.number().int(),
          reason: z.string().nullable(),
          createdAt: z.string(),
          endedAt: z.string().nullable(),
        }),
      ),
      counts: Counts,
      drafts: z.array(Draft).openapi({ description: 'The latest 200, newest first.' }),
    })
    .strict(),
);

const params = z.object({ projectId: z.string() });
const draftParams = params.extend({ draftId: z.string() });
const ok = { description: 'The drafts and settings as they are now.', content: json(Outreach) };
const notFound = err(
  'No such project or draft, or a project created without the self-running option.',
);
const notAllowed = err(
  'An agent (`outreach_requires_person`), or somebody who may not answer for it: a message only the person the project runs as, anything else an Admin (`outreach_requires_owner`).',
);
const BASE = '/api/projects/{projectId}/outreach';

registerPath({
  method: 'get',
  path: `${BASE}/drafts`,
  tags: ['Projects'],
  summary: 'What the outreach agent of a self-running project drafted, and its settings',
  request: { params },
  responses: { 200: ok, 404: notFound },
});
registerPath({
  method: 'get',
  path: `${BASE}/waiting`,
  tags: ['Projects'],
  summary: 'How many outreach drafts need the caller',
  request: { params },
  responses: {
    200: {
      description: 'The drafts in the state `drafted`, and what the caller has to do.',
      content: json(Counts),
    },
    404: notFound,
  },
});
registerPath({
  method: 'put',
  path: `${BASE}/drafts/{draftId}`,
  tags: ['Projects'],
  summary: 'Change a draft',
  description:
    'A person only. The text, the subject and the form can be changed, whom it goes to cannot. The same rules hold as for the agent, and the draft has to be approved anew.',
  request: { params: draftParams, body: { content: json(EditSchema) } },
  responses: {
    200: ok,
    400: err('The body is not valid.'),
    403: notAllowed,
    404: notFound,
    409: err('It was approved, sent or changed meanwhile.'),
    422: err('A rule forbids it (`outreach_refused`); the error says which.'),
  },
});
registerPath({
  method: 'post',
  path: `${BASE}/drafts/{draftId}/approve`,
  tags: ['Projects'],
  summary: 'Approve a draft, which Agent Hub then sends',
  description:
    'A person only. A community post cannot be approved: no part of Agent Hub can send one.',
  request: { params: draftParams, body: { content: json(ApproveSchema), required: false } },
  responses: {
    200: ok,
    400: err('The body is not valid.'),
    403: notAllowed,
    404: notFound,
    409: err(
      'It is not sent: `outreach_messaged_before`, `outreach_opted_out`, `outreach_no_gmail`, `outreach_no_sender`, `outreach_no_app_email`, `outreach_person_sends`, `outreach_wrong_state`, `outreach_account_changed` or `outreach_draft_changed`.',
    ),
    422: err('A rule forbids it (`outreach_refused`).'),
  },
});
registerPath({
  method: 'post',
  path: `${BASE}/drafts/{draftId}/decline`,
  tags: ['Projects'],
  summary: 'Decline a draft',
  request: { params: draftParams, body: { content: json(DeclineSchema), required: false } },
  responses: {
    200: ok,
    400: err('The body is not valid.'),
    403: notAllowed,
    404: notFound,
    409: err('It is on its way or was sent (`outreach_wrong_state`).'),
  },
});
registerPath({
  method: 'post',
  path: `${BASE}/drafts/{draftId}/sent`,
  tags: ['Projects'],
  summary: 'Say that you sent a draft yourself',
  request: { params: draftParams, body: { content: json(SentSchema), required: false } },
  responses: {
    200: ok,
    400: err('The body is not valid.'),
    403: notAllowed,
    404: notFound,
    409: err('It was approved or sent already (`outreach_wrong_state`).'),
  },
});
registerPath({
  method: 'put',
  path: `${BASE}/settings`,
  tags: ['Projects'],
  summary: 'Change the schedule, the sender, the limits and what goes out without asking',
  description: 'What is left out stays.',
  request: { params, body: { content: json(SettingsSchema) } },
  responses: {
    200: ok,
    400: err('The body is not valid.'),
    403: err(
      'An agent or a bare API key, below Admin, or not the person the project runs as for `sendWithoutAsking` (`outreach_requires_owner`).',
    ),
    404: notFound,
  },
});
