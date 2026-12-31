import { createShaMemo } from './sha-memo.js';

describe('createShaMemo', () => {
  it('computes once per key, also for calls at the same time', async () => {
    const memo = createShaMemo<number>();
    const compute = vi.fn(async () => 1);
    await Promise.all([memo.get(['a', 'b'], compute), memo.get(['a', 'b'], compute)]);
    await memo.get(['a', 'b'], compute);
    expect(compute).toHaveBeenCalledTimes(1);
    await memo.get(['a', 'c'], compute);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('forgets failures and answers it was told not to keep', async () => {
    const memo = createShaMemo<number | null>({ keep: (v) => v !== null });
    await expect(memo.get(['a'], () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(await memo.get(['a'], async () => null)).toBeNull();
    expect(await memo.get(['a'], async () => 2)).toBe(2);
  });

  it('drops the least recently used entry when full', async () => {
    const memo = createShaMemo<string>({ maxEntries: 2 });
    const compute = vi.fn(async () => 'x');
    for (const key of ['a', 'b', 'a', 'c', 'a']) await memo.get([key], compute);
    expect(compute).toHaveBeenCalledTimes(3);
    await memo.get(['b'], compute);
    expect(compute).toHaveBeenCalledTimes(4);
  });

  it('keeps answers up to a total size, and none larger than that', async () => {
    const memo = createShaMemo<string>({ sizeOf: (v) => v.length, maxSize: 10 });
    const answer = (length: number) => vi.fn(async () => 'x'.repeat(length));
    const [a, b, huge] = [answer(6), answer(6), answer(11)];
    await memo.get(['a'], a);
    await memo.get(['a'], a);
    expect(a).toHaveBeenCalledTimes(1);
    await memo.get(['b'], b);
    await memo.get(['b'], b);
    expect(b).toHaveBeenCalledTimes(1);
    await memo.get(['a'], a);
    expect(a).toHaveBeenCalledTimes(2);
    await memo.get(['huge'], huge);
    await memo.get(['huge'], huge);
    expect(huge).toHaveBeenCalledTimes(2);
  });
});
