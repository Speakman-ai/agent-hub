import { execFileSync, execFile } from 'child_process';
import { promisify } from 'util';
import {
  closeMainLoopWindow,
  mainLoopHealth,
  startMainLoopHealth,
  stopMainLoopHealth,
} from './main-loop-health.js';

afterEach(() => {
  stopMainLoopHealth();
  vi.restoreAllMocks();
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('main loop health', () => {
  it('records a blocked main thread and the processes started in the window', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    startMainLoopHealth();
    await pause(100);
    await promisify(execFile)(process.execPath, ['--version']);
    execFileSync('sleep', ['1.2']);
    await pause(100);
    closeMainLoopWindow();

    const { lastMinute, worstMinute } = mainLoopHealth();
    expect(lastMinute!.maxMs).toBeGreaterThanOrEqual(1_000);
    expect(lastMinute!.processesStarted).toBeGreaterThanOrEqual(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[main-loop] blocked for up to'));

    await pause(100);
    closeMainLoopWindow();
    expect(mainLoopHealth().lastMinute!.processesStarted).toBe(0);
    expect(mainLoopHealth().worstMinute).toEqual(worstMinute);
  });
});
