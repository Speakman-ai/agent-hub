import { describe, expect, it } from 'vitest';
import { JobOutput, MAX_LINE_CHARS, type OutputFrame } from './production-job-output.js';

const frame = (seq: number, data: string, stream: OutputFrame['stream'] = 'stdout') => ({
  ...{ seq, stepIndex: 0, stream, data },
});
const text = (frames: OutputFrame[]) => frames.map((f) => f.data);

describe('JobOutput', () => {
  it('joins a line that was cut into frames and requests, per stream', () => {
    const o = new JobOutput();
    expect(o.add([frame(0, 'a\nsec')])).toEqual([frame(0, 'a\n')]);
    expect(o.add([frame(1, 'other\n', 'stderr'), frame(2, 'ret')])).toEqual([
      frame(1, 'other\n', 'stderr'),
    ]);
    expect(o.add([frame(3, '!\nb')])).toEqual([frame(3, 'secret!\n')]);
    expect(o.end()).toEqual([]);
  });

  it('waits for a request that was overtaken, and ignores one sent twice', () => {
    const o = new JobOutput();
    expect(o.add([frame(1, 'ret\n')])).toEqual([]);
    expect(text(o.add([frame(0, 'sec')]))).toEqual(['secret\n']);
    expect(o.add([frame(0, 'sec'), frame(1, 'ret\n')])).toEqual([]);
  });

  it('leaves out the pieces of lines around a frame that was lost', () => {
    const o = new JobOutput();
    o.add([frame(0, 'sec')]);
    expect(o.add([frame(2, 'et\nwhole\n')])).toEqual([]);
    expect(text(o.end())).toEqual(['whole\n']);
  });

  it('does not wait for a lost frame forever', () => {
    const o = new JobOutput();
    const out = Array.from({ length: 60 }, (_, n) => o.add([frame(n + 100, `${n}\n`)])).flat();
    expect(text(out)).toContain('59\n');
    expect(text(out)).not.toContain('0\n');
  });

  it('leaves out a line without an end, and the piece a job ends with', () => {
    const o = new JobOutput();
    const [first] = o.add([frame(0, `a\n${'x'.repeat(MAX_LINE_CHARS + 1)}`)]);
    expect(first!.data).toMatch(/^a\n\[A line is left out.*\]\n$/);
    expect(text(o.add([frame(1, 'xx\nb\nsec')]))).toEqual(['b\n']);
    expect(o.end()).toEqual([]);
  });
});
