import https from 'https';

// ruleid: js-tls-reject-unauthorized-false
export const insecure = new https.Agent({ rejectUnauthorized: false });
// ok: js-tls-reject-unauthorized-false
export const secure = new https.Agent({ rejectUnauthorized: true });

export function disable() {
  // ruleid: js-tls-reject-env-disabled
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  // ok: js-tls-reject-env-disabled
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';
}
