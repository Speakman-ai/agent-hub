import type { Request } from 'express';
import { isPersonRequest } from './auth.js';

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
