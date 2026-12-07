import { describe, expect, it } from 'vitest';
import { buildSkillBuilderModePreamble } from './skill-builder-mode-prompt.js';

const project = { id: 'acme', name: 'Acme' };

describe('Skill Builder preamble', () => {
  it('saves through the Hub API on a Hub-run session', () => {
    const text = buildSkillBuilderModePreamble({ project });
    expect(text).toContain('POST /api/projects/acme/skills');
    expect(text).not.toContain('AGENT_HUB_BOARD_URL');
  });

  it("saves to the Hub project through the desktop app's Hub gateway on a session on a machine", () => {
    const text = buildSkillBuilderModePreamble({ project, runsOnMachine: true });
    expect(text).toContain(
      'AGENT_HUB_URL="$AGENT_HUB_BOARD_URL" ah-api.sh POST "/api/projects/$AGENT_HUB_BOARD_PROJECT_ID/skills"',
    );
    expect(text).not.toContain('/api/projects/acme/skills');
  });
});
