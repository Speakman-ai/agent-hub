import { describe, expect, it } from 'vitest';
import { isQaRunVideoEvent } from '@shared/utils/qaRunVideo';
import { createQaUpdateHub } from './qaUpdateHub';

describe('createQaUpdateHub', () => {
  it('delivers every event in a burst to every listener', () => {
    const hub = createQaUpdateHub();
    const seen: Array<string | null> = [];
    const off = hub.subscribe((e) => seen.push(e.action));
    hub.emit({ projectId: 'p1', action: 'a' });
    hub.emit({ projectId: 'p1', action: 'b' });
    hub.emit({ projectId: 'p1' });
    expect(seen).toEqual(['a', 'b', null]);
    off();
    hub.emit({ projectId: 'p1', action: 'c' });
    expect(seen).toHaveLength(3);
  });

  it('keeps what a video event is about', () => {
    const hub = createQaUpdateHub();
    const seen: unknown[] = [];
    hub.subscribe((e) => seen.push(e));
    hub.emit({ projectId: 'p1', action: 'video_updated', runId: 'r1' });
    expect(isQaRunVideoEvent(seen[0], 'r1')).toBe(true);
  });
});
