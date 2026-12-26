/** Runs the page's own script over fake video elements, with a queue in both directions. */
import { QA_VIDEO_FRAME_SCRIPT } from './qaVideoFrame';

export class FakeVideo {
  src = '';
  preload = 'none';
  style = { visibility: 'hidden' };
  playbackRate = 1;
  defaultPlaybackRate = 1;
  paused = true;
  ended = false;
  seeking = false;
  unlocked = false;
  time = 0;
  private listeners: Record<string, () => void> = {};
  constructor(private readonly page: FakePage) {}
  get currentTime() {
    return this.time;
  }
  set currentTime(at: number) {
    this.time = at;
    this.seeking = true;
    this.ended = false;
  }
  getAttribute() {
    return this.src || null;
  }
  removeAttribute() {
    this.src = '';
  }
  load() {
    if (this.page.inTap) this.unlocked = true;
  }
  canPlayType() {
    return this.page.playable ? 'probably' : '';
  }
  play() {
    if (this.page.inTap) this.unlocked = true;
    if (this.page.needsTap && !this.unlocked) {
      return Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
    }
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  addEventListener(type: string, listener: () => void) {
    this.listeners[type] = listener;
  }
  fire(type: string) {
    this.listeners[type]!();
  }
  /** The file is there. */
  loaded() {
    this.fire('loadedmetadata');
  }
  seekDone() {
    this.seeking = false;
    this.fire('seeked');
  }
  at(seconds: number) {
    this.time = seconds;
    this.fire('timeupdate');
  }
}

export class FakePage {
  playable = true;
  needsTap = false;
  inTap = false;
  readonly videos = [new FakeVideo(this), new FakeVideo(this)] as const;
  /** Scripts sent to the page that it has not run yet. */
  toPage: string[] = [];
  /** Messages of the page that have not arrived yet. */
  fromPage: string[] = [];
  private window: Record<string, any> = {
    ReactNativeWebView: { postMessage: (data: string) => this.fromPage.push(data) },
  };
  private click = () => {};

  start() {
    const document = {
      getElementById: (id: string) => this.videos[id === 'v0' ? 0 : 1],
      addEventListener: (_: string, listener: () => void) => {
        this.click = listener;
      },
    };
    new Function('window', 'document', QA_VIDEO_FRAME_SCRIPT)(this.window, document);
  }
  run() {
    for (const script of this.toPage.splice(0)) new Function('window', script)(this.window);
  }
  tap() {
    this.inTap = true;
    this.click();
    this.inTap = false;
  }
  get shown() {
    return this.videos.findIndex((v) => v.style.visibility === 'visible');
  }
}
