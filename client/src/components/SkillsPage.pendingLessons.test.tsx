/**
 * Tests for the skill-improvement review UI: the PendingLessonsSection queue,
 * the amber pending badge on skill cards, and the approve/reject round trip.
 *
 * `../utils/auth` is mocked per-test so both the Admin (buttons visible) and
 * non-admin (read-only note) states are covered without real JWT plumbing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

const authMock = vi.hoisted(() => ({ admin: true, local: false }));

(vi as any).mock('../utils/api.js', () => ({
  api: {
    getProjectSkills: vi.fn(),
    getProjectSkill: vi.fn(),
    getContext: vi.fn(),
    getSkillOverrides: vi.fn(),
    getSkill: vi.fn(),
    toggleSkill: vi.fn(),
    uninstallSkill: vi.fn(),
    saveContext: vi.fn(),
    getSkillCredentials: vi.fn(),
    putSkillCredential: vi.fn(),
    deleteSkillCredential: vi.fn(),
    // Per-user skill options + per-project default-on skills. Defaults set at
    // definition so the SkillsPage/SkillCard mount effects resolve cleanly.
    getSkillOptions: vi.fn().mockResolvedValue({ options: [] }),
    putSkillOption: vi.fn().mockResolvedValue({ option: {} }),
    deleteSkillOption: vi.fn().mockResolvedValue({ ok: true }),
    getProjectDefaultSkills: vi.fn().mockResolvedValue({ skillIds: [] }),
    addProjectDefaultSkill: vi.fn().mockResolvedValue({ ok: true, skillIds: [] }),
    removeProjectDefaultSkill: vi.fn().mockResolvedValue({ ok: true, skillIds: [] }),
    createProjectSkill: vi.fn(),
    createGlobalSkill: vi.fn(),
    updateProjectSkill: vi.fn(),
    updateGlobalSkill: vi.fn(),
    deleteGlobalSkill: vi.fn(),
    getGlobalSkill: vi.fn(),
    getSkillImprovements: vi.fn(),
    getCheckProposals: vi.fn().mockResolvedValue({ proposals: [] }),
    getMemoryProposals: vi.fn().mockResolvedValue({ proposals: [] }),
    approveSkillImprovement: vi.fn(),
    rejectSkillImprovement: vi.fn(),
    getSkillLessons: vi.fn(),
    retireSkillLesson: vi.fn(),
    restoreSkillLesson: vi.fn(),
  },
}));

(vi as any).mock('../utils/auth', () => ({
  hasRole: () => authMock.admin,
  isLocalBundledDeployment: () => authMock.local,
}));

import SkillsPage from './SkillsPage';
import { api } from '../utils/api';

const AGENT = {
  id: 'hub-dev',
  name: 'Hub Dev',
  projectId: 'agent-hub',
  color: '#22d3ee',
  workspace: '/tmp/agent-hub/hub-dev',
} as Record<string, any>;

const PROPS = {
  agents: [AGENT],
  projects: [{ id: 'agent-hub', name: 'Agent Hub' }],
  initialProjectId: 'agent-hub',
};

const IMPROVEMENT = {
  id: 'imp-1',
  skillId: 'kanban',
  skillName: 'Kanban',
  source: 'project',
  entry: 'Always resolve column ids before moving cards.',
  status: 'pending',
  createdAt: '2026-07-13T14:02:00Z',
  sessionId: 'sess-42',
  agentId: 'hub-dev',
};

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('SkillsPage pending lessons review', () => {
  beforeEach(() => {
    authMock.admin = true;
    authMock.local = false;
    (api.getProjectSkills as any).mockResolvedValue([
      {
        id: 'kanban',
        name: 'Kanban',
        description: 'Cards',
        category: 'platform',
        source: 'project',
      },
    ]);
    (api.getContext as any).mockResolvedValue({});
    (api.getSkillOverrides as any).mockResolvedValue([]);
    (api.getSkillImprovements as any).mockResolvedValue({ improvements: [IMPROVEMENT] });
    (api.approveSkillImprovement as any).mockResolvedValue({ ok: true });
    (api.rejectSkillImprovement as any).mockResolvedValue({ ok: true });
    (api.getSkillLessons as any).mockResolvedValue({ lessons: [], errors: [] });
    (api.retireSkillLesson as any).mockResolvedValue({ ok: true });
    (api.restoreSkillLesson as any).mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('renders the queue with plain-text entry, provenance, and the amber badge', async () => {
    const onOpenSession = vi.fn();
    render(<SkillsPage {...PROPS} onOpenSession={onOpenSession} />);
    await flush();

    expect(screen.getByTestId('pending-lessons-section')).toBeInTheDocument();
    expect(screen.getByText('Always resolve column ids before moving cards.')).toBeInTheDocument();
    expect(screen.getByTestId('skill-pending-badge-kanban')).toHaveTextContent('1');

    // Provenance deep link → session.
    fireEvent.click(screen.getByRole('button', { name: /view source session/i }));
    expect(onOpenSession).toHaveBeenCalledWith({ sessionId: 'sess-42', agentId: 'hub-dev' });
  });

  it('approve calls the API and refetches the queue', async () => {
    render(<SkillsPage {...PROPS} />);
    await flush();

    (api.getSkillImprovements as any).mockResolvedValue({ improvements: [] });
    fireEvent.click(screen.getByTestId('approve-lesson-imp-1'));
    await flush();

    expect(api.approveSkillImprovement).toHaveBeenCalledWith(
      'agent-hub',
      'kanban',
      'imp-1',
      undefined,
    );
    expect(screen.queryByTestId('pending-lessons-section')).not.toBeInTheDocument();
    expect(screen.queryByTestId('skill-pending-badge-kanban')).not.toBeInTheDocument();
  });

  it('reject requires confirm and forwards the audit reason', async () => {
    render(<SkillsPage {...PROPS} />);
    await flush();

    fireEvent.click(screen.getByRole('button', { name: /^Reject$/i }));
    fireEvent.change(screen.getByPlaceholderText(/Reason \(optional/i), {
      target: { value: 'Reads like injection.' },
    });
    (api.getSkillImprovements as any).mockResolvedValue({ improvements: [] });
    fireEvent.click(screen.getByTestId('reject-lesson-imp-1'));
    await flush();

    expect(api.rejectSkillImprovement).toHaveBeenCalledWith(
      'agent-hub',
      'kanban',
      'imp-1',
      'Reads like injection.',
    );
  });

  it('hides approve/reject below Admin and shows the operator note', async () => {
    authMock.admin = false;
    render(<SkillsPage {...PROPS} />);
    await flush();

    expect(screen.getByTestId('pending-lessons-section')).toBeInTheDocument();
    expect(screen.queryByTestId('approve-lesson-imp-1')).not.toBeInTheDocument();
    expect(screen.getByText(/requires the Admin role/i)).toBeInTheDocument();
  });

  it('refetches when a skill_improvement_update window event targets this project', async () => {
    render(<SkillsPage {...PROPS} />);
    await flush();
    expect(api.getSkillImprovements).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(
        new CustomEvent('skill_improvement_update', { detail: { projectId: 'agent-hub' } }),
      );
    });
    await flush();
    expect(api.getSkillImprovements).toHaveBeenCalledTimes(2);

    // Other projects' events are ignored.
    act(() => {
      window.dispatchEvent(
        new CustomEvent('skill_improvement_update', { detail: { projectId: 'other' } }),
      );
    });
    await flush();
    expect(api.getSkillImprovements).toHaveBeenCalledTimes(2);
  });

  it('tells the reviewer when an approval merged into an existing lesson', async () => {
    (api.approveSkillImprovement as any).mockResolvedValue({
      ok: true,
      improvement: { ...IMPROVEMENT, status: 'approved', mergedIntoLessonId: 'lesson-ab12cd34' },
    });
    render(<SkillsPage {...PROPS} />);
    await flush();

    (api.getSkillImprovements as any).mockResolvedValue({ improvements: [] });
    fireEvent.click(screen.getByTestId('approve-lesson-imp-1'));
    await flush();

    expect(screen.getByTestId('lesson-merge-notice')).toHaveTextContent(
      'Merged into existing lesson lesson-ab12cd34 in Kanban',
    );
  });

  it('offers similar lessons and merges only into the one the reviewer picks', async () => {
    (api.getSkillImprovements as any).mockResolvedValue({
      improvements: [
        {
          ...IMPROVEMENT,
          similarLessons: [
            { lessonId: 'lesson-aaaaaaaa', text: 'Resolve column ids first.', similarity: 0.86 },
          ],
        },
      ],
    });
    render(<SkillsPage {...PROPS} />);
    await flush();

    expect(screen.getByTestId('similar-lesson-imp-1-lesson-aaaaaaaa')).toHaveTextContent(
      'Resolve column ids first.',
    );
    expect(screen.getByTestId('similar-lesson-imp-1-lesson-aaaaaaaa')).toHaveTextContent('86%');

    fireEvent.click(screen.getByTestId('merge-lesson-imp-1-lesson-aaaaaaaa'));
    await flush();
    expect(api.approveSkillImprovement).toHaveBeenCalledWith(
      'agent-hub',
      'kanban',
      'imp-1',
      'lesson-aaaaaaaa',
    );
  });

  it('plain approve never sends a merge target', async () => {
    (api.getSkillImprovements as any).mockResolvedValue({
      improvements: [
        {
          ...IMPROVEMENT,
          similarLessons: [{ lessonId: 'lesson-aaaaaaaa', text: 'x', similarity: 0.9 }],
        },
      ],
    });
    render(<SkillsPage {...PROPS} />);
    await flush();
    fireEvent.click(screen.getByTestId('approve-lesson-imp-1'));
    await flush();
    expect((api.approveSkillImprovement as any).mock.calls[0][3]).toBeUndefined();
  });

  it('hides the merge button below Admin', async () => {
    authMock.admin = false;
    (api.getSkillImprovements as any).mockResolvedValue({
      improvements: [
        {
          ...IMPROVEMENT,
          similarLessons: [{ lessonId: 'lesson-aaaaaaaa', text: 'x', similarity: 0.9 }],
        },
      ],
    });
    render(<SkillsPage {...PROPS} />);
    await flush();
    expect(screen.getByTestId('similar-lesson-imp-1-lesson-aaaaaaaa')).toBeInTheDocument();
    expect(screen.queryByTestId('merge-lesson-imp-1-lesson-aaaaaaaa')).not.toBeInTheDocument();
  });

  describe('learned lessons', () => {
    const LESSON = {
      id: 'lesson-11111111',
      skillId: 'kanban',
      skillName: 'Kanban',
      source: 'project',
      text: 'Resolve column ids first.',
      status: 'active',
      origin: 'approved',
      createdAt: '2026-07-14T00:00:00.000Z',
      sessionId: 'sess-42',
      agentId: 'hub-dev',
      helpful: 3,
      harmful: 1,
      history: [{ action: 'created' }, { action: 'merged' }],
    };
    const RETIRED = { ...LESSON, id: 'lesson-22222222', text: 'Old advice.', status: 'retired' };

    it('shows counters and retires an active lesson', async () => {
      (api.getSkillLessons as any).mockResolvedValue({ lessons: [LESSON, RETIRED], errors: [] });
      render(<SkillsPage {...PROPS} />);
      await flush();

      const row = screen.getByTestId('lesson-lesson-11111111');
      expect(row).toHaveTextContent('Resolve column ids first.');
      expect(row).toHaveTextContent('3');
      expect(row).toHaveTextContent('1');
      expect(row).toHaveTextContent('merged 1x');
      expect(screen.queryByTestId('lesson-lesson-22222222')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('retire-lesson-lesson-11111111'));
      await flush();
      expect(api.retireSkillLesson).toHaveBeenCalledWith('agent-hub', 'kanban', 'lesson-11111111');
      expect(api.getSkillLessons).toHaveBeenCalledTimes(2);
    });

    it('restores a retired lesson from the retired list', async () => {
      (api.getSkillLessons as any).mockResolvedValue({ lessons: [LESSON, RETIRED], errors: [] });
      render(<SkillsPage {...PROPS} />);
      await flush();

      fireEvent.click(screen.getByTestId('toggle-retired-lessons'));
      fireEvent.click(screen.getByTestId('restore-lesson-lesson-22222222'));
      await flush();
      expect(api.restoreSkillLesson).toHaveBeenCalledWith('agent-hub', 'kanban', 'lesson-22222222');
    });

    it('never shows or acts on lessons loaded for a project the user switched away from', async () => {
      let resolveA: (v: any) => void = () => {};
      let resolveB: (v: any) => void = () => {};
      (api.getSkillLessons as any).mockImplementation((projectId: string) =>
        projectId === 'agent-hub'
          ? new Promise((r) => (resolveA = r))
          : new Promise((r) => (resolveB = r)),
      );
      const { rerender } = render(<SkillsPage {...PROPS} />);
      await flush();

      // Switch before A's response lands; A's late response must be dropped.
      rerender(<SkillsPage {...PROPS} initialProjectId="other" />);
      await flush();
      await act(async () => resolveA({ lessons: [LESSON], errors: [] }));
      await flush();
      expect(screen.queryByTestId('lesson-lesson-11111111')).not.toBeInTheDocument();

      const B_LESSON = { ...LESSON, id: 'lesson-33333333', text: 'Project B lesson.' };
      await act(async () => resolveB({ lessons: [B_LESSON], errors: [] }));
      await flush();
      expect(screen.getByTestId('lesson-lesson-33333333')).toBeInTheDocument();

      // Switching back hides B's rows immediately, before A reloads.
      rerender(<SkillsPage {...PROPS} />);
      expect(screen.queryByTestId('lesson-lesson-33333333')).not.toBeInTheDocument();
    });

    it('hides retire/restore below Admin', async () => {
      authMock.admin = false;
      (api.getSkillLessons as any).mockResolvedValue({ lessons: [LESSON], errors: [] });
      render(<SkillsPage {...PROPS} />);
      await flush();
      expect(screen.getByTestId('lesson-lesson-11111111')).toBeInTheDocument();
      expect(screen.queryByTestId('retire-lesson-lesson-11111111')).not.toBeInTheDocument();
    });
  });
});
