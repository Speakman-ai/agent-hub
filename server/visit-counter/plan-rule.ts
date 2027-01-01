/** Tells the agents that plan an app how its visits and sign-ups are counted. */
import { registerLaunchPlanItem } from '../launch-plan-items.js';

registerLaunchPlanItem({
  id: 'visitor_sources',
  kind: 'rule',
  title: 'Counting where visitors come from',
  order: 85,
  text: () =>
    [
      'Agent Hub counts visits and sign-ups by source in front of the app, without a cookie. The app needs no analytics for that:',
      '',
      '- The sign-up page has an address of its own without `#`, `?` or a parameter, such as `/sign-up`. Its entry in `.agent-hub/features.yaml` says `signUp: true`. Without it sign-ups are unknown.',
      '- A link the app gives people to share has a campaign tag that names the link and never the person, such as `?utm_campaign=made-with`.',
    ].join('\n'),
});
