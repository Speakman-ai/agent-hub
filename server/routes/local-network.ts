/**
 * Desktop network access settings and pairing (local mode only).
 *
 * Management routes answer only to loopback callers: the person at the
 * desktop turns network access on and issues the pairing token. The pair
 * route is how another device proves it holds the token; it sets a cookie
 * so the web client's iframes, images and same-origin sockets carry it too.
 */
import { Router, type Request, type Response } from 'express';
import {
  resolveLocalBindHost,
  type LocalNetworkSettings,
} from '../../shared/utils/localNetwork.js';
import {
  generatePairingToken,
  isLocalOwnerRequest,
  pairingCookie,
  hashPairingToken,
  pairingTokenMatches,
  writeLocalNetworkSettings,
} from '../local-network.js';

export interface LocalNetworkRouteDeps {
  localMode: () => boolean;
  dataDir: string;
  settings: () => LocalNetworkSettings;
  invalidate: () => void;
  /** Address the server is listening on right now. */
  boundHost: () => string;
  configuredHost: () => string | null;
  port: () => number;
  /** Addresses other devices can use to reach this machine. */
  reachableAddresses: () => string[];
  /** Close connections admitted with the pairing token (WebSockets are only checked at upgrade). */
  revokePairedConnections: () => void;
  now?: () => Date;
}

export default function createLocalNetworkRoutes(deps: LocalNetworkRouteDeps): Router {
  const router = Router();
  const now = deps.now ?? (() => new Date());

  function guardLocal(req: Request, res: Response): boolean {
    if (!deps.localMode()) {
      res.status(404).json({ error: 'Network access settings exist only on the desktop app.' });
      return false;
    }
    if (!isLocalOwnerRequest(req)) {
      res.status(403).json({ error: 'Change network access from the desktop app itself.' });
      return false;
    }
    return true;
  }

  function save(next: LocalNetworkSettings): void {
    writeLocalNetworkSettings(deps.dataDir, next);
    deps.invalidate();
  }

  function snapshot() {
    const s = deps.settings();
    const desired = resolveLocalBindHost({
      localMode: true,
      networkAccess: s.networkAccess,
      configuredHost: deps.configuredHost(),
    });
    const bound = deps.boundHost();
    return {
      networkAccess: s.networkAccess,
      boundHost: bound,
      port: deps.port(),
      restartRequired: desired !== bound,
      pairingTokenSet: Boolean(s.pairingTokenHash),
      pairingTokenCreatedAt: s.pairingTokenCreatedAt,
      upgradeNoticePending: s.upgradeNoticePending,
      addresses: s.networkAccess ? deps.reachableAddresses() : [],
    };
  }

  router.get('/api/local-network', (req, res) => {
    if (!guardLocal(req, res)) return;
    res.json(snapshot());
  });

  router.put('/api/local-network', (req, res) => {
    if (!guardLocal(req, res)) return;
    const body = (req.body ?? {}) as { networkAccess?: unknown; dismissUpgradeNotice?: unknown };
    if (body.networkAccess !== undefined && typeof body.networkAccess !== 'boolean') {
      res.status(400).json({ error: 'networkAccess must be a boolean' });
      return;
    }
    const current = deps.settings();
    const turningOff = body.networkAccess === false && current.networkAccess;
    save({
      ...current,
      networkAccess:
        typeof body.networkAccess === 'boolean' ? body.networkAccess : current.networkAccess,
      upgradeNoticePending:
        body.dismissUpgradeNotice === true ? false : current.upgradeNoticePending,
    });
    if (turningOff) deps.revokePairedConnections();
    res.json(snapshot());
  });

  router.post('/api/local-network/pairing-token', (req, res) => {
    if (!guardLocal(req, res)) return;
    const token = generatePairingToken();
    save({
      ...deps.settings(),
      pairingTokenHash: hashPairingToken(token),
      pairingTokenCreatedAt: now().toISOString(),
    });
    deps.revokePairedConnections();
    // The only time the plaintext leaves the server: it is stored as a hash.
    res.json({ token, ...snapshot() });
  });

  router.post('/api/local-network/pair', (req, res) => {
    if (!deps.localMode()) {
      res.status(404).json({ error: 'Pairing exists only on the desktop app.' });
      return;
    }
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!pairingTokenMatches(deps.settings().pairingTokenHash, token)) {
      res.status(401).json({ error: 'That pairing token does not match.' });
      return;
    }
    res.append('Set-Cookie', pairingCookie(token, req.secure));
    res.status(204).end();
  });

  return router;
}
