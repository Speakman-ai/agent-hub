import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactTestRenderer } from 'react-test-renderer';
import {
  LAUNCH_DRAFT_CHOICE,
  LAUNCH_OFFER,
  LAUNCH_OPTIONS,
  deferredLaunchOptions,
} from '@shared/test/launchRun';
import { STEP_IDS } from '@shared/utils/adaptiveQuestionnaire';

// Vitest inherits NODE_ENV=production in Agent Hub's test runner. Load the
// development React renderer explicitly so hooks can be flushed interactively.
process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

vi.mock('lucide-react-native', () => {
  const React = require('react');
  const icon = (name: string) => (props: any) =>
    React.createElement('span', { 'data-testid': props.testID, 'data-icon': name }, name);
  return { Folder: icon('Folder'), Rocket: icon('Rocket') };
});

vi.mock('react-native', () => ({
  ScrollView: nativeHost('ScrollView'),
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TextInput: nativeHost('TextInput'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));

vi.mock('../utils/api', () => ({
  api: { suggestProjectSetup: vi.fn(() => Promise.resolve({})) },
}));

const { default: AdaptiveQuestionnaire, buildSuggestionPatch } =
  await import('./AdaptiveQuestionnaire');
const { api } = await import('../utils/api');
const { useLaunchOptions } = await import('@shared/hooks/useLaunchRun');

const suggestProjectSetup = vi.mocked(api.suggestProjectSetup);

async function renderQuestionnaire(props: Record<string, any> = {}) {
  let renderer!: ReactTestRenderer;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(
      <AdaptiveQuestionnaire onSubmit={vi.fn()} onClose={vi.fn()} {...props} />,
    );
  });
  return renderer;
}

