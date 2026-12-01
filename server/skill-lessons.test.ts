import { describe, expect, it } from 'vitest';
import {
  addSkillLesson as addSkillLessonRaw,
  lessonSimilarity,
  reconcileSkillLessons,
  renderSkillLessons,
  resolveDedupThreshold,
  sameLessonText,
  suggestSimilarLessons,
  type SkillLessonEntry,
  type SkillLessonStore,
} from './skill-lessons.js';

const empty = (): SkillLessonStore => ({ skillId: 's', entries: [] });
const now = new Date('2026-08-01T12:00:00Z');

/** addSkillLesson for cases that must yield an entry. */
function addSkillLesson(
  ...args: Parameters<typeof addSkillLessonRaw>
): Exclude<ReturnType<typeof addSkillLessonRaw>, { kind: 'merge_target_invalid' }> {
  const res = addSkillLessonRaw(...args);
  if (res.kind === 'merge_target_invalid') throw new Error(`invalid merge target ${res.lessonId}`);
  return res;
}

describe('skill lessons render', () => {
  it('leaves a file without a section or lessons unchanged', () => {
    expect(renderSkillLessons('# Skill\n\nBody.  \n', empty())).toBe('# Skill\n\nBody.  \n');
  });

  it('keeps section prose, joins indented continuations, and stops at the next heading', () => {
    const md = [
      '# Skill',
      '## Learned Lessons',
      'Lessons approved by admins.',
      '- 2026-06-01: First line',
      '  continued here.',
      '* plain star bullet',
      '# Appendix',
      'end',
      '',
    ].join('\n');
    const { store, changed } = reconcileSkillLessons(md, empty(), { now });
    expect(changed).toBe(true);
    expect(store.entries.map((e) => e.text)).toEqual([
      'First line continued here.',
      'plain star bullet',
    ]);
    const out = renderSkillLessons(md, store);
    const [a, b] = store.entries;
    expect(out).toBe(
      [
        '# Skill',
        '## Learned Lessons',
        'Lessons approved by admins.',
        `- [${a!.id}] 2026-06-01: First line continued here.`,
        `- [${b!.id}] 2026-08-01: plain star bullet`,
        '',
        '# Appendix',
        'end',
        '',
      ].join('\n'),
    );
    // Rendered output reconciles to a no-op.
    expect(reconcileSkillLessons(out, store, { now }).changed).toBe(false);
  });

  it('does not treat ### subheadings as the end of the section', () => {
    const md = '## Learned Lessons\n- 2026-06-01: one\n### note\n- 2026-06-02: two\n';
    const { store } = reconcileSkillLessons(md, empty(), { now });
    expect(store.entries.map((e) => e.text)).toEqual(['one', 'two']);
  });
});

