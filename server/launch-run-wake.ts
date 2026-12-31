/** Tell the launches that something they wait for may have happened, instead of at their next tick. */
let wake: () => void = () => {};

export function onLaunchRunChange(fn: () => void): void {
  wake = fn;
}

export const wakeLaunchRuns = (): void => wake();
