import { beforeEach, describe, expect, it } from 'vitest';
import {
  boardFiltersActive,
  distinctLabels,
  EMPTY_BOARD_FILTERS,
  filterBoardCards,
  getBoardFilters,
  resetBoardFilters,
  setBoardFilters,
} from './boardFilters';
import { NO_EPIC_FILTER_ID } from './epics';

const cards = [
  { id: '1', title: 'Login bug', labels: 'bug, auth', epic_id: 'e1', assigned_user_id: 'u1' },
  { id: '2', title: 'Docs', labels: ['docs'], epic_id: null, assigned_user_id: null },
  { id: '3', title: 'Signup', description: 'login form', labels: '', epic_id: 'e2' },
];
const ids = (rows: any[]) => rows.map((c) => c.id);

describe('board filters', () => {
  beforeEach(() => resetBoardFilters());

  it('matches search, epic, any label and any person like the web board', () => {
    expect(ids(filterBoardCards(cards, { ...EMPTY_BOARD_FILTERS, query: 'login' }))).toEqual([
      '1',
      '3',
    ]);
    expect(
      ids(filterBoardCards(cards, { ...EMPTY_BOARD_FILTERS, epicId: NO_EPIC_FILTER_ID })),
    ).toEqual(['2']);
    expect(
      ids(filterBoardCards(cards, { ...EMPTY_BOARD_FILTERS, labels: ['docs', 'auth'] })),
    ).toEqual(['1', '2']);
    expect(ids(filterBoardCards(cards, { ...EMPTY_BOARD_FILTERS, userIds: ['u1'] }))).toEqual([
      '1',
    ]);
    expect(distinctLabels(cards)).toEqual(['auth', 'bug', 'docs']);
  });

  it('keeps one selection per project', () => {
    setBoardFilters('p1', { epicId: 'a' });
    setBoardFilters('p1', { query: 'x' });
    expect(getBoardFilters('p1')).toEqual({ ...EMPTY_BOARD_FILTERS, epicId: 'a', query: 'x' });
    expect(getBoardFilters('p2')).toBe(EMPTY_BOARD_FILTERS);
    expect(boardFiltersActive(getBoardFilters('p1'))).toBe(true);
    expect(boardFiltersActive(EMPTY_BOARD_FILTERS)).toBe(false);
  });
});
