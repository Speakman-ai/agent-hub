import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  useVoiceRecorder,
  joinSegmentTranscripts,
  RECORDING_BITS_PER_SECOND,
  SEGMENT_DURATION_MS,
  transcribeSegment,
  transcriptionLanguage,
} from './useVoiceRecorder';

vi.mock('../utils/connection', () => ({ getAuthHeaders: () => ({}) }));
vi.mock('../utils/gatewayProject', () => ({
  gatewayProjectHeaders: (url: string) =>
    url === '/api/transcribe' ? { 'X-Agent-Hub-Project': 'linked-proj' } : {},
}));

const events: string[] = [];
let recorders: FakeMediaRecorder[] = [];
const failStartFor = new Set<number>();

class FakeMediaRecorder {
  static isTypeSupported = (t: string) => t.startsWith('audio/webm');
  mimeType: string;
  opts: any;
  state = 'inactive';
  id: number;
  ondataavailable: any = null;
  onstop: any = null;
  onerror: any = null;
  constructor(_stream: any, opts: any = {}) {
    this.opts = opts;
    this.mimeType = opts.mimeType || 'audio/webm';
    this.id = recorders.length;
    recorders.push(this);
  }
  start() {
    if (failStartFor.has(this.id)) throw new Error('stream inactive');
    this.state = 'recording';
    events.push(`start:${this.id}`);
  }
  stop() {
    this.state = 'inactive';
    events.push(`stop:${this.id}`);
    this.ondataavailable?.({ data: new Blob([`seg${this.id}`], { type: this.mimeType }) });
    this.onstop?.();
  }
}

let fetchResolvers: Array<(r: Response) => void>;
const origMR = (window as any).MediaRecorder;

beforeEach(() => {
  events.length = 0;
  recorders = [];
  failStartFor.clear();
  fetchResolvers = [];
  (window as any).MediaRecorder = FakeMediaRecorder;
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>((resolve) => fetchResolvers.push(resolve))),
  );
});

afterEach(() => {
  (window as any).MediaRecorder = origMR;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const ok = (transcript: string) => new Response(JSON.stringify({ transcript }), { status: 200 });

function setup() {
  const onTranscript = vi.fn();
  const onError = vi.fn();
  const hook = renderHook(() => useVoiceRecorder({ onTranscript, onError }));
  return { hook, onTranscript, onError };
}

function stubLanguage(value: string) {
  vi.spyOn(navigator, 'language', 'get').mockReturnValue(value);
}

describe('transcriptionLanguage', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reduces the browser locale to its primary subtag', () => {
    stubLanguage('en-US');
    expect(transcriptionLanguage()).toBe('en');
  });

  it('returns null for an unusable value', () => {
    stubLanguage('');
    expect(transcriptionLanguage()).toBeNull();
  });
});

describe('transcribeSegment', () => {
  afterEach(() => vi.restoreAllMocks());

  it('sends the browser language as X-Language', async () => {
    stubLanguage('uk-UA');
    const pending = transcribeSegment(new Blob(['a']), 'audio/webm', new AbortController().signal);
    fetchResolvers[0](ok('hi'));
    await pending;
    const init = (fetch as any).mock.calls[0][1];
    expect(init.headers['X-Language']).toBe('uk');
    expect(init.headers['Content-Type']).toBe('audio/webm');
  });

  it('names the shown project so the desktop app sends the audio to its Hub', async () => {
    const pending = transcribeSegment(new Blob(['a']), 'audio/webm', new AbortController().signal);
    fetchResolvers[0](ok('hi'));
    await pending;
    const [url, init] = (fetch as any).mock.calls[0];
    expect(url).toBe('/api/transcribe');
    expect(init.headers['X-Agent-Hub-Project']).toBe('linked-proj');
  });

  it('shows the provider detail instead of the generic error on upstream failures', async () => {
    const pending = transcribeSegment(new Blob(['a']), 'audio/webm', new AbortController().signal);
    fetchResolvers[0](
      new Response(
        JSON.stringify({ error: 'Transcription failed', detail: 'You have no credits remaining.' }),
        { status: 429 },
      ),
    );
    expect(await pending).toEqual({
      ok: false,
      message: 'Transcription failed (HTTP 429): You have no credits remaining. Tap mic to retry.',
    });
  });
});

describe('joinSegmentTranscripts', () => {
  it('joins trimmed non-empty parts in order', () => {
    expect(joinSegmentTranscripts([' one ', null, '', 'two', undefined, 'three'])).toBe(
      'one two three',
    );
  });
});

