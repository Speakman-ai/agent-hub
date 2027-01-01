/** Have the outreach job look now, instead of at its next tick. */
let wake: () => void = () => {};

export function onOutreachChange(fn: () => void): void {
  wake = fn;
}

export const wakeOutreach = (): void => wake();
