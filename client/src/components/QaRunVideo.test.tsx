import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QaRunVideo, QaRunVideoCaseItem } from '@shared/utils/qaRunVideo';

vi.mock('../utils/api', () => ({ api: { getQaRunVideo: vi.fn() } }));

import { api } from '../utils/api';
import { useQaRunVideos } from './QaRunVideo';

const S = 1000;
const getVideo = vi.mocked(api.getQaRunVideo);

const video = (runId: string, over: Partial<QaRunVideo> = {}): QaRunVideo => ({
  runId,
  state: 'ready',
  reason: null,
  durationMs: 120 * S,
  sizeBytes: 2048,
  parts: [0, 1].map((index) => ({
    index,
    startMs: index * 60 * S,
    durationMs: 60 * S,
    sizeBytes: 1024,
    width: 1280,
    height: 720,
    contentType: 'video/webm',
    url: `/${runId}/${index}?ticket=t`,
  })),
  cases: [
    { caseId: 'a', ranges: [{ startMs: 5 * S, endMs: 20 * S }] },
    { caseId: 'b', ranges: [{ startMs: 70 * S, endMs: 80 * S }] },
  ],
  pauses: [{ startMs: 20 * S, endMs: 70 * S }],
  urlsExpireAt: null,
  deletedAt: null,
  ...over,
});
const empty = (runId: string, state: QaRunVideo['state'], reason: string | null = null) =>
  video(runId, { state, reason, parts: [], cases: [], pauses: [], durationMs: 0 });

const cases: QaRunVideoCaseItem[] = [
  { caseId: 'a', title: 'Sign in', result: 'Passed', tone: 'ok' },
  { caseId: 'b', title: 'Pay', result: 'Failed twice', tone: 'bad' },
  { caseId: 'c', title: 'Refund', result: 'Not tested', tone: 'warn' },
];
const one = [{ runId: 'r1', label: null }];
const two = [
  { runId: 'r1', label: 'First try' },
  { runId: 'r2', label: 'Second try' },
];

function Host({ tries = one, ...props }: Partial<Parameters<typeof useQaRunVideos>[0]>) {
  const videos = useQaRunVideos({
    projectId: 'proj',
    tries,
    title: 'QA · round 1',
    casesOf: () => cases,
    ...props,
  });
  return (
    <div ref={videos.ref}>
      <div data-testid="controls">{videos.controls}</div>
      {cases.map((c) => (
        <div key={c.caseId} data-testid={`row-${c.caseId}`}>
          {videos.caseLinks(c.caseId, c.title)}
        </div>
      ))}
      {videos.dialog}
    </div>
  );
}

const event = (runId: string, videoState: string) =>
  act(async () => {
    window.dispatchEvent(
      new CustomEvent('qa_update', {
        detail: {
          type: 'qa_update',
          action: 'video_updated',
          projectId: 'proj',
          runId,
          videoState,
        },
      }),
    );
  });
const sources = () =>
  [0, 1].map((i) => screen.getByTestId(`qa-video-element-${i}`).getAttribute('src'));
const time = () => screen.getByTestId('qa-video-time').textContent;

let play: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  localStorage.clear();
  getVideo.mockReset();
  const proto = window.HTMLMediaElement.prototype;
  play = vi.spyOn(proto, 'play').mockResolvedValue();
  vi.spyOn(proto, 'pause').mockImplementation(() => {});
  vi.spyOn(proto, 'load').mockImplementation(() => {});
  vi.spyOn(proto, 'canPlayType').mockReturnValue('probably');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openPlayer(props: Parameters<typeof Host>[0] = {}) {
  getVideo.mockImplementation(async (_p, id) => video(id));
  render(<Host {...props} />);
  fireEvent.click((await screen.findAllByTestId('qa-video-watch'))[0]!);
  return screen.getByRole('dialog');
}

