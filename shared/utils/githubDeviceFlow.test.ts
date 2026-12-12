import { describe, it, expect, vi } from 'vitest';
import { githubDeviceOutcomeMessage, waitForGithubDeviceApproval } from './githubDeviceFlow';

const start = {
  flowId: 'f1',
  userCode: 'ABCD-1234',
  verificationUri: 'https://github.com/login/device',
  expiresIn: 900,
  interval: 5,
};

describe('waitForGithubDeviceApproval', () => {
  it('polls until connected and follows the server interval', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const poll = vi
      .fn()
      .mockResolvedValueOnce({ status: 'pending', interval: 10 })
      .mockResolvedValueOnce({ status: 'connected', login: 'octocat' });
    const out = await waitForGithubDeviceApproval({ start, poll, sleep });
    expect(out).toEqual({ status: 'connected', login: 'octocat' });
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([5000, 10000]);
    expect(poll).toHaveBeenCalledWith('f1');
  });

  it.each(['expired', 'denied'] as const)('stops on %s', async (status) => {
    const out = await waitForGithubDeviceApproval({
      start,
      poll: vi.fn().mockResolvedValue({ status }),
      sleep: vi.fn().mockResolvedValue(undefined),
    });
    expect(out).toEqual({ status });
    expect(githubDeviceOutcomeMessage(out)).toBeTruthy();
  });

  it('treats a superseded flow as cancelled, with no message', async () => {
    const out = await waitForGithubDeviceApproval({
      start,
      poll: vi.fn().mockResolvedValue({ status: 'superseded' }),
      sleep: vi.fn().mockResolvedValue(undefined),
    });
    expect(out).toEqual({ status: 'cancelled' });
    expect(githubDeviceOutcomeMessage(out)).toBeNull();
  });

  it('stops polling once cancelled', async () => {
    const controller = new AbortController();
    const poll = vi.fn();
    const sleep = vi.fn(async () => controller.abort());
    const out = await waitForGithubDeviceApproval({
      start,
      poll,
      sleep,
      signal: controller.signal,
    });
    expect(out).toEqual({ status: 'cancelled' });
    expect(poll).not.toHaveBeenCalled();
    expect(githubDeviceOutcomeMessage(out)).toBeNull();
  });
});
