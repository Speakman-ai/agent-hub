/** Zod + OpenAPI contract of the per-project log settings. */
import { z, registerComponent, registerPath } from '../openapi/registry.js';
import {
  LOG_SPIKE_FACTOR,
  LOG_SPIKE_THRESHOLD,
  LOG_SPIKE_WINDOW_MINUTES,
} from '../../shared/utils/logIssueSignal.js';

const { min, max } = LOG_SPIKE_THRESHOLD;
const RANGE = `spikeThreshold must be a whole number from ${min} to ${max}`;

export const LogSettingsPatch = registerComponent(
  'LogProjectSettings',
  z.object({
    spikeThreshold: z
      .number({ error: RANGE })
      .int(RANGE)
      .min(min, RANGE)
      .max(max, RANGE)
      .describe(
        `Fewest errors of one issue in ${LOG_SPIKE_WINDOW_MINUTES} minutes that can be a spike. It also has to be ${LOG_SPIKE_FACTOR} times as many as usual.`,
      ),
  }),
);

const ErrorResponse = registerComponent(
  'LogSettingsErrorResponse',
  z.object({ error: z.string() }),
);

const params = z.object({ projectId: z.string() });
const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { 'application/json': { schema } },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/logs/settings',
  tags: ['Logs'],
  summary: 'Get the log settings of a project',
  request: { params },
  responses: {
    200: json('Settings.', LogSettingsPatch),
    403: json('Insufficient role.', ErrorResponse),
    404: json('Project not found or not visible.', ErrorResponse),
  },
});

registerPath({
  method: 'patch',
  path: '/api/projects/{projectId}/logs/settings',
  tags: ['Logs'],
  summary: 'Change the log settings of a project',
  description: 'Requires Admin.',
  request: {
    params,
    body: { content: { 'application/json': { schema: LogSettingsPatch } } },
  },
  responses: {
    200: json('The stored settings.', LogSettingsPatch),
    400: json('Value out of range.', ErrorResponse),
    403: json('Insufficient role.', ErrorResponse),
    404: json('Project not found or not visible.', ErrorResponse),
  },
});
