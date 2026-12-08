/**
 * Zod schemas + OpenAPI registrations for `server/routes/project-transfer.ts`.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { ROW_KINDS } from '../project-transfer.js';

const ErrorResponse = registerComponent(
  'ProjectTransferError',
  z
    .object({
      error: z.string(),
      line: z
        .number()
        .int()
        .optional()
        .openapi({ description: 'Request line (1-based) that was refused.' }),
      position: z
        .number()
        .int()
        .optional()
        .openapi({ description: 'Bundle position whose row failed to apply.' }),
      code: z
        .string()
        .optional()
        .openapi({ description: '`import_failed` when the import failed on the server (500).' }),
    })
    .openapi({ description: 'Error envelope.' }),
);

const CountsSchema = z
  .object(Object.fromEntries(ROW_KINDS.map((k) => [k, z.number().int().optional()])))
  .openapi({ description: 'Row count per bundle line type.' });

export const ProjectTransferImportResultSchema = registerComponent(
  'ProjectTransferImportResult',
  z
    .object({
      bundleId: z.string(),
      status: z.enum(['completed', 'in_progress', 'already_imported']).openapi({
        description:
          '`in_progress`: the end line or some rows have not arrived yet; send them with the same header. `already_imported`: this project completed the bundle before, nothing was written.',
      }),
      received: z
        .number()
        .int()
        .optional()
        .openapi({ description: 'In progress only: rows of the bundle received so far.' }),
      expectedRows: z.number().int().nullable().optional().openapi({
        description: 'In progress only: row count from the end line, once it arrived.',
      }),
      missing: z
        .array(z.tuple([z.number().int(), z.number().int()]))
        .nullable()
        .optional()
        .openapi({
          description:
            'In progress only: row positions not received yet, as `[from, to]` ranges (first 20). Null until the end line has arrived.',
        }),
      inserted: CountsSchema,
      skipped: CountsSchema.openapi({
        description: 'Rows found already applied by an earlier, interrupted apply of this bundle.',
      }),
    })
    .openapi({ description: 'Outcome of applying a bundle (or a slice of one).' }),
);

const BundleBody = z.string().openapi({
  description:
    'NDJSON: a `header` line (`format: "agent-hub-project-transfer"`, `version`, `bundleId`, `sourceProjectId`, `agents`, `counts`), then one line per row, each with `n`, its position in the bundle from 1 (`column`, `epic`, `phase`, `spec_item`, `card` with its column name, `card_comment`, `card_blocker`, `wiki_page`, `session`, `session_agent`, `message`, `message_event`), then an `end` line with the bundle id and the number of lines before it, header included.',
});

const ProjectParams = z.object({ projectId: z.string() });

const roleError = {
  description: 'Caller is not an Owner or Admin.',
  content: { 'application/json': { schema: ErrorResponse } },
};
const notFound = {
  description: 'Project not found.',
  content: { 'application/json': { schema: ErrorResponse } },
};

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/transfer/export',
  tags: ['Projects'],
  summary: 'Export the project board, epics, wiki and sessions as a transfer bundle',
  description:
    'Streams NDJSON page by page. Includes columns, cards with comments and blockers, epics with phases and spec items, wiki pages, and sessions with agents, messages and tool-call events. Leaves out worktrees and git state, files kept on disk or in S3 (artifacts, wiki files), credentials and secrets, and preview, Finalize and review history. Reads one database snapshot, so rows changed while it streams do not make the bundle inconsistent. A stream without an `end` line was cut short.',
  request: {
    params: ProjectParams,
    query: z.object({
      bundleId: z.string().optional().openapi({
        description:
          'Bundle id to stamp on the export. A new UUID when omitted. Exporting again under the same id produces a new export run: an import of that id that has not started applying restarts from the new export, and one that has is refused with 409.',
      }),
    }),
  },
  responses: {
    200: {
      description: 'The bundle.',
      content: { 'application/x-ndjson': { schema: BundleBody } },
    },
    400: {
      description: 'Malformed bundleId.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    401: { description: 'Not authenticated.' },
    403: roleError,
    404: notFound,
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/transfer/import',
  tags: ['Projects'],
  summary: 'Apply a transfer bundle to an existing project',
  description:
    'Reads the body as a stream and stages its rows by bundle position. Slices may come in any order and overlap, each request starting with the header; nothing is written to the project until the `end` line and every position before it have arrived. The bundle is then applied in position order, one transaction per chunk; an interrupted apply resumes on the next request for the bundle. Every row gets a new id derived from the bundle id and this project, and every reference (card to epic, phase, session; blocker; spec item; session to card, epic and parent session; epic manager session) is remapped. Rows are appended: columns match by name (new ones keep their source order, color and creation time, after existing columns), positions go below existing ones, a taken wiki slug gets an `-imported` suffix, and nothing existing is changed. Authorship naming a user who is not a member here falls to the importing user. Each source agent is matched to a target agent (same id, then role, then name, then the first agent), and every field naming it follows: session and roster agents, message authors, card assignees, and comment and wiki authors written by that agent; names that are no source agent stay as they are. Links to support tickets are dropped. Imported epics do not run autonomously. Until complete the response lists the missing positions. A newer export run of the same bundle id restarts staging if nothing was applied yet; a request still carrying the replaced run, or an older run, is refused. Re-sending a completed bundle writes nothing.',
  request: {
    params: ProjectParams,
    query: z.object({
      runnerMachineId: z
        .string()
        .regex(/^[A-Za-z0-9._:-]{1,128}$/)
        .optional()
        .openapi({
          description:
            "Desktop app uploads: the caller's own desktop machine the bundle's sessions ran on. Imported sessions then run on that machine (`runner_kind` `desktop`), list under Local for it, and belong to the caller. Refused with 409 unless the machine is connected to this Hub as the caller's runner or the caller already ran sessions on it here.",
        }),
      runnerMachineName: z.string().max(255).optional().openapi({
        description:
          'Display name for that machine, used only when this Hub has no name for it yet.',
      }),
    }),
    body: { required: true, content: { 'application/x-ndjson': { schema: BundleBody } } },
  },
  responses: {
    200: {
      description: 'Bundle completed, or already imported before.',
      content: { 'application/json': { schema: ProjectTransferImportResultSchema } },
    },
    202: {
      description:
        'Slice staged; the bundle is applied once the end line and every row have arrived.',
      content: { 'application/json': { schema: ProjectTransferImportResultSchema } },
    },
    400: {
      description:
        'Malformed bundle, line or `runnerMachineId`, or a row that failed to apply (`position`). Chunks applied before it stay applied.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    401: { description: 'Not authenticated.' },
    403: roleError,
    404: notFound,
    409: {
      description:
        "`runnerMachineId` is not one of the caller's desktop machines; the staged rows include sessions (header counts are not trusted) and this project has no agents to own them, checked before anything is applied; a position resent with different content; an end line contradicting an earlier one; a re-export of a bundle id whose import already started applying; or a request whose export run was replaced by a newer one.",
      content: { 'application/json': { schema: ErrorResponse } },
    },
    413: {
      description: 'A single line exceeds 64 MB (UTF-8 bytes), refused while it is still arriving.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    415: {
      description: 'Body is not application/x-ndjson.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    500: {
      description:
        'The import failed on this server. `error` is `Import failed: <cause>`, one line with server file paths removed, and `code` is `import_failed`. Staged rows and applied chunks stay, so resending the bundle resumes.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});
