/**
 * Puts the output of a production job back into whole lines, before it is masked and
 * stored. Secrets are masked line by line, and a runner cuts its output anywhere: into
 * frames, into requests, and those can overtake each other or get lost. A piece of a line
 * whose rest is unknown may be a piece of a secret, so it is left out.
 */
export interface OutputFrame {
  seq: number;
  stepIndex: number;
  stream: 'stdout' | 'stderr';
  data: string;
}

/** Frames that wait for an earlier one. With more, that one is taken as lost. */
const MAX_WAITING = 50;
export const MAX_LINE_CHARS = 64 * 1024;
const TOO_LONG = '[A line is left out: it is too long to mask secrets in.]\n';

interface Tail {
  text: string;
  /** The rest of the line that has begun is left out. */
  skip: boolean;
}

export class JobOutput {
  private next = 0;
  private readonly waiting = new Map<number, OutputFrame>();
  private readonly tails = {
    stdout: { text: '', skip: false } as Tail,
    stderr: { text: '', skip: false } as Tail,
  };

  /** The lines these frames complete, under the number of the frame that ended them. */
  add(frames: readonly OutputFrame[]): OutputFrame[] {
    for (const f of frames) if (f.seq >= this.next) this.waiting.set(f.seq, f);
    const out = this.inOrder();
    while (this.waiting.size > MAX_WAITING) out.push(...this.pastGap());
    return out;
  }

  /**
   * The whole lines left once nothing more comes. A line without an end is left out also
   * when the job said that it is over: its last frames may be lost or still on their way.
   */
  end(): OutputFrame[] {
    const out: OutputFrame[] = [];
    while (this.waiting.size) out.push(...this.pastGap());
    return out;
  }

  private inOrder(): OutputFrame[] {
    const out: OutputFrame[] = [];
    for (let f = this.waiting.get(this.next); f; f = this.waiting.get(this.next)) {
      this.waiting.delete(this.next++);
      const data = this.linesOf(f);
      if (data) out.push({ ...f, data });
    }
    return out;
  }

  private pastGap(): OutputFrame[] {
    this.next = Math.min(...this.waiting.keys());
    for (const tail of Object.values(this.tails)) Object.assign(tail, { text: '', skip: true });
    return this.inOrder();
  }

  private linesOf({ stream, data }: OutputFrame): string {
    const tail = this.tails[stream];
    if (tail.skip) {
      const lineEnd = data.indexOf('\n');
      if (lineEnd < 0) return '';
      data = data.slice(lineEnd + 1);
      tail.skip = false;
    }
    const text = tail.text + data;
    const cut = text.lastIndexOf('\n') + 1;
    tail.text = text.slice(cut);
    if (tail.text.length <= MAX_LINE_CHARS) return text.slice(0, cut);
    Object.assign(tail, { text: '', skip: true });
    return text.slice(0, cut) + TOO_LONG;
  }
}