describe('skill lessons section boundaries', () => {
  it('ignores a fenced "## Learned Lessons" before the real section', () => {
    const md = [
      '# Skill',
      '```md',
      '## Learned Lessons',
      '- 2026-01-01: example only',
      '```',
      '',
      '## Learned Lessons',
      '- 2026-06-01: real lesson',
      '',
    ].join('\n');
    const { store } = reconcileSkillLessons(md, empty(), { now });
    expect(store.entries.map((e) => e.text)).toEqual(['real lesson']);
    const out = renderSkillLessons(md, store);
    expect(
      out.startsWith('# Skill\n```md\n## Learned Lessons\n- 2026-01-01: example only\n```\n'),
    ).toBe(true);
    expect(out).toContain(`- [${store.entries[0]!.id}] 2026-06-01: real lesson`);
  });

  it('does not end the section at a heading inside a fenced example', () => {
    const md = [
      '## Learned Lessons',
      '- 2026-06-01: before the example',
      '```md',
      '## Example',
      '```',
      '- 2026-06-02: after the example',
      '',
      '## Reference',
      'tail',
      '',
    ].join('\n');
    const first = reconcileSkillLessons(md, empty(), { now });
    expect(first.store.entries.map((e) => e.text)).toEqual([
      'before the example',
      'after the example',
    ]);
    const out = renderSkillLessons(md, first.store);
    expect(out.endsWith('\n\n## Reference\ntail\n')).toBe(true);
    // Nothing is retired on the next pass.
    const second = reconcileSkillLessons(out, first.store, { now });
    expect(second.store.entries.every((e) => e.status === 'active')).toBe(true);
  });

  it('treats ``` lines inside a ```` fence as content, not a closing fence', () => {
    const md = [
      '# Skill',
      '````md',
      'A SKILL.md showing a fenced lessons example:',
      '```md',
      '## Learned Lessons',
      '- 2026-01-01: example only',
      '```',
      '````',
      '',
      '## Learned Lessons',
      '- 2026-06-01: real lesson',
      '```bash',
      '## Not a heading',
      '- 2026-01-02: not a lesson either',
      '```',
      '- 2026-06-02: second real lesson',
      '',
    ].join('\n');
    const { store } = reconcileSkillLessons(md, empty(), { now });
    expect(store.entries.map((e) => e.text)).toEqual(['real lesson', 'second real lesson']);

    const added = addSkillLesson(store, { text: 'approved later', improvementId: 'i' }, { now });
    const out = renderSkillLessons(md, store);
    const exampleEnd = out.indexOf('````\n\n## Learned Lessons');
    expect(exampleEnd).toBeGreaterThan(0);
    // The example block is untouched and the new lesson lands in the real section.
    expect(out.slice(0, exampleEnd)).toBe(md.slice(0, exampleEnd));
    expect(out.indexOf(`[${added.entry.id}]`)).toBeGreaterThan(exampleEnd);
    expect(out).toContain('```bash\n## Not a heading\n- 2026-01-02: not a lesson either\n```\n');
    expect(reconcileSkillLessons(out, store, { now }).changed).toBe(false);
  });

  it('keeps lessons under their own subsection headings across render and retire', () => {
    const md = [
      '## Learned Lessons',
      '### Windows',
      '- 2026-06-01: use backslashes in paths',
      '',
      '### Linux',
      '- 2026-06-02: use forward slashes in paths',
      '',
      '## Reference',
      'tail',
      '',
    ].join('\n');
    const first = reconcileSkillLessons(md, empty(), { now });
    const [win, linux] = first.store.entries;
    const rendered = renderSkillLessons(md, first.store);
    expect(rendered).toBe(
      [
        '## Learned Lessons',
        '### Windows',
        `- [${win!.id}] 2026-06-01: use backslashes in paths`,
        '',
        '### Linux',
        `- [${linux!.id}] 2026-06-02: use forward slashes in paths`,
        '',
        '## Reference',
        'tail',
        '',
      ].join('\n'),
    );
    // Rendering again is byte-stable.
    expect(renderSkillLessons(rendered, first.store)).toBe(rendered);

    // Retiring the Windows lesson keeps the Linux lesson under ### Linux.
    win!.status = 'retired';
    const retired = renderSkillLessons(rendered, first.store);
    expect(retired).toBe(
      [
        '## Learned Lessons',
        '### Windows',
        '',
        '### Linux',
        `- [${linux!.id}] 2026-06-02: use forward slashes in paths`,
        '',
        '## Reference',
        'tail',
        '',
      ].join('\n'),
    );
    // Restoring puts the Windows lesson back under ### Windows, not under the
    // last remaining bullet.
    win!.status = 'active';
    const restored = renderSkillLessons(retired, first.store);
    expect(restored).toBe(rendered);
    expect(reconcileSkillLessons(restored, first.store, { now }).changed).toBe(false);
  });

  it('closes a fence left open at EOF before appending a new lessons section', () => {
    const md = '# Skill\n\n````md\nunterminated example\n';
    const store = empty();
    addSkillLesson(store, { text: 'new lesson', improvementId: 'i' }, { now });
    const out = renderSkillLessons(md, store);
    expect(
      out.startsWith('# Skill\n\n````md\nunterminated example\n````\n\n## Learned Lessons\n'),
    ).toBe(true);
    const again = reconcileSkillLessons(out, store, { now });
    expect(again.changed).toBe(false);
    expect(again.store.entries[0]!.status).toBe('active');
  });

  it('restores into the right place among several lessons of one subsection', () => {
    const md = [
      '## Learned Lessons',
      '- 2026-06-01: top-level lesson',
      '### Windows',
      '- 2026-06-02: windows one',
      '- 2026-06-03: windows two',
      '- 2026-06-04: windows three',
      '### Linux',
      '- 2026-06-05: linux one',
      '',
    ].join('\n');
    const { store } = reconcileSkillLessons(md, empty(), { now });
    const rendered = renderSkillLessons(md, store);
    const two = store.entries.find((e) => e.text === 'windows two')!;
    two.status = 'retired';
    const without = renderSkillLessons(rendered, store);
    expect(without).not.toContain('windows two');
    two.status = 'active';
    expect(renderSkillLessons(without, store)).toBe(rendered);

    // A new approval (no subsection) goes to the top of the section, not
    // under the last subsection.
    const added = addSkillLesson(store, { text: 'unscoped new', improvementId: 'i' }, { now });
    const withNew = renderSkillLessons(rendered, store);
    expect(withNew.indexOf(`[${added.entry.id}]`)).toBeLessThan(withNew.indexOf('### Windows'));
    expect(withNew.indexOf(`[${added.entry.id}]`)).toBeGreaterThan(
      withNew.indexOf('top-level lesson'),
    );
  });

  it('falls back to the top of the section when the recorded subsection is gone', () => {
    const md = '## Learned Lessons\n### Gone\n- 2026-06-01: orphan\n';
    const { store } = reconcileSkillLessons(md, empty(), { now });
    store.entries[0]!.status = 'retired';
    const noHeading = '## Learned Lessons\nIntro.\n';
    store.entries[0]!.status = 'active';
    expect(renderSkillLessons(noHeading, store)).toBe(
      `## Learned Lessons\nIntro.\n\n- [${store.entries[0]!.id}] 2026-06-01: orphan\n`,
    );
  });

  it('never inserts an approved lesson inside a fence left open in the section', () => {
    const md = '# Skill\n\n## Learned Lessons\n```text\nexample\n';
    const { store } = reconcileSkillLessons(md, empty(), { now });
    const added = addSkillLesson(store, { text: 'approved', improvementId: 'i' }, { now });
    const out = renderSkillLessons(md, store);
    expect(out).toBe(
      `# Skill\n\n## Learned Lessons\n\`\`\`text\nexample\n\`\`\`\n\n- [${added.entry.id}] 2026-08-01: approved\n`,
    );
    const again = reconcileSkillLessons(out, store, { now });
    expect(again.changed).toBe(false);
    expect(again.store.entries[0]!.status).toBe('active');
  });

  it('renders an unchanged file byte-for-byte, including CRLF lines around the lessons', () => {
    const md =
      '# Skill\r\n\r\n## Learned Lessons\r\nSome prose.\r\n- [lesson-0000abcd] 2026-06-01: x\n';
    const { store } = reconcileSkillLessons(md, empty(), { now });
    expect(renderSkillLessons(md, store)).toBe(md);
  });

  it('renders onto a new line when the heading is the last line with no newline', () => {
    const md = '# Skill\n\n## Learned Lessons';
    const store = empty();
    const added = addSkillLesson(store, { text: 'first lesson', improvementId: 'imp-1' }, { now });
    const out = renderSkillLessons(md, store);
    expect(out).toBe(
      `# Skill\n\n## Learned Lessons\n- [${added.entry.id}] 2026-08-01: first lesson\n`,
    );
    const again = reconcileSkillLessons(out, store, { now });
    expect(again.changed).toBe(false);
    expect(again.store.entries[0]!.status).toBe('active');
  });
});

