/**
 * The getting-started walkthrough (`contributes.walkthroughs` in package.json)
 * and the commands its step buttons run. The desktop app opens it from the
 * Code mode tour through `OPEN_GETTING_STARTED`; it never opens on its own
 * (code-server-defaults.ts keeps walkthroughs off on install).
 */
import * as vscode from 'vscode';
import { OPEN_GETTING_STARTED } from '../../code-mode-editor-protocol.js';

export const WALKTHROUGH_ID = 'agentHub.gettingStarted';
/** VS Code names a contributed walkthrough `<publisher>.<name>#<id>`. */
export const WALKTHROUGH_REF = `agent-hub.agent-hub#${WALKTHROUGH_ID}`;

export const WALKTHROUGH_COMMANDS = {
  openGettingStarted: OPEN_GETTING_STARTED,
  walkthroughSidebar: 'agentHub.walkthrough.showSidebar',
  walkthroughSession: 'agentHub.walkthrough.showSession',
  walkthroughChanges: 'agentHub.walkthrough.showChanges',
} as const;

/** What each command runs. View focus commands also open the side bar. */
export const WALKTHROUGH_TARGETS: Record<string, [string, ...unknown[]]> = {
  [WALKTHROUGH_COMMANDS.openGettingStarted]: [
    'workbench.action.openWalkthrough',
    WALKTHROUGH_REF,
    false,
  ],
  [WALKTHROUGH_COMMANDS.walkthroughSidebar]: ['workbench.view.extension.agentHub'],
  [WALKTHROUGH_COMMANDS.walkthroughSession]: ['agentHub.session.focus'],
  [WALKTHROUGH_COMMANDS.walkthroughChanges]: ['agentHub.changes.focus'],
};

export function registerWalkthrough(context: vscode.ExtensionContext): void {
  for (const [command, [target, ...args]] of Object.entries(WALKTHROUGH_TARGETS)) {
    context.subscriptions.push(
      vscode.commands.registerCommand(command, () =>
        vscode.commands.executeCommand(target, ...args),
      ),
    );
  }
}
