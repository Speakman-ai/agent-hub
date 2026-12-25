/**
 * Everything the guided QA setup session starts from: what Finalize QA would
 * boot, how ready the project is, and what the repository says about its data
 * and web interface (`qa-setup-scan.ts`).
 */
import type { DbHandle } from './db.js';
import { collectDevServerSetupDraft, type DevServerSetupDraft } from './dev-server-setup-draft.js';
import { isDevServerConfigured, type DevServerConfig } from './dev-server-config.js';
import type { PreviewConfig } from './deploy/deploy-preview-config.js';
import { defaultBranchCommit, readFinalizeQaSetup } from './finalize/qa-setup.js';
import { listQaEnvironments } from './qa-environments.js';
import { loadQaReadiness } from './qa-readiness.js';
import { scanQaSetupRepo, type QaSetupScan } from './qa-setup-scan.js';
import type { Project } from './types.js';
import {
  finalizeQaMode,
  type FinalizeQaMode,
  type FinalizeQaSetupWire,
} from '../shared/utils/finalizeQa.js';
import type { QaReadinessState } from '../shared/utils/qaReadiness.js';

export interface QaSetupDraft extends QaSetupScan {
  cwd: string;
  /** What QA boots, and what keeps it from running. */
  environment: FinalizeQaSetupWire;
  /** The `preview:` stack. It is what QA uses when there is one. */
  preview: PreviewConfig | null;
  /** The saved `prEnv.devServer`, when a start command is set. */
  devServer: DevServerConfig | null;
  /** Start command, port and README guesses. Only when there is nothing to boot. */
  devServerScan: DevServerSetupDraft | null;
  /** The QA logins that are saved already. */
  accounts: Array<{ label: string; username: string; hasPassword: boolean }>;
  readiness: Pick<QaReadinessState, 'level' | 'outOfDate' | 'canTurnOn' | 'gap'>;
  qaMode: FinalizeQaMode;
}

/** The project passes already, so there is nothing to set up. */
export function qaSetupIsDone(draft: Pick<QaSetupDraft, 'readiness'>): boolean {
  return draft.readiness.canTurnOn && !draft.readiness.outOfDate;
}

export async function collectQaSetupDraft(org: DbHandle, project: Project): Promise<QaSetupDraft> {
  const cwd = project.cwd!;
  const { setup, preview } = await readFinalizeQaSetup(
    project,
    await defaultBranchCommit(project),
    org,
  );
  const { level, outOfDate, canTurnOn, gap } = await loadQaReadiness(org, project);
  const saved = project.prEnv?.devServer;
  const devServer = isDevServerConfigured(saved) ? (saved as DevServerConfig) : null;
  return {
    cwd,
    ...scanQaSetupRepo(cwd),
    environment: setup,
    preview,
    devServer,
    devServerScan: preview || devServer ? null : collectDevServerSetupDraft(cwd),
    accounts: listQaEnvironments(project.id, 'finalize').flatMap((e) =>
      e.accounts.map(({ label, username, hasPassword }) => ({ label, username, hasPassword })),
    ),
    readiness: { level, outOfDate, canTurnOn, gap },
    qaMode: finalizeQaMode(project.finalizeQa),
  };
}
