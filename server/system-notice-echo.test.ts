import { describe, expect, it } from 'vitest';
import { findEchoedSystemNotice } from './system-notice-echo.js';
import { buildEngineFailoverNotice } from './engine-failover.js';
import { buildTurnErrorHaltNotice } from './turn-error.js';

const notice = buildTurnErrorHaltNotice('API Error: 400 something specific went wrong', 0);

describe('findEchoedSystemNotice', () => {
  it('matches a system notice copied with collapsed whitespace', () => {
    const pasted = notice.replace(/\s+/g, ' ');
    expect(findEchoedSystemNotice(pasted, [{ role: 'system', content: notice }])).toBe(notice);
  });

  it('matches with markdown markers stripped by a rendered-text copy', () => {
    const pasted = notice.replace(/\*\*|^> /gm, '');
    expect(findEchoedSystemNotice(pasted, [{ role: 'system', content: notice }])).toBe(notice);
  });

  it('matches a short notice too', () => {
    const short = 'Run cancelled';
    expect(findEchoedSystemNotice(`${short}\n`, [{ role: 'system', content: short }])).toBe(short);
  });

  it('ignores user and assistant rows, empty text and the person’s own words', () => {
    expect(findEchoedSystemNotice(notice, [{ role: 'assistant', content: notice }])).toBeNull();
    expect(findEchoedSystemNotice('  ', [{ role: 'system', content: '' }])).toBeNull();
    expect(
      findEchoedSystemNotice('Continue', [{ role: 'system', content: 'Run cancelled' }]),
    ).toBeNull();
    expect(
      findEchoedSystemNotice(`why? ${notice}`, [{ role: 'system', content: notice }]),
    ).toBeNull();
  });

  it('matches a rendered copy of an engine failover notice', () => {
    const failover = buildEngineFailoverNotice({
      trigger: 'engine-auth',
      fromEngine: 'claude-code',
      fromModel: 'claude-opus-5-6',
      toEngine: 'codex-cli',
      toModel: 'gpt-6-astra',
      errorText: 'API Error: 401 authentication_error',
    });
    expect(failover).toContain('(`gpt-6-astra`)');
    // What the page gives when copied: no markers, `(gpt-6-astra)` with no
    // spaces, the quote as its own line without `>`.
    const rendered = failover.replace(/\*\*|`/g, '').replace(/^> /gm, '');
    expect(rendered).toContain('(gpt-6-astra)');
    const recent = [{ role: 'system', content: failover }];
    expect(findEchoedSystemNotice(rendered, recent)).toBe(failover);
    expect(findEchoedSystemNotice(rendered.replace(/\s+/g, ' '), recent)).toBe(failover);
    expect(findEchoedSystemNotice(`Why did this happen? ${rendered}`, recent)).toBeNull();
  });

  it('matches a rendered link by its label', () => {
    const notice = 'PR opened: [#42 Fix the picker](https://hub.test/pulls/42) for review.';
    const recent = [{ role: 'system', content: notice }];
    expect(findEchoedSystemNotice('PR opened: #42 Fix the picker for review.', recent)).toBe(
      notice,
    );
  });
});
