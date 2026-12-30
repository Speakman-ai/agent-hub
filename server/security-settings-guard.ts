import type { NextFunction, Request, Response } from 'express';
import { requireRole } from './roles.js';

/**
 * Project settings that drive security automation: scan triggers, AI triage,
 * the secrets allowlist and Auto-fix. Changing them starts or stops agent
 * sessions on the repo, so they take the same Admin role as the Security
 * page's scan, fix and dismiss routes.
 */
export const SECURITY_SETTING_KEYS = ['securityAutoPr', 'securityScan'] as const;

const requireAdmin = requireRole('Admin');

/** Refuse a project settings PATCH that touches a security setting without the Admin role. */
export function requireAdminForSecuritySettings(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const body = req.body as unknown;
  const touches =
    !!body &&
    typeof body === 'object' &&
    SECURITY_SETTING_KEYS.some((key) => Object.prototype.hasOwnProperty.call(body, key));
  if (!touches) {
    next();
    return;
  }
  requireAdmin(req, res, next);
}
