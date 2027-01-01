/**
 * Wire types for a project's feature map (`.agent-hub/features.yaml`). The
 * server owns parsing and validation (`server/feature-map.ts`); web and mobile
 * use these to render the map.
 */

export const FEATURE_MAP_RELATIVE_PATH = '.agent-hub/features.yaml';

export interface FeatureEntry {
  /** Stable kebab-case id other tools reference (QA sweeps, Finalize evidence). */
  id: string;
  /** Name from the user's point of view, e.g. "Kanban board". */
  name: string;
  aliases: string[];
  description: string | null;
  /** Route a user (or the preview tool) opens first, e.g. `/settings`. */
  route: string | null;
  /** Whether the server answers the route only after signing in. Left out: not known. */
  requiresSignIn?: boolean;
  /** Its route is the sign-up page of the deployed app, at most one in a map. */
  signUp?: boolean;
  /** How a user reaches and uses the feature, in order. */
  steps: string[];
  /** Observable outcomes that prove the feature works. */
  proof: string[];
  /** Repo path globs the feature owns. */
  paths: string[];
}

export interface FeatureMapError {
  message: string;
  /** 1-based line in the YAML file, when it could be resolved. */
  line: number | null;
  /** Dotted path to the offending key, e.g. `features.3.steps`. */
  path: string | null;
}

/** `GET /api/projects/:projectId/features` response. */
export interface FeatureMapResponse {
  project_id: string;
  path: string;
  exists: boolean;
  content: string | null;
  features: FeatureEntry[];
  error: FeatureMapError | null;
}
