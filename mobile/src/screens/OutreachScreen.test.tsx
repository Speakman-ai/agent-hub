import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENTRY,
  GMAIL,
  MESSAGE,
  NEWS,
  POST,
  UNKNOWN_STATE,
  outreach,
  outreachDraft,
} from '@shared/test/outreach';
import type { OutreachDraftWire } from '@shared/utils/outreach';

process.env.NODE_ENV = 'development';

const openURL = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  Linking: { openURL },
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: any) => s },
  Switch: 'Switch',
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../components/ProjectScreenHeader', () => ({ default: () => null }));
const app = vi.hoisted(() => ({ projects: [] as any[], outreachChanges: 0 }));
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
const clipboard = vi.hoisted(() => ({
  setStringAsync: vi.fn(async () => true),
  hasStringAsync: vi.fn(),
}));
vi.mock('expo-clipboard', () => clipboard);
const api = vi.hoisted(() => ({
  ...{ getOutreach: vi.fn(), getOutreachCounts: vi.fn(), editOutreachDraft: vi.fn() },
  ...{ approveOutreachDraft: vi.fn(), declineOutreachDraft: vi.fn() },
  ...{ markOutreachDraftSent: vi.fn(), saveOutreachSettings: vi.fn() },
}));
vi.mock('../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: OutreachScreen } = await import('./OutreachScreen');
const { default: OutreachWaitingBadge } = await import('../components/OutreachWaitingBadge');

const shop = { id: 'p1', name: 'Shop', autonomy: { enabled: true } };
let drafts: OutreachDraftWire[];
const change = (id: string, over: Partial<OutreachDraftWire>) => {
  drafts = drafts.map((d) => (d.id === id ? { ...d, ...over } : d));
};

const read = (n: any): string =>
  typeof n === 'string' ? n : (n?.children ?? []).map(read).join('');
const within = (root: any) => {
  const all = (match: (props: any) => boolean) =>
    root.findAll((n: any) => typeof n.type === 'string' && match(n.props));
  const find = (testID: string) => all((p) => p.testID === testID);
  return {
    find,
    text: (testID: string) => read(find(testID)[0]),
    press: (testID: string) => act(async () => find(testID)[0].props.onPress()),
    type: (label: string, value: string) =>
      act(async () => all((p) => p.accessibilityLabel === label)[0].props.onChangeText(value)),
    switches: () => root.findAll((n: any) => n.type === 'Switch'),
  };
};
async function mount(project: any = shop) {
  app.projects = [project];
  const element = () =>
    React.createElement(OutreachScreen, {
      route: { params: { projectId: project.id } },
      navigation: { goBack: vi.fn() },
    });
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(element());
  });
  return {
    tree,
    page: within(tree.root),
    card: (id: string) => within(within(tree.root).find(`outreach-draft-${id}`)[0]),
    again: () => act(async () => tree.update(element())),
  };
}

beforeEach(() => {
  drafts = [NEWS, ENTRY, MESSAGE, POST];
  app.outreachChanges = 0;
  clipboard.setStringAsync.mockClear();
  for (const fn of Object.values(api)) fn.mockReset().mockResolvedValue({});
  api.getOutreach.mockImplementation(async () => outreach(drafts));
});

