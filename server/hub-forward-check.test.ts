import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askHubForwardRefusal } from './hub-forward-check.js';
import { setRemoteHubBridge, type RemoteHubBridge } from './remote-hubs.js';
import type { Project } from './types.js';
import type { ExtractedForward } from '../shared/utils/extractForwardBlocks.js';

const project = {
  id: 'shop',
  name: 'Shop',
  agents: [],
  remoteLink: { hubUrl: 'https://hub.test', projectId: 'hub-shop', gateway: true },
} as unknown as Project;
const forward = {
  projectId: 'hub-shop',
  agentId: 'hub-dev',
  cardId: 'card-1',
  prompt: 'Do it.',
} as ExtractedForward;

const fetchMock = vi.fn();
let prevBridge: ReturnType<typeof setRemoteHubBridge>;
let prevMode: string | undefined;

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  prevBridge = setRemoteHubBridge({
    available: () => true,
    request: (async (_op: string, args: { url: string }) => ({
      url: args.url,
      hubId: 'h',
      key: 'k',
    })) as RemoteHubBridge['request'],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setRemoteHubBridge(prevBridge);
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

const ask = () => askHubForwardRefusal(project, 's1', forward);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('askHubForwardRefusal', () => {
  it("returns the Hub's answer for the card", async () => {
    fetchMock.mockResolvedValueOnce(json({ refusal: { error: 'No card', code: 'x' } }));
    expect(await ask()).toBe('No card');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('https://hub.test/api/sessions/s1/forward-check');
    expect(JSON.parse(String(init.body))).toEqual({
      projectId: 'hub-shop',
      agentId: 'hub-dev',
      cardId: 'card-1',
    });
    fetchMock.mockResolvedValueOnce(json({ refusal: null }));
    expect(await ask()).toBeNull();
  });

  it('has no answer from a Hub without the route, or for a project with no Hub', async () => {
    fetchMock.mockResolvedValue(json({ error: 'Not found' }, 404));
    expect(await ask()).toBeUndefined();
    fetchMock.mockClear();
    const local = { ...project, remoteLink: null } as unknown as Project;
    expect(await askHubForwardRefusal(local, 's1', forward)).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
