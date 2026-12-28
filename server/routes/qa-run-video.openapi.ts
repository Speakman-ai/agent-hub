/** Zod schemas + OpenAPI registrations for `server/routes/qa-run-video.ts`. */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { QA_RUN_VIDEO_STATES, type QaRunVideo } from '../../shared/utils/qaRunVideo.js';

const BASE = '/api/projects/{projectId}/qa/runs/{runId}/video';
const TAGS = ['QA'];

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string() })),
});
const params = z.object({ projectId: z.string(), runId: z.string() });
const Range = z.object({ startMs: z.number(), endMs: z.number() });
const CaseRange = Range.extend({
  verdict: z.enum(['pass', 'fail', 'needs_change', 'blocked']).optional().openapi({
    description: 'What QA posted at the end of it. Absent when that was not recorded.',
  }),
});
const video = { 'video/webm': { schema: z.string().openapi({ format: 'binary' }) } };

export const QaRunVideoSchema = registerComponent(
  'QaRunVideo',
  z
    .object({
      runId: z.string(),
      state: z.enum(QA_RUN_VIDEO_STATES),
      reason: z.string().nullable().openapi({
        description:
          'Why there is no video (`none`), or what is missing from a `ready` one. A sentence for people. Null with `none` when the run is older than recording.',
      }),
      durationMs: z.number(),
      sizeBytes: z.number(),
      parts: z
        .array(
          z.object({
            index: z.number().int(),
            startMs: z.number(),
            durationMs: z.number(),
            sizeBytes: z.number(),
            width: z.number(),
            height: z.number(),
            contentType: z.string(),
            url: z.string().openapi({
              description:
                'Path on this server. Has a ticket when the caller is signed in, so a video element can load it.',
            }),
          }),
        )
        .openapi({
          description: 'The files of the video, in order. Empty unless `state` is `ready`.',
        }),
      cases: z.array(z.object({ caseId: z.string(), ranges: z.array(CaseRange) })).openapi({
        description:
          'When each case was tested, from the first browser action after the previous verdict to its own.',
      }),
      pauses: z
        .array(Range)
        .openapi({ description: 'Stretches in which the agent did nothing in the browser.' }),
      urlsExpireAt: z.number().nullable(),
      deletedAt: z.number().nullable(),
    })
    .openapi({
      description:
        'The recording of a QA run. All times in `cases` and `pauses` are offsets in ms into the whole video.',
    }) satisfies z.ZodType<QaRunVideo>,
);

registerPath({
  method: 'get',
  path: BASE,
  tags: TAGS,
  summary: 'Read the video of a QA run',
  description:
    'Readable by whoever may read the screenshots of the run: the owner of its session, readers of the session whose Finalize run it tested (when that session is gone, whoever started the run, and Admins), and for a readiness check everyone in the project. A `qa_update` event with action `video_updated` is sent when `state` changes.',
  request: { params },
  responses: {
    200: { description: 'The video, or why there is none.', content: json(QaRunVideoSchema) },
    404: err('QA run not found.'),
  },
});

registerPath({
  method: 'get',
  path: `${BASE}/parts/{index}`,
  tags: TAGS,
  summary: 'Download a file of a QA run video',
  description: 'Supports a single byte range.',
  request: {
    params: params.extend({ index: z.string() }),
    query: z.object({
      ticket: z.string().optional().openapi({ description: 'Part of the `url` of the file.' }),
    }),
  },
  responses: {
    200: { description: 'The whole file.', content: video },
    206: { description: 'The requested range.', content: video },
    404: err('QA run or file not found.'),
    410: err('The video has expired.'),
    416: { description: 'The range is outside the file.' },
    503: err('The artifact storage is unavailable.'),
  },
});