// Pairs that look alike but are different instructions. Every round of a
// text-similarity merge rule had a counterexample like these, so similarity
// never merges on its own; it only suggests candidates to the reviewer.
const DIFFERENT_BUT_SIMILAR: Array<[string, string]> = [
  ['Use PUT, not PATCH.', 'Use PATCH, not PUT.'],
  [
    'When updating existing cards on the kanban board use PUT, not PATCH, for all changes.',
    'When updating existing cards on the kanban board use PATCH, not PUT, for all changes.',
  ],
  [
    'Require username and password before allowing access.',
    'Require username or password before allowing access.',
  ],
  ['Run all of the checks before merging.', 'Run any of the checks before merging.'],
  ['Retry only when status != 200.', 'Retry only when status == 200.'],
  ['Run npm test with --runInBand.', 'Run npm test with --runinband.'],
  ['Run git branch -d topic.', 'Run git branch -D topic.'],
  ['Read Config.json before starting.', 'Read config.json before starting.'],
  ['Run git add a b before committing.', 'Run git add b before committing.'],
  ['Read a.b before c.', 'Read a . b before c.'],
  ['Use PUT, not PATCH.', 'use PUT not PATCH'],
  ['Run ls file?', 'Run ls file'],
];

describe('skill lessons dedup', () => {
  it('treats only whitespace differences as the same text', () => {
    expect(sameLessonText('Use PUT, not PATCH.', '  Use PUT,  not\tPATCH. ')).toBe(true);
    for (const [a, b] of DIFFERENT_BUT_SIMILAR) expect(sameLessonText(a, b)).toBe(false);
  });

  it('never auto-merges command operands that differ only in case or punctuation', () => {
    const pairs: Array<[string, string]> = [
      ['Run ls file?', 'Run ls file'],
      ['Run Make in the repo root.', 'Run make in the repo root.'],
      ['Use PUT for updates.', 'use PUT for updates!'],
      ['cd ..', 'cd .'],
      ['Config.json must exist.', 'config.json must exist.'],
    ];
    for (const [a, b] of pairs) {
      expect(sameLessonText(a, b)).toBe(false);
      const store = empty();
      const first = addSkillLesson(store, { text: a, improvementId: 'a' }, { now }).entry;
      expect(addSkillLesson(store, { text: b, improvementId: 'b' }, { now }).kind).toBe('created');
      expect(store.entries.map((e) => e.text)).toEqual([a, b]);
      // Still offered to the reviewer, who can merge explicitly.
      expect(suggestSimilarLessons([first], b, 0.5).map((x) => x.lessonId)).toEqual([first.id]);
    }
  });

  it('never merges similar-but-different lessons on its own, however similar', () => {
    for (const [a, b] of DIFFERENT_BUT_SIMILAR) {
      expect(lessonSimilarity(a, b)).toBeGreaterThan(0.5);
      const store = empty();
      addSkillLesson(store, { text: a, improvementId: 'a' }, { now });
      expect(addSkillLesson(store, { text: b, improvementId: 'b' }, { now }).kind).toBe('created');
      expect(store.entries.map((e) => [e.text, e.status])).toEqual([
        [a, 'active'],
        [b, 'active'],
      ]);
    }
  });

  it('auto-merges identical text and keeps the earlier wording in history', () => {
    const store = empty();
    const first = addSkillLesson(
      store,
      { text: 'Use PUT for updates.', improvementId: 'a' },
      { now },
    );
    const merged = addSkillLesson(
      store,
      { text: 'Use PUT  for updates.', improvementId: 'b' },
      { now },
    );
    expect(merged).toMatchObject({ kind: 'merged', entry: { id: first.entry.id } });
    expect(store.entries).toHaveLength(1);
    expect(store.entries[0]!.text).toBe('Use PUT for updates.');
    expect(store.entries[0]!.history.at(-1)).toMatchObject({
      action: 'merged',
      improvementId: 'b',
    });
  });

  it('merges into a reviewer-chosen lesson, installing the approved wording', () => {
    const store = empty();
    const first = addSkillLesson(
      store,
      { text: 'Run git add a b before committing.', improvementId: 'a' },
      { now },
    );
    const merged = addSkillLesson(
      store,
      { text: 'Run git add b before committing.', improvementId: 'b', sessionId: 's2' },
      { now, mergeIntoLessonId: first.entry.id },
    );
    expect(merged.kind).toBe('merged');
    expect(store.entries).toHaveLength(1);
    expect(store.entries[0]!.text).toBe('Run git add b before committing.');
    expect(store.entries[0]!.history.at(-1)).toMatchObject({
      action: 'merged',
      text: 'Run git add a b before committing.',
      improvementId: 'b',
      sessionId: 's2',
    });
  });

  it('rejects a merge target that is unknown or retired without changing the store', () => {
    const store = empty();
    const kept = addSkillLesson(store, { text: 'Keep me.', improvementId: 'a' }, { now }).entry;
    kept.status = 'retired';
    const before = JSON.stringify(store);
    for (const target of [kept.id, 'lesson-00000000']) {
      expect(
        addSkillLessonRaw(
          store,
          { text: 'Keep me too.', improvementId: 'b' },
          { now, mergeIntoLessonId: target },
        ),
      ).toEqual({ kind: 'merge_target_invalid', lessonId: target });
    }
    expect(JSON.stringify(store)).toBe(before);
  });

  it('suggests similar active lessons above the threshold, most similar first', () => {
    const store = empty();
    const add = (text: string, id: string): SkillLessonEntry =>
      addSkillLesson(store, { text, improvementId: id }, { now }).entry;
    const close = add('Run git add a b before committing.', '1');
    const closer = add('Run git add b c before committing.', '2');
    add('Prefer squash merges for small fixes.', '3');
    const retired = add('Run git add b d before committing.', '4');
    retired.status = 'retired';

    const got = suggestSimilarLessons(store.entries, 'Run git add b before committing.', 0.8);
    expect(got.map((g) => g.lessonId).sort()).toEqual([close.id, closer.id].sort());
    expect(got[0]!.similarity).toBeGreaterThanOrEqual(got[1]!.similarity);
    expect(suggestSimilarLessons(store.entries, 'Run git add b before committing.', 1)).toEqual([]);
  });

  it('does not revive and rewrite a retired lesson from a hand-added bullet with another operator', () => {
    const store = empty();
    const retired = addSkillLesson(
      store,
      { text: 'Retry only when status != 200.', improvementId: 'a' },
      { now },
    ).entry;
    retired.status = 'retired';
    const md = '## Learned Lessons\n- Retry only when status == 200.\n';
    const { store: next } = reconcileSkillLessons(md, store, { now });
    expect(next.entries.map((e) => [e.text, e.status])).toEqual([
      ['Retry only when status != 200.', 'retired'],
      ['Retry only when status == 200.', 'active'],
    ]);
  });

  it('adopts a re-imported bullet only when its text is identical', () => {
    const md = '## Learned Lessons\n- 2026-06-01: Run npm test with --runInBand.\n';
    const same = reconcileSkillLessons(md, empty(), { now }).store;
    const adopted = addSkillLesson(
      same,
      { text: 'Run npm test with --runInBand.', improvementId: 'imp-1', sessionId: 's1' },
      { now },
    );
    expect(adopted.kind).toBe('existing');
    expect(adopted.entry).toMatchObject({
      improvementId: 'imp-1',
      sessionId: 's1',
      origin: 'approved',
    });

    const store = reconcileSkillLessons(md, empty(), { now }).store;
    const res = addSkillLesson(
      store,
      { text: 'Run npm test with --runinband.', improvementId: 'imp-2' },
      { now },
    );
    expect(res.kind).toBe('created');
  });

  it('clamps invalid thresholds to the default', () => {
    expect(resolveDedupThreshold(undefined)).toBe(0.8);
    expect(resolveDedupThreshold('0.9')).toBe(0.9);
    expect(resolveDedupThreshold(-1)).toBe(0.8);
    expect(resolveDedupThreshold(7)).toBe(1);
  });

  it('is idempotent per improvement id', () => {
    const store = empty();
    const a = addSkillLesson(store, { text: 'x y z', improvementId: 'imp-1' }, { now });
    const b = addSkillLesson(store, { text: 'x y z', improvementId: 'imp-1' }, { now });
    expect(a.kind).toBe('created');
    expect(b).toMatchObject({ kind: 'existing', entry: { id: a.entry.id } });
    expect(store.entries).toHaveLength(1);
  });
});