describe('useVoiceRecorder', () => {
  it('requests the microphone with browser defaults unless constraints are given', async () => {
    const { hook } = setup();
    await act(() => hook.result.current.start());
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({ audio: true });
  });

  it('passes custom audio constraints to getUserMedia', async () => {
    const hook = renderHook(() =>
      useVoiceRecorder({ onTranscript: vi.fn(), audio: { echoCancellation: false } }),
    );
    await act(() => hook.result.current.start());
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: false },
    });
  });

  it('exposes the live mic stream only while recording, for the level meter', async () => {
    const { hook } = setup();
    expect(hook.result.current.stream).toBeNull();
    await act(() => hook.result.current.start());
    const live = await (navigator.mediaDevices.getUserMedia as any).mock.results[0].value;
    expect(hook.result.current.stream).toBe(live);
    act(() => hook.result.current.stop());
    expect(hook.result.current.stream).toBeNull();
  });

  it('records at the speech bitrate', async () => {
    const { hook } = setup();
    await act(() => hook.result.current.start());
    expect(recorders[0].opts.audioBitsPerSecond).toBe(RECORDING_BITS_PER_SECOND);
  });

  it('splits long recordings into segments and delivers one joined transcript in order', async () => {
    vi.useFakeTimers();
    const { hook, onTranscript, onError } = setup();
    await act(() => hook.result.current.start());

    act(() => {
      vi.advanceTimersByTime(SEGMENT_DURATION_MS);
    });
    // The next segment starts before the previous one stops, so no audio is dropped.
    expect(events).toEqual(['start:0', 'start:1', 'stop:0']);
    // The first segment uploads while recording continues.
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(hook.result.current.isRecording).toBe(true);

    act(() => hook.result.current.stop());
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(hook.result.current.isRecording).toBe(false);
    expect(hook.result.current.isTranscribing).toBe(true);

    // Resolve out of order; the transcript still follows recording order.
    await act(async () => {
      fetchResolvers[1](ok('second half'));
      fetchResolvers[0](ok('first half'));
    });
    expect(onTranscript).toHaveBeenCalledTimes(1);
    expect(onTranscript).toHaveBeenCalledWith('first half second half');
    expect(onError).not.toHaveBeenCalled();
    expect(hook.result.current.isTranscribing).toBe(false);
  });

  it('delivers the segments that succeeded and reports the one that failed', async () => {
    vi.useFakeTimers();
    const { hook, onTranscript, onError } = setup();
    await act(() => hook.result.current.start());
    act(() => {
      vi.advanceTimersByTime(SEGMENT_DURATION_MS);
    });
    act(() => hook.result.current.stop());
    await act(async () => {
      fetchResolvers[0](ok('kept'));
      fetchResolvers[1](new Response(JSON.stringify({ error: 'boom' }), { status: 502 }));
    });
    expect(onTranscript).toHaveBeenCalledWith('kept');
    expect(onError).toHaveBeenCalledWith(
      expect.stringMatching(/^Part of the recording couldn't be transcribed: .*boom/),
    );
  });

  it('surfaces the server 413 message instead of a generic "too long"', async () => {
    const { hook, onError } = setup();
    await act(() => hook.result.current.start());
    act(() => hook.result.current.stop());
    await act(async () => {
      fetchResolvers[0](
        new Response(
          JSON.stringify({ error: 'Audio exceeds the OpenAI Whisper upload limit of 25 MB' }),
          { status: 413 },
        ),
      );
    });
    expect(onError).toHaveBeenCalledWith('Audio exceeds the OpenAI Whisper upload limit of 25 MB.');
  });

  it('regression: a replacement recorder that fails to start still delivers earlier audio', async () => {
    vi.useFakeTimers();
    failStartFor.add(1);
    const { hook, onTranscript, onError } = setup();
    await act(() => hook.result.current.start());
    act(() => {
      vi.advanceTimersByTime(SEGMENT_DURATION_MS);
    });
    expect(onError).toHaveBeenCalledWith('Could not continue recording: stream inactive');
    expect(hook.result.current.isRecording).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      fetchResolvers[0](ok('before the failure'));
    });
    expect(onTranscript).toHaveBeenCalledWith('before the failure');
    expect(hook.result.current.isTranscribing).toBe(false);
  });

  it('regression: finalizes when the browser ends the recording on its own', async () => {
    vi.useFakeTimers();
    const { hook, onTranscript } = setup();
    await act(() => hook.result.current.start());
    // All input tracks ended (e.g. mic unplugged): MediaRecorder stops
    // without the hook's stop() being called.
    act(() => recorders[0].stop());
    expect(hook.result.current.isRecording).toBe(false);
    expect(hook.result.current.isTranscribing).toBe(true);
    act(() => {
      vi.advanceTimersByTime(SEGMENT_DURATION_MS * 2);
    });
    expect(recorders).toHaveLength(1);
    await act(async () => {
      fetchResolvers[0](ok('cut short'));
    });
    expect(onTranscript).toHaveBeenCalledTimes(1);
    expect(onTranscript).toHaveBeenCalledWith('cut short');
    expect(hook.result.current.isTranscribing).toBe(false);
  });

  it('cancel drops in-flight segments without delivering a transcript', async () => {
    vi.useFakeTimers();
    const { hook, onTranscript, onError } = setup();
    await act(() => hook.result.current.start());
    act(() => {
      vi.advanceTimersByTime(SEGMENT_DURATION_MS);
    });
    act(() => hook.result.current.cancel());
    await act(async () => {
      fetchResolvers[0](ok('stale'));
    });
    expect(onTranscript).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(hook.result.current.isRecording).toBe(false);
  });
});
