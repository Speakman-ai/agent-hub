import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { requireAdminForSecuritySettings } from './security-settings-guard.js';

function call(body: unknown, role: string | undefined) {
  const req = { body, authRole: role } as unknown as Request;
  const json = vi.fn();
  const res = { status: vi.fn(() => ({ json })) } as unknown as Response;
  const next = vi.fn() as unknown as NextFunction;
  requireAdminForSecuritySettings(req, res, next);
  return { res, json, next };
}

describe('requireAdminForSecuritySettings', () => {
  it('refuses a User changing a tab Auto-fix switch or any security setting', () => {
    for (const body of [
      { securityAutoPr: { categories: { iac: false } } },
      { securityAutoPr: { enabled: true } },
      { securityScan: { aiTriage: true } },
    ]) {
      const { res, json, next } = call(body, 'User');
      expect(res.status).toHaveBeenCalledWith(403);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ requiredRole: 'Admin' }));
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('lets Admins and Owners change them', () => {
    for (const role of ['Admin', 'Owner']) {
      const { next } = call({ securityAutoPr: { categories: { iac: false } } }, role);
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  it('leaves other project settings to the route', () => {
    const { res, next } = call({ name: 'Renamed' }, 'User');
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });
});
