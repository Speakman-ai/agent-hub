/** Tell the product owner that an epic may have completed, instead of at its next tick. */
let wake: () => void = () => {};

export function onProductOwnerChange(fn: () => void): void {
  wake = fn;
}

export const wakeProductOwner = (): void => wake();
