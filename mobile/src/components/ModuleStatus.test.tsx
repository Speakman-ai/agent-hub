import { describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

vi.mock('react-native', () => ({
  ActivityIndicator: nativeHost('ActivityIndicator'),
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
vi.mock('react-native-markdown-display', () => ({ default: nativeHost('Markdown') }));

const { default: StreamingMessage } = await import('./StreamingMessage');
const { splitModuleBlocks } = await import('../utils/moduleBlocks');
const { eventsToBlocks } = await import('../utils/sessionTailBlocks');

const POLLER = '{"pollerId":"p","task":"Check it","intervalMinutes":30,"durationMinutes":60}';
const ASK = '{"question":"Which?","options":[{"label":"A"},{"label":"B"}]}';

function markdownOf(content: string) {
  let renderer: any;
  act(() => {
    renderer = TestRenderer.create(<StreamingMessage content={content} />);
  });
  const hosts = (test: (n: any) => boolean) =>
    renderer.root.findAll((n: any) => typeof n.type === 'string' && test(n));
  return {
    text: hosts((n) => n.type === 'Markdown')[0].props.children,
    loading: hosts((n) => n.props.testID === 'module-loading').length,
  };
}

describe('a card the agent is still writing (mobile)', () => {
  it('streams a loading state instead of the JSON, then only the sentence', () => {
    const full = `Here.\n\n\`\`\`agenthub:poller\n${POLLER}\n\`\`\``;
    expect(markdownOf(full.slice(0, 60))).toEqual({ text: 'Here.', loading: 1 });
    expect(markdownOf(full)).toEqual({ text: 'Here.', loading: 0 });
  });

  it('keeps an ordinary JSON block', () => {
    const text = 'Here.\n\n```json\n{"port": 30';
    expect(markdownOf(text)).toEqual({ text, loading: 0 });
  });

  it('names the card a stopped reply left unfinished', () => {
    expect(splitModuleBlocks('Here.\n\n```agenthub:ask\n{"question":"Wh')).toEqual({
      text: 'Here.',
      module: 'ask',
    });
  });

  it('renders a question once, from its text or from the event that follows', () => {
    const text = `\`\`\`agenthub:ask\n${ASK}\n\`\`\``;
    const partial = { seq: 1, event: { type: 'assistant_text', text, partial: true } };
    const asks = (events: any[]) =>
      eventsToBlocks(events).filter((b: any) => b.kind === 'ask_question');
    const fromText = asks([partial]);
    expect(fromText).toHaveLength(1);
    expect(asks([partial, { seq: 2, event: (fromText[0] as any).event }])).toHaveLength(1);
  });
});