async function flushEffects() {
  await TestRenderer.act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function press(renderer: ReactTestRenderer, testID: string) {
  const control = renderer.root.findByProps({ testID });
  TestRenderer.act(() => control.props.onPress());
}

function changeText(renderer: ReactTestRenderer, testID: string, value: string) {
  const control = renderer.root.findByProps({ testID });
  TestRenderer.act(() => control.props.onChangeText(value));
}

const reviewDraft = {
  step: 3,
  description: 'a tool',
  hosting: 'agenthub',
  name: 'tool',
  visibility: 'private',
};

describe('mobile AdaptiveQuestionnaire', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('blocks an empty description and advances through the native questionnaire', async () => {
    const renderer = await renderQuestionnaire();
    expect(renderer.root.findByProps({ testID: 'aq-continue' }).props.disabled).toBe(true);

    changeText(renderer, 'aq-description-input', 'a survey tool');
    press(renderer, 'aq-continue');
    expect(renderer.root.findByProps({ testID: 'aq-step-hosting' })).toBeTruthy();

    press(renderer, 'aq-hosting-agenthub');
    press(renderer, 'aq-continue');
    expect(renderer.root.findByProps({ testID: 'aq-step-identity' })).toBeTruthy();
  });

  it('does not loop after an empty suggestion response and exposes retry', async () => {
    suggestProjectSetup.mockResolvedValueOnce({});
    const renderer = await renderQuestionnaire({ initial: { ...reviewDraft, name: 'idk' } });
    await flushEffects();

    expect(suggestProjectSetup).toHaveBeenCalledTimes(1);
    expect(renderer.root.findByProps({ testID: 'aq-suggest-retry' })).toBeTruthy();
    await flushEffects();
    expect(suggestProjectSetup).toHaveBeenCalledTimes(1);
  });

  it('applies a name suggestion once', async () => {
    suggestProjectSetup.mockResolvedValueOnce({ name: 'Suggested Tool' });
    const renderer = await renderQuestionnaire({
      initial: { ...reviewDraft, name: 'idk' },
    });
    await flushEffects();

    expect(suggestProjectSetup).toHaveBeenCalledTimes(1);
    expect(renderer.root.findAllByProps({ testID: 'aq-suggest-retry' })).toHaveLength(0);
  });

  it('rejects unsupported model values instead of putting them in the provisioning draft', () => {
    expect(buildSuggestionPatch({ name: 'idk' }, {}, true)).toEqual({});

    expect(buildSuggestionPatch({ name: '  Safe Tool ' }, {}, true)).toEqual({
      name: 'Safe Tool',
    });
  });

  it('submits at most once when the final action is double-tapped', async () => {
    const onSubmit = vi.fn();
    const renderer = await renderQuestionnaire({ initial: reviewDraft, onSubmit });

    press(renderer, 'aq-submit');
    press(renderer, 'aq-submit');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('disables the final action while the parent is provisioning', async () => {
    const onSubmit = vi.fn();
    const renderer = await renderQuestionnaire({
      initial: reviewDraft,
      submitting: true,
      onSubmit,
    });

    const submit = renderer.root.findByProps({ testID: 'aq-submit' });
    expect(submit.props.disabled).toBe(true);
    press(renderer, 'aq-submit');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  describe('launch it for me', () => {
    const atIdentity = { ...reviewDraft, step: 2 };
    const disabled = (renderer: ReactTestRenderer) =>
      renderer.root.findByProps({ testID: 'aq-continue' }).props.disabled;

    it('is asked after the questions and needs a model spend cap at either level', async () => {
      const onSubmit = vi.fn();
      const props = { onSubmit, initial: atIdentity, launchOffer: LAUNCH_OFFER };
      const renderer = await renderQuestionnaire(props);
      press(renderer, 'aq-continue');
      const onlyNow = renderer.root.findByProps({ testID: 'launch-only-now' });
      expect(String(onlyNow.props.children)).toContain('cannot be made later');
      expect(disabled(renderer)).toBe(true);
      press(renderer, 'launch-mode-launch');
      for (const level of ['supervised', 'self_running']) {
        press(renderer, `launch-level-${level}`);
        expect(disabled(renderer)).toBe(true);
      }
      expect(renderer.root.findAllByProps({ testID: 'launch-caps-problem' })).not.toHaveLength(0);
      press(renderer, 'launch-size-large');
      changeText(renderer, 'launch-cap-daily', '20');
      expect(disabled(renderer)).toBe(false);
      press(renderer, 'aq-continue');
      press(renderer, 'aq-submit');
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          autonomy: { level: 'self_running', modelSpend: { dailyUsd: 20, monthlyUsd: null } },
          appSize: 'large',
        }),
      );
    });

    it('adds nothing when a person builds it, or when the Hub offers none', async () => {
      const sent: any[] = [];
      for (const launchOffer of [LAUNCH_OFFER, undefined]) {
        const onSubmit = vi.fn();
        const renderer = await renderQuestionnaire({
          onSubmit,
          launchOffer,
          initial: atIdentity,
        });
        press(renderer, 'aq-continue');
        if (launchOffer) {
          press(renderer, 'launch-mode-build');
          press(renderer, 'aq-continue');
        }
        press(renderer, 'aq-submit');
        sent.push(onSubmit.mock.calls[0]![0]);
      }
      expect(sent[0]).toEqual(sent[1]);
      expect(sent[0]).not.toHaveProperty('autonomy');
    });

    describe('from a draft that was left open', () => {
      const has = (renderer: ReactTestRenderer, testID: string) =>
        renderer.root.findAllByProps({ testID }).length > 0;
      const submitOff = (renderer: ReactTestRenderer) =>
        renderer.root.findByProps({ testID: 'aq-submit' }).props.disabled;
      const noticeText = (renderer: ReactTestRenderer) =>
        String(renderer.root.findAllByProps({ testID: 'launch-notice' })[0]!.props.children);

      async function reopen(step: string, launch: object = LAUNCH_DRAFT_CHOICE) {
        const { calls, load } = deferredLaunchOptions();
        const [onSubmit, onClose] = [vi.fn(), vi.fn()];
        const initial = { ...reviewDraft, step: STEP_IDS.indexOf(step), launch };
        function Wizard() {
          const { offer, refresh } = useLaunchOptions(load);
          return (
            <AdaptiveQuestionnaire
              {...{ initial, onSubmit, onClose }}
              launchOffer={offer}
              refreshLaunchOffer={refresh}
            />
          );
        }
        let renderer!: ReactTestRenderer;
        await TestRenderer.act(async () => {
          renderer = TestRenderer.create(<Wizard />);
        });
        return {
          ...{ renderer, calls, onSubmit, onClose },
          answer: (over = {}) =>
            TestRenderer.act(async () => calls.at(-1)!.resolve({ ...LAUNCH_OPTIONS, ...over })),
          fail: () => TestRenderer.act(async () => calls.at(-1)!.reject(new Error('502'))),
        };
      }

      it('waits at the review for the offer, asks once more, then launches', async () => {
        const { renderer, calls, onSubmit, answer } = await reopen('review');
        expect(submitOff(renderer)).toBe(true);
        expect(noticeText(renderer)).toMatch(/Checking/);
        press(renderer, 'aq-submit');
        await answer();
        press(renderer, 'aq-submit');
        expect(calls).toHaveLength(2);
        expect(onSubmit).not.toHaveBeenCalled();
        await answer();
        expect(onSubmit).toHaveBeenCalledTimes(1);
        expect(onSubmit.mock.calls[0]![0]).toMatchObject({
          ...{ buildMode: 'launch', appSize: 'large' },
          autonomy: { level: 'self_running', modelSpend: { dailyUsd: 7 } },
        });
      });

      it('waits at the launch step for the offer', async () => {
        const { renderer, answer } = await reopen('launch');
        expect(disabled(renderer)).toBe(true);
        expect(has(renderer, 'launch-size-large')).toBe(false);
        await answer();
        expect(disabled(renderer)).toBe(false);
      });

      it('says that the lookup failed and asks again', async () => {
        const { renderer, fail, answer } = await reopen('review');
        await fail();
        expect(noticeText(renderer)).toMatch(/Could not find out/);
        expect(submitOff(renderer)).toBe(true);
        press(renderer, 'launch-notice-retry');
        await answer();
        expect(submitOff(renderer)).toBe(false);
      });

      it('asks what to do when launching is gone', async () => {
        const { renderer, onSubmit, onClose, answer } = await reopen('review');
        await answer({ available: false, reason: 'Hosting is off.' });
        expect(noticeText(renderer)).toMatch(/Hosting is off\. .*cannot be launched later/);
        expect(submitOff(renderer)).toBe(true);
        press(renderer, 'launch-notice-cancel');
        expect(onClose).toHaveBeenCalledTimes(1);
        press(renderer, 'launch-notice-build');
        press(renderer, 'aq-submit');
        expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('autonomy');
      });

      it('does not make a person who builds it wait', async () => {
        const build = { ...LAUNCH_DRAFT_CHOICE, mode: 'build' };
        const { renderer, calls, onSubmit } = await reopen('review', build);
        expect(has(renderer, 'launch-notice')).toBe(false);
        press(renderer, 'aq-submit');
        expect(calls).toHaveLength(1);
        expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('autonomy');
      });
    });
  });
});
