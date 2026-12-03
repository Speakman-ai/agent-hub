/**
 * A session of a local project linked to a remote Hub is told it runs locally
 * and where the project's board, wiki, notes and memory live, so it does not
 * search the desktop app's data dir for them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildEnrichedPrompt } from './chat.js';
import { configureRemoteWikiProjectResolver, clearRemoteWikiCache } from './remote-wiki-context.js';
import { formatLinkedRemotePromptSection } from './remote-board-link.js';
import type { Project } from './types.js';

type PromptProject = Parameters<typeof buildEnrichedPrompt>[0];
type PromptAgent = Parameters<typeof buildEnrichedPrompt>[1];

const link = {
  hubId: 'h1',
  hubUrl: 'https://hub.example.com',
  projectId: 'acme',
  projectName: 'Acme',
  gitRemoteName: 'agenthub',
  linkedAt: '2026-12-01T00:00:00.000Z',
};
const linked = {
  id: 'local-acme',
  name: 'acme',
  cwd: '/tmp/acme',
  ahw: '/tmp/acme',
  workInPlace: true,
  agents: [],
  remoteLink: link,
} as unknown as Project;
const plain = { ...linked, id: 'plain', remoteLink: undefined } as unknown as Project;
const agent = { id: 'a', name: 'A' } as PromptAgent;
let prevMode: string | undefined;

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  clearRemoteWikiCache();
  configureRemoteWikiProjectResolver((id) =>
    id === linked.id ? linked : id === plain.id ? plain : null,
  );
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
});

afterEach(() => {
  vi.unstubAllGlobals();
  configureRemoteWikiProjectResolver(() => null);
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

describe('linked local session prompt', () => {
  it('names the remote Hub and the wrappers for notes and memory', () => {
    const text = formatLinkedRemotePromptSection(link);
    expect(text).toContain('## This Session Runs Locally');
    expect(text).toContain('hub.example.com');
    expect(text).toContain('`acme`');
    expect(text).toContain('notes.sh memory');
    expect(text).toContain('remote-hub-keys.json');
  });

  it('is in the prompt of a linked project only', () => {
    const linkedPrompt = buildEnrichedPrompt(linked as unknown as PromptProject, agent);
    expect(linkedPrompt).toContain('## This Session Runs Locally');
    expect(linkedPrompt).toContain('hub.example.com');
    const plainPrompt = buildEnrichedPrompt(plain as unknown as PromptProject, agent);
    expect(plainPrompt).not.toContain('## This Session Runs Locally');
  });

  it('is left out on a hosted Hub even when the project has a link', () => {
    delete process.env.AGENT_HUB_MODE;
    const text = buildEnrichedPrompt(linked as unknown as PromptProject, agent);
    expect(text).not.toContain('## This Session Runs Locally');
  });
});
