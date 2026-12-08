import type { Request } from 'express';
import { desktopCallerUserId, isPersonRequest } from './auth.js';

const req = (fields: Record<string, unknown>, headers: Record<string, string> = {}) =>
  ({ headers, query: {}, ...fields }) as unknown as Request;

describe('isPersonRequest', () => {
  it('needs a verified login, not just missing credentials', () => {
    expect(isPersonRequest(req({}))).toBe(false);
    expect(isPersonRequest(req({ authLocalOrgBypass: true, authRole: 'Owner' }))).toBe(false);
    expect(isPersonRequest(req({ authViaPersonLogin: true }))).toBe(true);
  });

  it('refuses agent credentials even alongside a login', () => {
    expect(isPersonRequest(req({ authViaPersonLogin: true, authViaApiKey: true }))).toBe(false);
    expect(isPersonRequest(req({ authViaPersonLogin: true, authSpawnSessionId: 's' }))).toBe(false);
    expect(isPersonRequest(req({ authViaPersonLogin: true }, { 'x-api-key': 'k' }))).toBe(false);
  });
});

describe('desktopCallerUserId', () => {
  it("is the user for a login or the user's personal key", () => {
    expect(desktopCallerUserId(req({ authUserId: 'u', authViaPersonLogin: true }))).toBe('u');
    expect(desktopCallerUserId(req({ authUserId: 'u', authViaUserApiKey: true }))).toBe('u');
  });

  it("is null for an agent's spawn key, though it carries the owner's id", () => {
    expect(
      desktopCallerUserId(
        req({ authUserId: 'u', authViaUserApiKey: true, authSpawnSessionId: 's-1' }),
      ),
    ).toBeNull();
  });

  it('is null for the global key and for paths that admit any caller', () => {
    expect(desktopCallerUserId(req({ authViaApiKey: true }))).toBeNull();
    expect(desktopCallerUserId(req({ authUserId: 'u', authViaApiKey: true }))).toBeNull();
    expect(desktopCallerUserId(req({ authUserId: 'u', authLocalOrgBypass: true }))).toBeNull();
    expect(desktopCallerUserId(req({ authUserId: 'u' }))).toBeNull();
  });
});