describe('beside a result', () => {
  it('shows "Saving video" until it is ready, then the button, without a reload', async () => {
    getVideo.mockResolvedValue(empty('r1', 'saving'));
    render(<Host />);
    expect(await screen.findByText('Saving video')).toBeInTheDocument();
    await event('another', 'ready');
    expect(getVideo).toHaveBeenCalledTimes(1);
    getVideo.mockResolvedValue(video('r1'));
    await event('r1', 'ready');
    expect(screen.getByTestId('qa-video-watch')).toHaveTextContent('Watch video');
  });

  it('reads the state again after the connection was lost', async () => {
    getVideo.mockResolvedValue(empty('r1', 'saving'));
    render(<Host />);
    await screen.findByText('Saving video');
    getVideo.mockResolvedValue(video('r1'));
    act(() => void window.dispatchEvent(new CustomEvent('agenthub:ws_reconnected')));
    expect(await screen.findByTestId('qa-video-watch')).toBeInTheDocument();
  });

  it.each([
    ['none', 'The recording could not be made: no encoder.', /No video\. .*no encoder/],
    ['expired', null, /Video expired\. .*limited time/],
  ] as const)('says why when it is %s', async (state, reason, text) => {
    getVideo.mockResolvedValue(empty('r1', state, reason));
    render(<Host />);
    expect(await screen.findByTestId('qa-video-status')).toHaveTextContent(text);
    expect(screen.queryByTestId('qa-video-watch')).toBeNull();
  });

  it.each([
    ['a run from before recording', () => Promise.resolve(empty('r1', 'none'))],
    [
      'someone without access',
      () => Promise.reject(Object.assign(new Error('nope'), { status: 404 })),
    ],
  ])('shows nothing for %s', async (_name, answer) => {
    getVideo.mockImplementation(answer);
    render(<Host />);
    await waitFor(() => expect(getVideo).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.getByTestId('controls')).toBeEmptyDOMElement();
  });

  it('reads nothing before it is on screen', async () => {
    let show = (_hits: Array<{ isIntersecting: boolean }>) => {};
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(fn: typeof show) {
          show = fn;
        }
        observe() {}
        disconnect() {}
      },
    );
    getVideo.mockResolvedValue(video('r1'));
    render(<Host />);
    act(() => show([{ isIntersecting: false }]));
    expect(getVideo).not.toHaveBeenCalled();
    act(() => show([{ isIntersecting: true }]));
    expect(await screen.findByTestId('qa-video-watch')).toBeInTheDocument();
  });

  it('labels two tries, and links each case to the videos that show it', async () => {
    getVideo.mockImplementation(async (_p, id) =>
      video(id, id === 'r2' ? { cases: video(id).cases.slice(1) } : {}),
    );
    render(<Host tries={two} />);
    const buttons = await screen.findAllByTestId('qa-video-watch');
    expect(buttons.map((el) => el.textContent)).toEqual([
      'Watch video, first try',
      'Watch video, second try',
    ]);
    const links = (id: string) =>
      within(screen.getByTestId(`row-${id}`))
        .queryAllByRole('button')
        .map((el) => el.textContent);
    expect(links('a')).toEqual(['First try']);
    expect(links('b')).toEqual(['First try', 'Second try']);
    // Nothing of it was recorded.
    expect(links('c')).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Watch video, second try: Pay' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Second try' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(time()).toBe('1:10 / 2:00');
    fireEvent.click(within(dialog).getByRole('button', { name: 'First try' }));
    expect(time()).toBe('0:00 / 2:00');
    fireEvent.click(screen.getByTestId('qa-video-play'));
    expect(sources()).toContain('/r1/0?ticket=t');
  });
});

