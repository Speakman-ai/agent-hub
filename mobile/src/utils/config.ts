import AsyncStorage from '@react-native-async-storage/async-storage';
import { getToken as getJwtToken } from './auth';
import { pairingHeaders, setPairingTokenFromApiKey, withPairing } from './pairing';
const STORAGE_KEY = 'agent-hub-connection';
// Connection config (AsyncStorage-backed)
// Mobile app is always remote — connects to an Agent Hub server.
const DEFAULT_CONFIG: Record<string, any> = {
  remoteUrl: '',
  apiKey: '',
};
let _cachedConfig: any = null;
/** Load connection config from AsyncStorage (cached after first read). */
export async function loadConnectionConfig() {
  if (_cachedConfig) return _cachedConfig;
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
      // Strip whitespace and surrounding quotes from apiKey (common paste artifacts)
      if (parsed.apiKey)
        parsed.apiKey = parsed.apiKey.replace(/\s+/g, '').replace(/^["']+|["']+$/g, '');
      _cachedConfig = parsed;
      setPairingTokenFromApiKey(parsed.apiKey);
      return _cachedConfig;
    }
  } catch {}
  _cachedConfig = { ...DEFAULT_CONFIG };
  return _cachedConfig;
}
/** Save connection config. */
export async function saveConnectionConfig(config: any) {
  // Strip whitespace and surrounding quotes from apiKey (common paste artifacts)
  const cleaned = { ...config };
  if (cleaned.apiKey) {
    cleaned.apiKey = cleaned.apiKey.replace(/\s+/g, '').replace(/^["']+|["']+$/g, '');
  }
  _cachedConfig = { ...DEFAULT_CONFIG, ...cleaned };
  setPairingTokenFromApiKey(_cachedConfig.apiKey);
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(_cachedConfig));
}
// URL resolution
/** Get API base URL — always remote. */
export function getApiBaseUrl() {
  if (_cachedConfig?.remoteUrl) {
    return `${_cachedConfig.remoteUrl.replace(/\/+$/, '')}/api`;
  }
  return ''; // No URL configured yet
}
/**
 * Get the server root URL (without `/api`) — used for building URLs to
 * server-static assets like `/uploads/captures/<id>/<filename>`.
 */
export function getServerBaseUrl() {
  if (_cachedConfig?.remoteUrl) {
    return _cachedConfig.remoteUrl.replace(/\/+$/, '');
  }
  return '';
}
/**
 * Image / WebView / download source for a URL. When it points at the
 * connected server, the request carries the same credentials as API calls
 * (login token or API key, plus a desktop pairing token), since a desktop
 * with network access refuses unpaired asset requests too. URLs on any other
 * host (and data: or file: URIs) get no headers, so credentials never leave
 * the server they belong to.
 */
export function serverAssetSource(uri: string | null | undefined): {
  uri: string;
  headers?: Record<string, string>;
} {
  const value = uri ?? '';
  const base = getServerBaseUrl();
  if (!value || !base) return { uri: value };
  let sameServer = false;
  try {
    sameServer = new URL(value).origin === new URL(base).origin;
  } catch {
    sameServer = false;
  }
  if (!sameServer) return { uri: value };
  const headers = getAuthHeaders() as Record<string, string>;
  return Object.keys(headers).length > 0 ? { uri: value, headers } : { uri: value };
}
/** Get WebSocket URL — always remote. */
export function getWsUrl() {
  if (_cachedConfig?.remoteUrl) {
    let wsUrl = _cachedConfig.remoteUrl.replace(/\/+$/, '').replace(/^http/, 'ws');
    const jwt = getJwtToken();
    if (jwt) {
      wsUrl += `?token=${encodeURIComponent(jwt)}`;
    } else if (_cachedConfig.apiKey) {
      wsUrl += `?apiKey=${encodeURIComponent(_cachedConfig.apiKey)}`;
    }
    return jwt ? withPairing(wsUrl) : wsUrl;
  }
  return ''; // No URL configured yet
}

/** Build the authenticated dedicated terminal WebSocket URL for a session. */
export function getTerminalWsUrl(sessionId: string) {
  if (!_cachedConfig?.remoteUrl) return '';
  let wsUrl = `${_cachedConfig.remoteUrl.replace(/\/+$/, '').replace(/^http/, 'ws')}/api/sessions/${encodeURIComponent(sessionId)}/terminal/ws`;
  const jwt = getJwtToken();
  if (jwt) {
    wsUrl += `?token=${encodeURIComponent(jwt)}`;
  } else if (_cachedConfig.apiKey) {
    wsUrl += `?apiKey=${encodeURIComponent(_cachedConfig.apiKey)}`;
  }
  return jwt ? withPairing(wsUrl) : wsUrl;
}
/** Dedicated agent-browser (screencast) WebSocket URL — `/api/sessions/:id/browser/ws`. */
export function getBrowserWsUrl(sessionId: string) {
  if (!_cachedConfig?.remoteUrl) return '';
  let wsUrl = `${_cachedConfig.remoteUrl.replace(/\/+$/, '').replace(/^http/, 'ws')}/api/sessions/${encodeURIComponent(sessionId)}/browser/ws`;
  const jwt = getJwtToken();
  if (jwt) {
    wsUrl += `?token=${encodeURIComponent(jwt)}`;
  } else if (_cachedConfig.apiKey) {
    wsUrl += `?apiKey=${encodeURIComponent(_cachedConfig.apiKey)}`;
  }
  return jwt ? withPairing(wsUrl) : wsUrl;
}
/** Get auth headers for API requests. JWT takes precedence over legacy apiKey. */
export function getAuthHeaders() {
  const jwt = getJwtToken();
  if (jwt) {
    return { Authorization: `Bearer ${jwt}`, ...pairingHeaders() };
  }
  if (_cachedConfig?.apiKey) {
    return { 'X-API-Key': _cachedConfig.apiKey };
  }
  return {};
}
