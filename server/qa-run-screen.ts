/**
 * Which screen a QA run's browser has to have now. The server works it out from
 * the run itself, so it does not depend on the agent remembering it: cases are
 * tested in the run's order and posting a verdict ends a case, so the case being
 * tested is the first one without a result.
 */
import { qaScreenDevice, qaScreenSizeLabel, qaScreenSizeOf } from '../shared/utils/qaScreenSize.js';
import type { BrowserScreen } from './browser-screen.js';
import { withDbHandle } from './db.js';
import { qaEnvironmentRunDb } from './qa-run-preview-target.js';
import { currentQaRunCase } from './qa-status.js';

/**
 * The screen for the next browser step of this session. Null, the browser's own
 * size, for desktop cases and for every session that is not a running QA run.
 */
export function qaRunScreen(sessionId: string): BrowserScreen | null {
  const org = qaEnvironmentRunDb(sessionId);
  const run = org.stmts.getQaRunBySession.get(sessionId);
  if (run?.status !== 'running') return null;
  const current = withDbHandle(org, () => currentQaRunCase(run));
  const size = qaScreenSizeOf(current?.screen_size);
  const device = qaScreenDevice(size);
  return device && { name: size, label: `${qaScreenSizeLabel(size)}, touch`, ...device };
}