describe('OutreachScreen', () => {
  it('shows each kind with its target, its reason and all that would leave', async () => {
    const { page, card } = await mount();
    for (const draft of drafts) {
      expect(page.text(`outreach-${draft.kind}`)).toContain(draft.target.name);
      expect(page.text(`outreach-${draft.kind}`)).toContain(draft.reason);
    }
    expect(page.text('outreach-community_post')).toContain(POST.rules!.quotes[0]);
    expect(card('m1').text('outreach-text')).toBe(MESSAGE.fullText);
    expect(card('m1').text('outreach-from')).toBe(GMAIL);
    expect(card('d1').text('outreach-form')).toContain(`Contact: ${GMAIL}`);
    expect(page.text('outreach-announcement')).toContain('31 people');
    expect(card('m1').text('outreach-on-approval')).toContain(MESSAGE.onApproval.text);
    expect(card('c1').find('outreach-approve')).toEqual([]);
    await card('c1').press('outreach-target');
    expect(openURL).toHaveBeenCalledWith('https://forum.example/tools');
  });

  it('saves an edit and copies exactly the edited text', async () => {
    const { card } = await mount();
    await card('c1').press('outreach-edit');
    const text = ' Edited before posting.\nTwice. ';
    await card('c1').type('Text', text);
    api.editOutreachDraft.mockImplementation(async () =>
      change('c1', { text, fullText: text, revision: 2 }),
    );
    await card('c1').press('outreach-submit');
    expect(api.editOutreachDraft).toHaveBeenCalledWith('p1', 'c1', { revision: 1, text });
    expect(card('c1').text('outreach-text')).toBe(text);
    await card('c1').press('outreach-copy');
    await vi.waitFor(() => expect(clipboard.setStringAsync).toHaveBeenCalledWith(text));
  });

  it('shows an approval, a decline and a post that was sent at once', async () => {
    const { card } = await mount();
    api.approveOutreachDraft.mockImplementation(async () =>
      change('m1', { state: 'approved', stateLabel: 'Approved, about to be sent' }),
    );
    await card('m1').press('outreach-approve');
    expect(card('m1').text('outreach-state')).toBe('Approved, about to be sent');

    await card('d1').press('outreach-decline');
    await card('d1').type('Why not? The agent reads this before it writes again.', 'Not now');
    api.declineOutreachDraft.mockImplementation(async () =>
      change('d1', {
        ...{ state: 'declined', stateLabel: 'Declined', detail: 'A person said no: Not now' },
      }),
    );
    await card('d1').press('outreach-submit');
    expect(api.declineOutreachDraft).toHaveBeenCalledWith('p1', 'd1', { reason: 'Not now' });
    expect(card('d1').text('outreach-detail')).toContain('Not now');

    await card('c1').press('outreach-mark-sent');
    await card('c1').type('Sent on (YYYY-MM-DD)', '2999-01-01');
    await card('c1').press('outreach-submit');
    expect(card('c1').text('outreach-problem')).toContain('Give a day until today');
    await card('c1').type('Sent on (YYYY-MM-DD)', '2026-12-31');
    api.markOutreachDraftSent.mockImplementation(async (_p, _d, { sentAt }) =>
      change('c1', {
        ...{ state: 'sent_by_person', stateLabel: 'Sent by a person' },
        result: { ...POST.result, sentAt },
      }),
    );
    await card('c1').press('outreach-submit');
    expect(api.markOutreachDraftSent.mock.calls[0]![2]).not.toHaveProperty('url');
    expect(card('c1').text('outreach-state')).toBe('Sent by a person, Dec 31, 2026');
    expect(card('c1').text('outreach-result')).toContain('is unknown');
  });

  it('shows what changed elsewhere once it is told', async () => {
    const { card, again } = await mount();
    change('a1', { state: 'sent_by_hub', stateLabel: 'Sent by Agent Hub' });
    app.outreachChanges++;
    await again();
    expect(card('a1').text('outreach-state')).toBe('Sent by Agent Hub');
  });

  it('approves all that were shown and nothing written since', async () => {
    const { page, card, again } = await mount();
    await page.press('outreach-approve-all-start');
    expect(page.text('outreach-approve-all-question')).toContain(
      'This sends 1 message, 1 announcement and 1 directory entry.',
    );
    drafts.push(outreachDraft({ id: 'm3' }));
    app.outreachChanges++;
    await again();
    api.approveOutreachDraft.mockImplementation(async (_p, id) =>
      change(id, { state: 'approved', stateLabel: 'Approved, about to be sent' }),
    );
    await page.press('outreach-approve-all-yes');
    expect(api.approveOutreachDraft.mock.calls.map((c) => c[1])).toEqual(['a1', 'd1', 'm1']);
    expect(page.text('outreach-outcome')).toBe('3 drafts approved.');
    expect(card('m3').text('outreach-state')).toBe('Drafted');
  });

  it('shows all that would leave before a declined message is approved after all', async () => {
    drafts = [outreachDraft({ state: 'declined' })];
    const { card } = await mount();
    expect(card('m1').find('outreach-approve')).toEqual([]);
    await card('m1').press('outreach-show');
    expect(card('m1').text('outreach-text')).toBe(MESSAGE.fullText);
    await card('m1').press('outreach-approve');
    expect(api.approveOutreachDraft).toHaveBeenCalledWith('p1', 'm1', {
      ...{ revision: 1, fingerprint: 'as-read' },
    });
  });

  it('has the switches and limits for the owner only', async () => {
    const owner = await mount();
    expect(owner.page.switches()).toHaveLength(3);
    await act(async () => owner.page.switches()[0].props.onValueChange(true));
    await owner.page.press('outreach-settings-save');
    expect(api.saveOutreachSettings).toHaveBeenCalledWith('p1', {
      sendWithoutAsking: { message: true },
    });
    api.getOutreach.mockResolvedValue(outreach(drafts, { canSendWithoutAsking: false }));
    const admin = await mount();
    expect(admin.page.switches()).toEqual([]);
    expect(admin.page.find('outreach-owner-settings')).toEqual([]);
    expect(admin.page.find('outreach-settings')).toHaveLength(1);
  });

  it('says why an approval lapsed, and what to do with one that is not confirmed', async () => {
    const text = 'It was approved for before@gmail.example.';
    const look = 'Look whether it arrived, and mark it as sent if it did.';
    drafts = [
      outreachDraft({ lapse: { code: 'account_changed', text }, detail: text }),
      outreachDraft({
        ...{ id: 'm2', state: 'unconfirmed' },
        onApproval: { action: 'none', code: null, text: look },
      }),
    ];
    const { card } = await mount();
    expect(card('m1').text('outreach-lapse')).toContain(text);
    expect(card('m1').find('outreach-detail')).toEqual([]);
    expect(card('m2').text('outreach-state')).toBe('Tried, not confirmed');
    expect(card('m2').text('outreach-on-approval')).toBe(look);
    expect(card('m2').find('outreach-approve')).toEqual([]);
    expect(card('m2').find('outreach-mark-sent')).toHaveLength(1);
  });

  it('shows a state it does not know by its label, with nothing to press', async () => {
    drafts = [UNKNOWN_STATE];
    const { card } = await mount();
    expect(card('u1').text('outreach-state')).toBe('Could not confirm, check it yourself');
    expect(read(card('u1').find('outreach-actions')[0])).toBe('');
  });

  it('shows drafts to answer apart from entries to check', async () => {
    drafts = [MESSAGE, outreachDraft({ id: 'x1', kind: 'directory', state: 'unconfirmed' })];
    const { page } = await mount();
    expect(page.text('outreach-waiting')).toBe(
      '1 outreach draft waits for an answer.\n1 was tried and not confirmed: look whether it arrived.',
    );
  });

  it('shows and loads nothing for a project created without the option', async () => {
    const { tree } = await mount({ id: 'plain' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getOutreach).not.toHaveBeenCalled();
  });
});

describe('the count in the drawer', () => {
  const badge = async (project: any) => {
    let tree!: any;
    await act(async () => {
      tree = TestRenderer.create(React.createElement(OutreachWaitingBadge, { project }));
    });
    return tree;
  };
  it('is the number of drafts that need the person, and follows a change', async () => {
    api.getOutreachCounts.mockResolvedValue({
      drafted: 1,
      toAnswer: 1,
      toCheck: 2,
      needsAttention: 3,
    });
    const tree = await badge(shop);
    expect(read(tree.root.findByType('Text'))).toBe('3');
    expect(tree.toJSON().props.accessibilityLabel).toBe(
      '3 outreach items need your attention: 1 draft to answer and 2 unconfirmed to check',
    );
    api.getOutreachCounts.mockResolvedValue({
      drafted: 0,
      toAnswer: 0,
      toCheck: 0,
      needsAttention: 0,
    });
    app.outreachChanges++;
    await act(async () =>
      tree.update(React.createElement(OutreachWaitingBadge, { project: shop })),
    );
    expect(tree.toJSON()).toBeNull();
  });
  it('asks for nothing on an ordinary project', async () => {
    expect((await badge({ id: 'plain' })).toJSON()).toBeNull();
    expect(api.getOutreachCounts).not.toHaveBeenCalled();
  });
});
