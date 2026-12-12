import type * as vscode from 'vscode';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { commands, memento, mockState, resetVscodeMock } from '../test/vscode-mock.js';
import { isEditorCommand } from '../../code-mode-editor-protocol.js';
import {
  registerWalkthrough,
  WALKTHROUGH_COMMANDS,
  WALKTHROUGH_ID,
  WALKTHROUGH_REF,
} from './walkthrough.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
interface Step {
  id: string;
  title: string;
  description: string;
  media: { markdown?: string; image?: string; altText?: string };
  completionEvents?: string[];
}
const manifest = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
  publisher: string;
  name: string;
  contributes: {
    commands: Array<{ command: string }>;
    views: Record<string, Array<{ id: string }>>;
    walkthroughs: Array<{ id: string; title: string; steps: Step[] }>;
  };
};
const walkthrough = manifest.contributes.walkthroughs.find((w) => w.id === WALKTHROUGH_ID)!;
const viewIds = Object.values(manifest.contributes.views)
  .flat()
  .map((v) => v.id);
const commandLinks = (text: string) =>
  [...text.matchAll(/\]\(command:([\w.]+)\)/g)].map((m) => m[1]);

function activate() {
  const context = { subscriptions: [], workspaceState: memento() };
  registerWalkthrough(context as unknown as vscode.ExtensionContext);
  return context;
}

beforeEach(() => resetVscodeMock());

describe('getting-started walkthrough contribution', () => {
  it('has the sidebar, Session and Agent changes steps', () => {
    expect(walkthrough).toBeDefined();
    expect(WALKTHROUGH_REF).toBe(`${manifest.publisher}.${manifest.name}#${WALKTHROUGH_ID}`);
    expect(walkthrough.steps.map((s) => s.id)).toEqual(['sidebar', 'session', 'changes']);
  });

  it('gives every step a button the extension registers, and media that exists', () => {
    activate();
    const contributed = manifest.contributes.commands.map((c) => c.command);
    for (const step of walkthrough.steps) {
      const links = commandLinks(step.description);
      expect(links).toHaveLength(1);
      for (const id of links) {
        expect(contributed).toContain(id);
        expect(mockState.commands.has(id)).toBe(true);
      }
      expect(step.media.markdown).toBeTruthy();
      expect(existsSync(path.join(ROOT, step.media.markdown!))).toBe(true);
      expect(`${step.title}\n${step.description}`).not.toMatch(/[–—]/);
    }
  });

  it('ticks each step when its view opens, and only names views the extension has', () => {
    const events = Object.fromEntries(walkthrough.steps.map((s) => [s.id, s.completionEvents]));
    expect(events.session).toEqual(['onView:agentHub.session']);
    expect(events.changes).toEqual(['onView:agentHub.changes']);
    expect(events.sidebar).toContain(`onCommand:${WALKTHROUGH_COMMANDS.walkthroughSidebar}`);
    for (const event of Object.values(events).flat()) {
      const view = /^onView:(.+)$/.exec(event!)?.[1];
      if (view) expect(viewIds).toContain(view);
    }
  });
});

describe('walkthrough commands', () => {
  it("opens Agent Hub's walkthrough in the active group", async () => {
    activate();
    mockState.commands.set('workbench.action.openWalkthrough', vi.fn());
    commands.executeCommand.mockClear();
    await commands.executeCommand(WALKTHROUGH_COMMANDS.openGettingStarted);
    expect(commands.executeCommand).toHaveBeenCalledWith(
      'workbench.action.openWalkthrough',
      'agent-hub.agent-hub#agentHub.gettingStarted',
      false,
    );
  });

  it('step buttons open the sidebar and focus the Session and Agent changes views', async () => {
    activate();
    commands.executeCommand.mockClear();
    await commands.executeCommand(WALKTHROUGH_COMMANDS.walkthroughSession);
    await commands.executeCommand(WALKTHROUGH_COMMANDS.walkthroughChanges);
    expect(mockState.executed.map((e) => e.id)).toEqual([
      'agentHub.session.focus',
      'agentHub.changes.focus',
    ]);
  });

  it('the sidebar step opens the Agent Hub view container', async () => {
    activate();
    const show = vi.fn();
    mockState.commands.set('workbench.view.extension.agentHub', show);
    await commands.executeCommand(WALKTHROUGH_COMMANDS.walkthroughSidebar);
    expect(show).toHaveBeenCalledOnce();
  });

  it('lets the desktop app open the walkthrough over the bridge, never the raw command', () => {
    expect(isEditorCommand(WALKTHROUGH_COMMANDS.openGettingStarted)).toBe(true);
    expect(isEditorCommand('workbench.action.openWalkthrough')).toBe(false);
    for (const step of [
      WALKTHROUGH_COMMANDS.walkthroughSidebar,
      WALKTHROUGH_COMMANDS.walkthroughSession,
      WALKTHROUGH_COMMANDS.walkthroughChanges,
    ])
      expect(isEditorCommand(step)).toBe(false);
  });
});
