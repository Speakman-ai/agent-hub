/**
 * Wire types for a project's feature map (`.agent-hub/features.yaml`) and the
 * mapping from one feature entry to a QA case draft. The server owns parsing
 * and validation (`server/feature-map.ts`); web and mobile use these to render
 * the map and seed QA plan cases from it.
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

export interface FeatureQaCaseDraft {
  title: string;
  steps: string;
  expected: string;
}

/** Turn a feature entry into a QA case: its route and steps become the case steps, its proof the expected result. */
export function featureToQaCase(feature: FeatureEntry): FeatureQaCaseDraft {
  const stepLines: string[] = [];
  if (feature.route) stepLines.push(`Open ${feature.route}`);
  for (const s of feature.steps) {
    const trimmed = s.trim();
    if (trimmed) stepLines.push(trimmed);
  }
  const proofLines = feature.proof.map((p) => p.trim()).filter(Boolean);
  return {
    title: feature.name.trim() || feature.id,
    steps: stepLines.map((line, i) => `${i + 1}. ${line}`).join('\n'),
    expected: proofLines.map((line) => `- ${line}`).join('\n'),
  };
}
