import { describe, expect, it } from 'vitest';
import { extractAskBlocks } from './extractAskBlocks.js';
import { extractForwardBlocks } from './extractForwardBlocks.js';
import { extractPollerBlocks } from './sessionPoller.js';
import { splitUnfinishedModule } from './unfinishedModule.js';

const BODIES = {
  ask: '{"question":"Which one?","header":"Pick","options":[{"label":"A","description":"a","preview":"```js\\nx {\\n```"},{"label":"B","description":"b"}]}',
  forward: '{\n  "projectId": "app",\n  "agentId": "dev",\n  "prompt": "Say \\"hi\\" {now}"\n}',
  'credential-request': '{"requestId":"r","service":"S","fields":[{"key":"p","type":"password"}]}',
  poller: '{"pollerId":"p","task":"Check it","intervalMinutes":30,"durationMinutes":60}',
};

/** What a client has left after lifting complete cards. */
const lift = (text: string) =>
  extractForwardBlocks(extractPollerBlocks(extractAskBlocks(text).strippedText).strippedText)
    .strippedText;

describe('splitUnfinishedModule', () => {
  it.each(Object.entries(BODIES))('never shows any of a %s block as it streams', (kind, body) => {
    const block = `\`\`\`agenthub:${kind}\n${body}\n\`\`\``;
    const full = `Here you go.\n\n${block}`;
    const opened = full.indexOf(`agenthub:${kind}`) + `agenthub:${kind}`.length;
    for (let i = full.indexOf('```') + 3; i < full.length; i++) {
      const split = splitUnfinishedModule(lift(full.slice(0, i)), { live: true });
      expect(split.text.trim(), full.slice(0, i)).toBe('Here you go.');
      if (i >= opened) expect(split.module, full.slice(0, i)).toBe(kind);
    }
  });

  it('covers the tag form while it streams', () => {
    const full = `Ok. <agenthub:forward>${BODIES.forward}</agenthub:forward>`;
    for (let i = full.indexOf('<agenthub') + 9; i < full.length; i++) {
      expect(splitUnfinishedModule(lift(full.slice(0, i)), { live: true }).text).toBe('Ok.');
    }
  });

  it('reports a block the reply ended inside', () => {
    expect(splitUnfinishedModule('Pick.\n\n```agenthub:ask\n{"question":"Wh')).toEqual({
      text: 'Pick.',
      module: 'ask',
    });
  });

  it.each([
    ['no closer', `\`\`\`agenthub:poller\n${BODIES.poller}`, 'poller'],
    ['half a closing fence', `\`\`\`agenthub:ask\n${BODIES.ask}\n\`\``, 'ask'],
    ['half a closing tag', `<agenthub:forward>${BODIES.forward}</agenthub:fo`, 'forward'],
  ])('hides complete JSON with %s, streaming or stopped', (_name, block, module) => {
    const text = lift(`Ok.\n\n${block}`);
    expect(splitUnfinishedModule(text)).toEqual({ text: 'Ok.', module });
    expect(splitUnfinishedModule(text, { live: true })).toEqual({ text: 'Ok.', module });
  });

  it.each([
    ['an ordinary json block', 'Ok.\n\n```json\n{"port": 30'],
    ['an ordinary block with its closer', 'Ok.\n\n```json\n{"port": 30}\n```'],
    ['an example inside another block', 'Ok.\n\n````md\n```agenthub:ask\n{"question":'],
    ['the answer fence', '```agenthub:ask:answer\n{"askId":'],
    ['a mention in prose', 'Use a ```agenthub:ask block for that.'],
    ['a closed malformed block', '```agenthub:ask\n{"question": "x\n```\nMore prose.'],
    ['a closed block with the wrong shape', '```agenthub:ask\n{"a":1}\n```\n\nMore prose.'],
  ])('leaves %s alone', (_name, text) => {
    expect(splitUnfinishedModule(text, { live: true })).toEqual({ text, module: null });
    expect(splitUnfinishedModule(text)).toEqual({ text, module: null });
  });

  it('finds a block after an ordinary code block and after a malformed one', () => {
    const before = 'A\n\n```json\n{}\n```\n\n```agenthub:ask\n{"a":1}\n```\n\nB';
    expect(splitUnfinishedModule(`${before}\n\n\`\`\`agenthub:poller\n{"task`)).toEqual({
      text: before,
      module: 'poller',
    });
  });
});
