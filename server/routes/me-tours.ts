/**
 * GET /api/me/tours and PUT /api/me/tours/:tourId: the caller's product tour
 * progress. Scoped to the caller; on a local desktop install nobody signed in
 * to, the synthetic local owner gets its own rows.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { LOCAL_OWNER_USER_ID } from '../session-ownership.js';
import { listUserTourStates, putUserTourState } from '../user-tour-state.js';
import type { RouteDeps } from '../types.js';
import { PutTourStateRequestSchema, TOUR_ID_PATTERN } from './me-tours.openapi.js';

function tourOwner(req: Request): string | null {
  const r = req as AuthenticatedRequest;
  if (r.authUserId) return r.authUserId;
  return r.authLocalOrgBypass ? LOCAL_OWNER_USER_ID : null;
}

export default function createMeToursRoutes(_deps?: RouteDeps): Router {
  const router = Router();

  router.get('/api/me/tours', (req: Request, res: Response) => {
    const userId = tourOwner(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    res.json({ tours: listUserTourStates(userId) });
  });

  router.put('/api/me/tours/:tourId', (req: Request, res: Response) => {
    const userId = tourOwner(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const tourId = String(req.params.tourId ?? '');
    if (!TOUR_ID_PATTERN.test(tourId)) return res.status(400).json({ error: 'Invalid tour id' });
    const parsed = PutTourStateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
      return res.status(400).json({ error: `${where}${issue?.message ?? 'Invalid body'}` });
    }
    res.json(putUserTourState(userId, tourId, parsed.data));
  });

  return router;
}
