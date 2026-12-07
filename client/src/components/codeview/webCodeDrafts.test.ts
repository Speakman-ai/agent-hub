import { afterEach, expect, it } from 'vitest';
import { clearDraft, hasDrafts, resetDrafts, writeDraft } from './webCodeDrafts';

afterEach(() => resetDrafts());

const unloadCancelled = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

it('warns before unload while any draft is kept, with no editor mounted', () => {
  expect(unloadCancelled()).toBe(false);
  writeDraft('s1', { path: 'a.ts', original: 'a', version: 'v1', text: 'b' });
  // The editor that wrote it is gone (Chat or another session is showing).
  expect(hasDrafts()).toBe(true);
  expect(unloadCancelled()).toBe(true);
  clearDraft('s1', 'a.ts');
  expect(unloadCancelled()).toBe(false);
});
