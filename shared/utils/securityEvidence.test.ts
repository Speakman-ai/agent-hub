import { describe, expect, it } from 'vitest';
import { EVIDENCE, EVIDENCE_NOW } from '../test/securityEvidence.js';
import { projectDestinationGroups } from './projectDestinations.js';
import {
  EVIDENCE_COPY,
  EVIDENCE_CSV_COLUMNS,
  EVIDENCE_RETENTION_DAYS,
  evidenceCsv,
  evidenceFileName,
  evidenceQuery,
  evidenceWeek,
  retentionNote,
  shiftDays,
} from './securityEvidence.js';

describe('the period', () => {
  it('is a week from Monday, and asks for the day after its last one', () => {
    const week = evidenceWeek(EVIDENCE_NOW);
    expect(week).toEqual({ first: '2026-12-28', last: '2027-01-03' });
    expect(evidenceQuery(week)).toEqual({ from: '2026-12-28', to: '2027-01-04' });
    expect(shiftDays(week, -7)).toEqual({ first: '2026-12-21', last: '2026-12-27' });
    // A Sunday and a Monday.
    expect(evidenceWeek(Date.UTC(2027, 0, 3, 23)).first).toBe('2026-12-28');
    expect(evidenceWeek(Date.UTC(2027, 0, 4)).first).toBe('2027-01-04');
  });

  it.each([
    [{ first: '2026-12-28', last: '2026-12-27' }],
    [{ first: '', last: '2026-12-27' }],
    [{ first: '2026-02-30', last: '2026-12-27' }],
    [{ first: '2020-01-01', last: '2026-12-27' }],
  ])('is none for %o', (days) => expect(evidenceQuery(days)).toBeNull());
});

describe('the CSV export', () => {
  it('has a line per entry that a spreadsheet neither splits nor runs', () => {
    const lines = evidenceCsv(EVIDENCE).trim().split('\r\n');
    expect(lines[0]).toBe(EVIDENCE_CSV_COLUMNS.join(','));
    expect(lines[1]).toBe(
      'change:1,2026-12-29T10:00:00.000Z,change,#12 Sell gift cards,Merged,Merged by ada@example.com,Tests: 3 checks passed; QA: passed (2 cases),,abc123',
    );
    expect(lines[2]).toContain(`"'=SUM(A1), ""quoted"""`);
    expect(lines).toHaveLength(3);
    expect(evidenceFileName(EVIDENCE, 'csv')).toBe('evidence-p1-2026-12-28-to-2027-01-03.csv');
  });
});

describe('the page', () => {
  const keys = (project: object) =>
    projectDestinationGroups(project)
      .flatMap((g) => g.entries)
      .map((e) => e.key);
  it('is there for a project created with the option only, also while it is off', () => {
    expect(keys({ autonomy: { enabled: true } })).toContain('evidence');
    expect(keys({ autonomy: { enabled: false } })).toContain('evidence');
    expect(keys({ autonomy: null })).not.toContain('evidence');
    expect(keys({ autonomy: null })).toContain('security');
  });

  it('claims nothing about a standard, and says how long entries stay', () => {
    const copy = [
      ...Object.values(EVIDENCE_COPY).map((c) => (typeof c === 'string' ? c : c(730))),
      ...EVIDENCE_RETENTION_DAYS.map(retentionNote),
    ].join(' ');
    expect(copy).not.toMatch(/complian|certif|SOC|audit|[–—]/i);
    expect(retentionNote(365)).toContain('kept for 1 year');
    expect(retentionNote(1095)).toContain('kept for 3 years');
  });
});
