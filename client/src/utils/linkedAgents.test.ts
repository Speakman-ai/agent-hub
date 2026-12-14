import { describe, expect, it, vi } from 'vitest';

vi.mock('./codeMode', () => ({ isDesktopLocalUi: () => true }));

import { hubRowForLocalAgent, linkedChatPlace, pairedLocalAgentId } from './linkedAgents';

const hubDev = 'hub~0123456789ab~acme-app-dev';
const projects = [
  {
    remoteLink: { gateway: true },
    agents: [
      { id: hubDev, role: 'dev' },
      { id: 'hub~0123456789ab~acme-app-qa', role: 'qa' },
      { id: 'acmeapp-dev', local: true, role: 'dev' },
    ],
  },
];

describe('linked agent rows', () => {
  it('holds a local dev agent whose id differs from the Hub dev agent', () => {
    expect(pairedLocalAgentId(projects, hubDev)).toBe('acmeapp-dev');
    expect(hubRowForLocalAgent(projects, 'acmeapp-dev')).toBe(hubDev);
    expect(pairedLocalAgentId(projects, 'hub~0123456789ab~acme-app-qa')).toBeNull();
  });

  it('ignores an inactive Hub dev agent, as the sidebar does', () => {
    const withInactive = [
      {
        ...projects[0],
        agents: [
          ...projects[0].agents,
          { id: 'hub~0123456789ab~acme-old-dev', role: 'dev', active: false },
        ],
      },
    ];
    expect(pairedLocalAgentId(withInactive, hubDev)).toBe('acmeapp-dev');
    expect(hubRowForLocalAgent(withInactive, 'acmeapp-dev')).toBe(hubDev);
  });

  it('leaves unlinked projects alone', () => {
    const unlinked = [{ ...projects[0], remoteLink: null }];
    expect(pairedLocalAgentId(unlinked, hubDev)).toBeNull();
    expect(hubRowForLocalAgent(unlinked, 'acmeapp-dev')).toBeNull();
  });
});

describe('linkedChatPlace', () => {
  const linked = projects[0];

  it("names a Hub agent's session and a runner row Hub", () => {
    expect(linkedChatPlace(linked, { agent_id: hubDev })).toBe('hub');
    expect(linkedChatPlace(linked, { agent_id: 'acmeapp-dev', hub_runner_session: true })).toBe(
      'hub',
    );
  });

  it("names the project's own agent's session Local", () => {
    expect(linkedChatPlace(linked, { agent_id: 'acmeapp-dev' })).toBe('local');
  });

  it('is null outside a linked project or without a session', () => {
    expect(linkedChatPlace({ remoteLink: null }, { agent_id: 'acmeapp-dev' })).toBeNull();
    expect(linkedChatPlace(linked, null)).toBeNull();
  });
});
