/** Tells the agents that plan an app what the check of its live site will look for. */
import { registerLaunchPlanItem } from '../../launch-plan-items.js';

registerLaunchPlanItem({
  id: 'live_site_security',
  kind: 'rule',
  title: 'Security of the live site',
  order: 80,
  text: () =>
    [
      'Agent Hub checks the public site after every deploy, and what it finds comes before features:',
      '',
      '- Every HTTPS answer has `Strict-Transport-Security: max-age=31536000; includeSubDomains`, a `Content-Security-Policy` with `frame-ancestors`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: strict-origin-when-cross-origin`, and no `X-Powered-By`.',
      '- Session cookies have `Secure`, `HttpOnly` and `SameSite=Lax` or `Strict`. The app runs behind a proxy that ends HTTPS.',
      '- Error pages show no stack trace in production.',
      '- A route that needs signing in is refused on the server, not only hidden in the browser. Its entry in `.agent-hub/features.yaml` says `requiresSignIn: true`, so that the check can prove it.',
    ].join('\n'),
});
