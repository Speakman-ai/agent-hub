import { describe, expect, it } from 'vitest';
import { backgroundActivityLabel, isBackgroundActivityEvent } from './backgroundActivity.js';

describe('backgroundActivityLabel', () => {
  it('names common tools in plain words', () => {
    expect(backgroundActivityLabel({ type: 'tool_use', tool: 'WebFetch', input: {} })).toBe(
      'Reading a page',
    );
    expect(
      backgroundActivityLabel({ type: 'tool_use', tool: 'Bash', input: { command: 'ls -la' } }),
    ).toBe('Running a command');
    expect(backgroundActivityLabel({ type: 'tool_use', tool: 'mcp__x__y' })).toBe('Using a tool');
    expect(backgroundActivityLabel({ type: 'browser_tool_activity' })).toBe('Using the browser');
    expect(backgroundActivityLabel({ type: 'thinking' })).toBe('Thinking');
  });

  it('names Hub wrappers by what they do', () => {
    const bash = (command: string) =>
      backgroundActivityLabel({ type: 'tool_use', tool: 'Bash', input: { command } });
    expect(bash('relay.sh start web web-dev "look into it"')).toBe('Starting a session');
    expect(bash('relay.sh send abc "any news?"')).toBe('Messaging a session');
    expect(bash('PROJECT_ID=web kanban-move-card.sh 12 Done')).toBe('Updating the board');
    expect(bash('google-mail.sh search is:unread')).toBe('Checking mail');
  });

  it('keeps the last label for events that say nothing new', () => {
    expect(backgroundActivityLabel({ type: 'tool_result', id: '1' })).toBeNull();
    expect(backgroundActivityLabel({ type: 'text', text: 'hi' })).toBeNull();
    expect(backgroundActivityLabel({ type: 'tool_use', tool: 'TodoWrite' })).toBeNull();
    expect(backgroundActivityLabel(null)).toBeNull();
    expect(isBackgroundActivityEvent({ type: 'tool_result' })).toBe(false);
    expect(isBackgroundActivityEvent({ type: 'tool_use', tool: 'Read' })).toBe(true);
  });
});
