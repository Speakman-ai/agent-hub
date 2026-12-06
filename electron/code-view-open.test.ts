import { describe, expect, it, vi } from 'vitest';
import { routeOpenToCodeView } from './code-view-open.js';

const target = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's' };
describe('explicit Code opens in the main page', () => {
  it('routes header, link and import opens to the same controller without opening a workbench', () => {
    const page = { url: 'https://hub.test/projects/p', focus: vi.fn(), send: vi.fn() };
    expect(routeOpenToCodeView(target, true, page)).toBe(true);
    expect(page.focus).toHaveBeenCalledOnce();
    expect(page.send).toHaveBeenCalledWith('code-view:open-request', target);
  });
  it('requires a subscribed capable page on the same Hub', () => {
    const page = { url: 'https://other.test', focus: vi.fn(), send: vi.fn() };
    expect(routeOpenToCodeView(target, true, page)).toBe(false);
    expect(routeOpenToCodeView(target, false, { ...page, url: target.hubUrl })).toBe(false);
    expect(routeOpenToCodeView(target, true, null)).toBe(false);
    expect(page.send).not.toHaveBeenCalled();
  });
});
