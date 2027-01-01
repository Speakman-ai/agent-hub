/**
 * What the visit counter on the production edge reports to the Hub: counts, and nothing
 * else. Imported by both, so it imports nothing of the Hub.
 */
import { z } from 'zod';

/**
 * Where a visit came from:
 *   - `referrer`: another site, by its host;
 *   - `campaign`: a campaign tag on the address people opened, whatever site it was on;
 *   - `direct`: neither, such as a typed address, a bookmark or most mail programs;
 *   - `other`: a source whose name is not kept.
 */
export const SOURCE_KINDS = ['referrer', 'campaign', 'direct', 'other'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

const App = {
  org: z.string().min(1).max(200),
  project: z.string().min(1).max(200),
  /** UTC day, `YYYY-MM-DD`. */
  day: z.iso.date(),
};
const count = z.number().int().min(0).max(1_000_000_000);

const SourceCountSchema = z.object({
  ...App,
  kind: z.enum(SOURCE_KINDS),
  /** Empty for `direct` and `other`. */
  name: z.string().regex(/^[a-z0-9._+-]{0,100}$/),
  visits: count,
  /** Null while the app has no sign-up page the edge knows of. */
  signUps: count.nullable(),
});

const LandingCountSchema = z.object({
  ...App,
  /** As `landingPage` gives it. Empty for one whose name is not kept. */
  page: z.string().regex(/^(?:\/[a-z0-9._~-]{0,41}(?:\/\*)?)?$/),
  visits: count,
});

/** Rows of one batch, sources and landing pages each. */
export const BATCH_ROWS = 5_000;

export const VisitBatchSchema = z.object({
  /** The same each time the batch is sent, so the Hub counts it once. */
  id: z.uuid(),
  sources: z.array(SourceCountSchema).max(BATCH_ROWS),
  landings: z.array(LandingCountSchema).max(BATCH_ROWS),
});

export type SourceCount = z.infer<typeof SourceCountSchema>;
export type LandingCount = z.infer<typeof LandingCountSchema>;
export type VisitBatch = z.infer<typeof VisitBatchSchema>;
