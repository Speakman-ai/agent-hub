/**
 * The words in the update dialogs, as plain data so tests can read them and
 * main hands them to `dialog.showMessageBox`. Button order matters: index 0 is
 * the default, `cancelId` is what Escape picks.
 */
import type { UpdateState } from './app-updater.js';
import { summarizeNames, type EditorUnsaved, type RunningTurn } from './update-restart.js';

export interface UpdateDialog {
  type: 'info' | 'question' | 'warning';
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
}

function info(message: string, detail: string): UpdateDialog {
  return { type: 'info', message, detail, buttons: ['OK'], defaultId: 0, cancelId: 0 };
}

/** Restart now (0) or Later (1). */
export function readyDialog(version: string, note: string | null): UpdateDialog {
  const items = note ? note.split('\n').filter(Boolean) : [];
  const lines = [
    ...(items.length === 1 ? [`What is new: ${items[0]}`, ''] : []),
    ...(items.length > 1 ? ['What is new:', ...items.map((i) => `\u2022 ${i}`), ''] : []),
    'Restart now to finish updating, or choose Later and it installs the next time you quit Agent Hub.',
  ];
  return {
    type: 'info',
    message: `Agent Hub ${version} is ready to install`,
    detail: lines.join('\n'),
    buttons: ['Restart now', 'Later'],
    defaultId: 0,
    cancelId: 1,
  };
}

/** What Help > Check for Updates shows; null when the ready prompt already covers it. */
export function manualCheckDialog(state: UpdateState, currentVersion: string): UpdateDialog | null {
  switch (state.status) {
    case 'up-to-date':
      return info('Agent Hub is up to date', `You have version ${currentVersion}.`);
    case 'downloading':
      return info(
        `Downloading Agent Hub ${state.version}`,
        'The update downloads in the background. You will be asked to restart when it is ready.',
      );
    case 'ready':
      return null;
    case 'disabled':
      return info('Automatic updates are off', state.message);
    case 'error':
      return {
        ...info('Could not check for updates', state.message),
        type: 'warning',
      };
    default:
      return info('Checking for updates', 'Agent Hub is still checking. Try again in a moment.');
  }
}

function sessionLabel(t: RunningTurn): string {
  return t.name ? `"${t.name}"` : `session ${t.sessionId.slice(0, 8)}`;
}

/** Save all and restart (0) or Cancel (1). */
export function unsavedDialog(editors: EditorUnsaved[]): UpdateDialog {
  const files = editors.flatMap((e) => e.files);
  return {
    type: 'warning',
    message:
      files.length === 1
        ? 'A file in Code mode has unsaved changes'
        : `${files.length} files in Code mode have unsaved changes`,
    detail: `${summarizeNames(files)}\n\nSave them before Agent Hub restarts to install the update?`,
    buttons: ['Save all and restart', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  };
}

export function saveFailedDialog(editors: EditorUnsaved[]): UpdateDialog {
  const files = editors.flatMap((e) => e.files);
  return {
    ...info(
      'Some files are still unsaved',
      `${summarizeNames(files)}\n\nSave or close them in Code mode, then restart from Help > Check for Updates.`,
    ),
    type: 'warning',
  };
}

/** Restart anyway (0) or Cancel (1). */
export function unreachableEditorsDialog(count: number): UpdateDialog {
  return {
    type: 'warning',
    message:
      count === 1
        ? 'Could not check a Code mode window for unsaved files'
        : `Could not check ${count} Code mode windows for unsaved files`,
    detail: 'Its editor did not answer. Restarting may lose unsaved changes there.',
    buttons: ['Restart anyway', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  };
}

/** Restart when they finish (0), Restart now (1), Cancel (2). */
export function runningTurnsDialog(turns: RunningTurn[] | null): UpdateDialog {
  if (turns === null) {
    return {
      type: 'question',
      message: 'Could not check for agent turns running on this computer',
      detail:
        'If one is running, restarting now stops it. Agent Hub can wait and restart once it confirms none is running.',
      buttons: ['Restart when finished', 'Restart now', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
    };
  }
  const names = summarizeNames(turns.map(sessionLabel), 3);
  return {
    type: 'question',
    message:
      turns.length === 1
        ? 'An agent turn is running on this computer'
        : `${turns.length} agent turns are running on this computer`,
    detail: `${names}\n\nRestarting now stops ${turns.length === 1 ? 'it' : 'them'}. Agent Hub can wait and restart when ${turns.length === 1 ? 'it finishes' : 'they finish'}.`,
    buttons: ['Restart when finished', 'Restart now', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
  };
}

/** Quit (0) or Cancel (1), for a normal quit while an update is staged. */
export function quitWithTurnsDialog(turns: RunningTurn[] | null): UpdateDialog {
  if (turns === null) {
    return {
      type: 'warning',
      message: 'Quit without knowing whether agent turns are running?',
      detail:
        'Agent Hub could not check for running turns. Quitting stops any that are running and installs the downloaded update.',
      buttons: ['Quit', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    };
  }
  const names = summarizeNames(turns.map(sessionLabel), 3);
  return {
    type: 'warning',
    message:
      turns.length === 1
        ? 'Quit while an agent turn is running?'
        : `Quit while ${turns.length} agent turns are running?`,
    detail: `${names}\n\nQuitting stops ${turns.length === 1 ? 'it' : 'them'} and installs the downloaded update.`,
    buttons: ['Quit', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  };
}

/** Restart now could not go ahead; nothing was stopped. */
export function installFailedDialog(message: string): UpdateDialog {
  return {
    ...info(
      'The update could not be installed yet',
      `${message}\n\nAgent Hub keeps running. It tries again on the next update check, or use Help > Check for Updates.`,
    ),
    type: 'warning',
  };
}

/** Save All (0), Don't Save (1) or Cancel (2), before closing a Code mode window or quitting. */
export function closeUnsavedDialog(editors: EditorUnsaved[], quitting: boolean): UpdateDialog {
  const files = editors.flatMap((e) => e.files);
  return {
    type: 'warning',
    message:
      files.length === 1
        ? 'A file in Code mode has unsaved changes'
        : `${files.length} files in Code mode have unsaved changes`,
    detail: `${summarizeNames(files)}\n\nSave them before ${
      quitting ? 'Agent Hub quits' : 'the window closes'
    }? Changes you do not save are lost.`,
    buttons: ['Save All', "Don't Save", 'Cancel'],
    defaultId: 0,
    cancelId: 2,
  };
}

/** Close anyway (0) or Cancel (1). */
export function closeUnreachableDialog(count: number, quitting: boolean): UpdateDialog {
  return {
    type: 'warning',
    message:
      count === 1
        ? 'Could not check a Code mode window for unsaved files'
        : `Could not check ${count} Code mode windows for unsaved files`,
    detail: `Its editor did not answer. ${quitting ? 'Quitting' : 'Closing'} may lose unsaved changes there.`,
    buttons: [quitting ? 'Quit anyway' : 'Close anyway', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  };
}

/** After Save All left files unsaved; the close or quit stops. */
export function closeSaveFailedDialog(editors: EditorUnsaved[]): UpdateDialog {
  const files = editors.flatMap((e) => e.files);
  return {
    ...info(
      'Some files are still unsaved',
      `${summarizeNames(files)}\n\nSave or close them in Code mode, then try again.`,
    ),
    type: 'warning',
  };
}
