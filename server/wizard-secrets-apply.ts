/**
 * Shared secrets persistence for setup wizards (preview + finalize).
 */
import {
  listRawPreviewSecretRows,
  parseDotEnv,
  replacePreviewSecrets,
  replacePreviewSecretsMixed,
  PreviewSecretValidationError,
  type PreviewSecretInput,
} from './preview/preview-secrets-store.js';
import { codeRunningSecretNames } from './dev-server-command-policy.js';

export interface WizardApplySecrets {
  env: string;
  mode?: 'merge' | 'replace';
  defaultKind?: 'plain' | 'secret';
}

export type WizardSecretsApplyResult =
  | { ok: true; secretsImported: number }
  | { ok: false; statusCode: number; error: string; code?: string };

export function validateWizardSecrets(
  secrets: WizardApplySecrets | undefined,
): WizardSecretsApplyResult {
  if (!secrets || typeof secrets.env !== 'string') {
    return { ok: true, secretsImported: 0 };
  }
  const rawMode = secrets.mode;
  if (rawMode !== undefined && rawMode !== 'merge' && rawMode !== 'replace') {
    return { ok: false, statusCode: 400, error: 'secrets.mode must be "merge" or "replace"' };
  }
  try {
    const parsed = parseDotEnv(secrets.env);
    return { ok: true, secretsImported: parsed.length };
  } catch (err) {
    if (err instanceof PreviewSecretValidationError) {
      return { ok: false, statusCode: err.statusCode, error: err.message };
    }
    throw err;
  }
}

/**
 * Write a wizard's secrets. `codeRunningAllowed` is the caller's
 * `executionWriteRefusal` answer (or its wizard-session exception): without
 * it, a value for a name that runs code in the dev server is refused.
 */
export function applyWizardSecrets(
  projectId: string,
  secrets: WizardApplySecrets | undefined,
  actorUserId: string | null,
  codeRunningAllowed: boolean,
): WizardSecretsApplyResult {
  if (!secrets || typeof secrets.env !== 'string') {
    return { ok: true, secretsImported: 0 };
  }
  const rawMode = secrets.mode;
  if (rawMode !== undefined && rawMode !== 'merge' && rawMode !== 'replace') {
    return { ok: false, statusCode: 400, error: 'secrets.mode must be "merge" or "replace"' };
  }
  const mode = rawMode === 'replace' ? 'replace' : 'merge';
  const defaultKind = secrets.defaultKind === 'plain' ? 'plain' : 'secret';
  try {
    const parsed = parseDotEnv(secrets.env);
    const codeRunning = codeRunningSecretNames(parsed.map((p) => p.key));
    if (!codeRunningAllowed && codeRunning.length > 0) {
      return {
        ok: false,
        statusCode: 403,
        code: 'dev_server_command_requires_person',
        error: `${codeRunning.join(', ')} would run code in the dev server; an Admin must set it in project settings.`,
      };
    }
    const inputs: PreviewSecretInput[] = parsed.map((p) => ({
      ...p,
      kind: p.kind ?? defaultKind,
    }));
    if (mode === 'merge') {
      const existingRaw = listRawPreviewSecretRows(projectId);
      replacePreviewSecretsMixed(projectId, inputs, existingRaw, actorUserId);
    } else {
      replacePreviewSecrets(projectId, inputs, actorUserId);
    }
    return { ok: true, secretsImported: inputs.length };
  } catch (err) {
    if (err instanceof PreviewSecretValidationError) {
      return { ok: false, statusCode: err.statusCode, error: err.message };
    }
    throw err;
  }
}