describe('the player', () => {
  it('loads nothing before play, and jumps to the case that is clicked', async () => {
    const dialog = await openPlayer();
    expect(screen.getByTestId('qa-video-play')).toHaveFocus();
    const rows = within(dialog).getAllByTestId('qa-video-case');
    expect(rows.map((r) => r.textContent)).toEqual([
      'Sign inPassed0:05',
      'PayFailed twice1:10',
      'RefundNot testedNot in the video',
    ]);
    expect(rows[2]).toBeDisabled();
    fireEvent.click(rows[1]!);
    expect(time()).toBe('1:10 / 2:00');
    expect(rows[1]).toHaveAttribute('aria-current', 'true');
    expect(sources()).toEqual([null, null]);
    expect(play).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('qa-video-play'));
    expect(sources()).toEqual(['/r1/1?ticket=t', null]);
    expect(screen.getByTestId('qa-video-play')).toHaveAccessibleName('Pause');
  });

  it('skips pauses unless told not to, and remembers that and the speed', async () => {
    const dialog = await openPlayer();
    const skip = within(dialog).getByRole('switch', { name: 'Skip pauses' });
    expect(skip).toBeChecked();
    fireEvent.click(screen.getByTestId('qa-video-play'));
    const el = screen.getByTestId('qa-video-element-0') as HTMLVideoElement;
    fireEvent(el, new Event('loadedmetadata'));
    el.currentTime = 21;
    fireEvent(el, new Event('timeupdate'));
    expect(screen.getByTestId('qa-video-skipped')).toHaveTextContent('Skipped 49s');
    expect(time()).toBe('1:10 / 2:00');

    fireEvent.click(skip);
    fireEvent.click(within(dialog).getByRole('button', { name: '4x' }));
    expect(el.playbackRate).toBe(4);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close video' }));
    fireEvent.click(screen.getByTestId('qa-video-watch'));
    expect(screen.getByRole('switch')).not.toBeChecked();
    expect(screen.getByRole('button', { name: '4x' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('works from the keyboard, and keeps its keys from the app behind', async () => {
    const app = vi.fn();
    window.addEventListener('keydown', app);
    try {
      const dialog = await openPlayer();
      const slider = within(dialog).getByRole('slider', { name: 'Position in the video' });
      fireEvent.keyDown(slider, { key: 'ArrowRight' });
      fireEvent.keyDown(slider, { key: 'ArrowRight' });
      expect(time()).toBe('0:10 / 2:00');
      expect(slider).toHaveAttribute('aria-valuetext', '0:10 / 2:00, Sign in');
      fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
      expect(time()).toBe('0:05 / 2:00');
      fireEvent.keyDown(dialog, { key: ' ' });
      expect(screen.getByTestId('qa-video-play')).toHaveAccessibleName('Pause');
      // A focused button does its own thing.
      fireEvent.keyDown(screen.getByRole('button', { name: '2x' }), { key: ' ' });
      expect(screen.getByTestId('qa-video-play')).toHaveAccessibleName('Pause');

      const links = within(dialog).getAllByTestId('qa-video-case');
      links[1]!.focus();
      fireEvent.keyDown(links[1]!, { key: 'Tab' });
      expect(screen.getByRole('button', { name: 'Close video' })).toHaveFocus();
      fireEvent.keyDown(dialog, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(app).not.toHaveBeenCalled();
      fireEvent.keyDown(document.body, { key: ' ' });
      expect(app).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener('keydown', app);
    }
  });

  it('offers each file for download', async () => {
    await openPlayer();
    expect(screen.getByText(/stored as 2 files/)).toBeInTheDocument();
    const links = screen.getAllByTestId('qa-video-download');
    expect(links.map((a) => [a.getAttribute('href'), a.getAttribute('download')])).toEqual([
      ['/r1/0?ticket=t', 'qa-run-r1-part-1.webm'],
      ['/r1/1?ticket=t', 'qa-run-r1-part-2.webm'],
    ]);
  });

  it('says so when the browser cannot play it, and still offers the download', async () => {
    vi.spyOn(window.HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('');
    await openPlayer();
    expect(screen.getByRole('alert')).toHaveTextContent(/cannot play WebM/);
    expect(screen.queryByTestId('qa-video-play')).toBeNull();
    expect(screen.getAllByTestId('qa-video-download')).toHaveLength(2);
  });

  it('gets new links when the old ones stop working, and gives up after that', async () => {
    await openPlayer();
    fireEvent.click(screen.getByTestId('qa-video-play'));
    getVideo.mockClear();
    const fail = () =>
      act(async () => {
        const at = sources().findIndex(Boolean);
        fireEvent(screen.getByTestId(`qa-video-element-${at}`), new Event('error'));
      });
    await fail();
    expect(getVideo).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    await fail();
    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
  });
});

describe('opened by a link', () => {
  it('waits for a video that is being saved', async () => {
    getVideo.mockResolvedValue(empty('r1', 'saving'));
    render(<Host openAt={{ runId: 'r1', caseId: 'b' }} />);
    expect(await screen.findByTestId('qa-video-message')).toHaveTextContent('Saving video');
    getVideo.mockResolvedValue(video('r1'));
    await event('r1', 'ready');
    expect(time()).toBe('1:10 / 2:00');
  });

  it.each([
    [404, /do not have access/],
    [500, /could not be loaded/],
  ])('explains a %i', async (status, text) => {
    getVideo.mockRejectedValue(Object.assign(new Error('x'), { status }));
    render(<Host openAt={{ runId: 'r1', caseId: null }} />);
    await waitFor(() => expect(screen.getByTestId('qa-video-message')).toHaveTextContent(text));
  });
});
