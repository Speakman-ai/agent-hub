import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('../utils/api', () => ({
  api: {
    getNotes: vi.fn().mockResolvedValue([]),
    getNote: vi.fn().mockResolvedValue(null),
    createNote: vi.fn(),
    updateNote: vi.fn(),
    deleteNote: vi.fn(),
    getBoard: vi.fn(),
    createCard: vi.fn(),
  },
}));

import NotesEditor from './NotesEditor';

beforeEach(() => {
  // Fake timers that are never advanced: the caret must be placed by the
  // render commit itself, not by a deferred timer.
  vi.useFakeTimers();
  return () => vi.useRealTimers();
});

describe('NotesEditor caret placement', () => {
  it('puts the caret after the inserted indent as soon as Tab commits', () => {
    render(<NotesEditor projectId="proj-1" />);
    fireEvent.click(screen.getByTitle('New Note'));
    const body = screen.getByPlaceholderText(/Start writing/) as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: 'abcdef' } });
    body.selectionStart = body.selectionEnd = 3;

    fireEvent.keyDown(body, { key: 'Tab' });

    expect(body.value).toBe('abc  def');
    expect(body.selectionStart).toBe(5);
    expect(body.selectionEnd).toBe(5);
  });
});
