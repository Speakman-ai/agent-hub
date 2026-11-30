import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import EpicView from './EpicView';
import { api } from '../utils/api';

(vi as any).mock('../utils/api.js', () => ({
  api: {
    getBoard: vi.fn(),
    getModelConfig: vi.fn().mockResolvedValue({ engineValidModels: {} }),
    updateEpic: vi.fn(),
  },
}));
vi.mock('../utils/epicLeadUserCards', () => ({
  maybePromptAssignLeadToEpicCards: vi.fn().mockResolvedValue(undefined),
}));

const board = {
  columns: [{ id: 'col-backlog', name: 'Backlog', position: 0 }],
  cards: [],
  epics: [{ id: 'e1', name: 'Platform', color: '#6366F1', description: '', state: 'in_progress' }],
  phases: [],
  assignableUsers: [{ id: 'u1', username: 'ada' }],
};

describe('EpicView lead user', () => {
  it('saves a lead change in the same event, with no deferred timer', async () => {
    (api.getBoard as any).mockResolvedValue(board);
    (api.updateEpic as any).mockResolvedValue({ id: 'e1', assigned_user_id: 'u1' });
    render(
      <EpicView
        projectId="p1"
        epicId="e1"
        project={{ name: 'P' }}
        refreshKey={0}
        onBackToBoard={vi.fn()}
        onOpenEpicsList={vi.fn()}
        onOpenEpic={vi.fn()}
      />,
    );
    const select = await screen.findByTestId('epic-lead-user-select');

    vi.useFakeTimers();
    try {
      fireEvent.change(select, { target: { value: 'u1' } });
      await Promise.resolve();
      await Promise.resolve();
      expect(api.updateEpic).toHaveBeenCalledWith(
        'p1',
        'e1',
        expect.objectContaining({ assignedUserId: 'u1' }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
