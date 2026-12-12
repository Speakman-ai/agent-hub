import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// Render RN primitives as plain string-tag hosts so renderToStaticMarkup can
// serialize the tree without a native runtime (same approach as
// TodosScreen.test.tsx / CalendarScreen.test.tsx).
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  View: 'View',
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  ScrollView: 'ScrollView',
  StyleSheet: {
    create: (styles: any) => styles,
    hairlineWidth: 1,
  },
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
// ProjectIcon renders lucide-react-native, which does not load under vitest.
vi.mock('../components/ProjectIcon', () => ({ default: () => null }));
vi.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate: () => {} }) }));
vi.mock('react-native-markdown-display', () => ({ default: 'Markdown' }));
vi.mock('../context/AppContext', () => ({ useApp: () => ({}) }));
vi.mock('../utils/api', () => ({ api: {} }));

const authMock = vi.hoisted(() => ({ role: 'Admin' as string | null }));
vi.mock('../utils/auth', () => ({
  hasRole: () => authMock.role === 'Admin' || authMock.role === 'Owner',
  getUserRole: () => authMock.role,
  isAdminPlus: () => !authMock.role || authMock.role === 'Admin' || authMock.role === 'Owner',
}));

import { LearnedLessonsSection, PendingLessonsSection } from './SkillsScreen';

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

describe('SkillsScreen — PendingLessonsSection mobile parity', () => {
  it('renders entry text, provenance, WYSIWYG bullet preview, and review buttons for Admin', () => {
    authMock.role = 'Admin';
    const html = renderToStaticMarkup(
      <PendingLessonsSection
        projectId="agent-hub"
        improvements={[IMPROVEMENT]}
        onReviewed={() => {}}
        onOpenSession={() => {}}
      />,
    );
    expect(html).toContain('Pending lessons (1)');
    expect(html).toContain('Always resolve column ids before moving cards.');
    expect(html).toContain('hub-dev');
    expect(html).toContain('view source session');
    expect(html).toContain('Will add as (id and date assigned at approval, unless merged):');
    expect(html).toContain('✓ Approve');
    expect(html).toContain('✕ Reject');
  });

  it('hides review buttons below Admin and shows the operator note', () => {
    authMock.role = 'User';
    const html = renderToStaticMarkup(
      <PendingLessonsSection
        projectId="agent-hub"
        improvements={[IMPROVEMENT]}
        onReviewed={() => {}}
      />,
    );
    expect(html).toContain('Always resolve column ids before moving cards.');
    expect(html).not.toContain('✓ Approve');
    expect(html).toContain('Approving requires the Admin role.');
  });

  it('renders nothing when the queue is empty', () => {
    authMock.role = 'Admin';
    const html = renderToStaticMarkup(
      <PendingLessonsSection projectId="agent-hub" improvements={[]} onReviewed={() => {}} />,
    );
    expect(html).toBe('');
  });
});

describe('SkillsScreen — similar-lesson merge choice', () => {
  const WITH_SIMILAR = {
    ...IMPROVEMENT,
    similarLessons: [
      { lessonId: 'lesson-aaaaaaaa', text: 'Resolve column ids first.', similarity: 0.86 },
    ],
  };

  it('lists similar lessons with a merge button for Admin', () => {
    authMock.role = 'Admin';
    const html = renderToStaticMarkup(
      <PendingLessonsSection
        projectId="agent-hub"
        improvements={[WITH_SIMILAR]}
        onReviewed={() => {}}
      />,
    );
    expect(html).toContain('Similar existing lessons');
    expect(html).toContain('Resolve column ids first.');
    expect(html).toContain('lesson-aaaaaaaa · 86%');
    expect(html).toContain('Merge into this lesson');
  });

  it('shows the suggestion but no merge button below Admin', () => {
    authMock.role = 'User';
    const html = renderToStaticMarkup(
      <PendingLessonsSection
        projectId="agent-hub"
        improvements={[WITH_SIMILAR]}
        onReviewed={() => {}}
      />,
    );
    expect(html).toContain('Resolve column ids first.');
    expect(html).not.toContain('Merge into this lesson');
  });
});

const LESSON = {
  id: 'lesson-11111111',
  skillId: 'kanban',
  skillName: 'Kanban',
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

describe('SkillsScreen — LearnedLessonsSection mobile parity', () => {
  it('shows counters, merge count, and a retire control for Admin; retired lessons collapsed', () => {
    authMock.role = 'Admin';
    const html = renderToStaticMarkup(
      <LearnedLessonsSection projectId="agent-hub" lessons={[LESSON, RETIRED]} />,
    );
    expect(html).toContain('Learned lessons (1 active)');
    expect(html).toContain('Resolve column ids first.');
    expect(html).toContain('👍 3 👎 1');
    expect(html).toContain('merged 1x');
    expect(html).toContain('Retire');
    expect(html).toContain('Show retired (1)');
    expect(html).not.toContain('Old advice.');
  });

  it('hides retire/restore below Admin', () => {
    authMock.role = 'User';
    const html = renderToStaticMarkup(
      <LearnedLessonsSection projectId="agent-hub" lessons={[LESSON]} />,
    );
    expect(html).toContain('Resolve column ids first.');
    expect(html).not.toContain('>Retire<');
  });

  it('flags a lesson for review with its counts, and never a retired one', () => {
    authMock.role = 'User';
    const review = { flagged: true, samples: 6, minSamples: 5 };
    const flagged = { ...LESSON, helpful: 1, harmful: 5, review };
    const html = renderToStaticMarkup(
      <LearnedLessonsSection projectId="agent-hub" lessons={[flagged]} />,
    );
    expect(html).toContain('6 credited runs');
    expect(html).toContain('Review this lesson');
    expect(html).toContain('correlation, not proof');
    const quiet = renderToStaticMarkup(
      <LearnedLessonsSection projectId="agent-hub" lessons={[LESSON]} />,
    );
    expect(quiet).not.toContain('Review this lesson');
  });

  it('renders nothing without lessons', () => {
    expect(renderToStaticMarkup(<LearnedLessonsSection projectId="agent-hub" lessons={[]} />)).toBe(
      '',
    );
  });
});
