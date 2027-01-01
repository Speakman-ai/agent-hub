/**
 * The kinds of action a self-running project can say always wait for a person
 * (`Project.autonomy.alwaysAsk`), and which of them a project asks about.
 *
 * {@link registerAlwaysAskKind} adds one from the module that performs it. What
 * asks is `requirePersonFor` in `always-ask.ts`. A project without the
 * self-running option, or with it turned off, is never asked about anything.
 */
import type { ProjectAutonomy } from '../shared/utils/projectAutonomy.js';
import type { Project } from './types.js';

export interface AlwaysAskKind {
  /** Name in settings and approvals, e.g. "Production deploy". */
  label: string;
  /** What it covers, in one sentence for settings. */
  description: string;
  /** How a request reads before its target: "<agent> wants to <verb> <target>". */
  verb: string;
  /** On the list of every project that did not take it off. */
  default: boolean;
  /**
   * Words in the action of an agent's `approval` request that mean this kind,
   * besides the kind's own id. The agent picks the action, so list synonyms.
   */
  actionWords?: readonly string[];
}

const kinds = new Map<string, AlwaysAskKind>();

/** Add a kind. The same id replaces. Returns a function that removes it. */
export function registerAlwaysAskKind(id: string, kind: AlwaysAskKind): () => void {
  if (!/^[a-z][a-z0-9_]*$/.test(id))
    throw new Error(`always-ask kind id "${id}" is not snake_case`);
  kinds.set(id, kind);
  return () => {
    if (kinds.get(id) === kind) kinds.delete(id);
  };
}

export function getAlwaysAskKind(id: string): AlwaysAskKind | null {
  return kinds.get(id) ?? null;
}

export function defaultAlwaysAsk(): string[] {
  return [...kinds].filter(([, kind]) => kind.default).map(([id]) => id);
}

function onList(autonomy: ProjectAutonomy, id: string): boolean {
  if (autonomy.alwaysAsk?.includes(id)) return true;
  return kinds.get(id)?.default === true && !autonomy.alwaysAskRemoved?.includes(id);
}

/** Whether this project asks a person before this kind of action. */
export function asksPersonFor(project: Project | null | undefined, id: string): boolean {
  if (!kinds.has(id)) throw new Error(`unknown always-ask kind "${id}"`);
  return !!project?.autonomy?.enabled && onList(project.autonomy, id);
}

/** The list with labels, for settings. Says what is stored even while the option is off. */
export function describeAlwaysAsk(autonomy: ProjectAutonomy) {
  return [...kinds].map(([id, { label, description }]) => ({
    kind: id,
    label,
    description,
    asks: onList(autonomy, id),
  }));
}

/** The stored fields after a person sets the list to exactly `list`. */
export function withAlwaysAsk(autonomy: ProjectAutonomy, list: readonly string[]): ProjectAutonomy {
  return {
    ...autonomy,
    alwaysAsk: [...new Set(list)],
    alwaysAskRemoved: [...kinds.keys()].filter((id) => !list.includes(id)),
  };
}

/** The first kind an agent's `approval` action is that `asks` accepts, or null. */
export function kindOfAction(action: string, asks: (id: string) => boolean): string | null {
  const words = action.split(/[_.-]+/);
  for (const [id, kind] of kinds) {
    const named = action === id || words.some((word) => kind.actionWords?.includes(word));
    if (named && asks(id)) return id;
  }
  return null;
}

/** The kind on this project's list that an agent's `approval` action is, or null. */
export function askedKindOfAction(
  project: Project | null | undefined,
  action: string,
): string | null {
  const autonomy = project?.autonomy;
  return autonomy?.enabled ? kindOfAction(action, (id) => onList(autonomy, id)) : null;
}

export const PRODUCTION_DEPLOY = 'production_deploy';
export const CUSTOM_DOMAIN_CHANGE = 'custom_domain_change';
export const OUTSIDE_MESSAGE = 'outside_message';
export const PURCHASE = 'purchase';
export const DEPLOYED_DATA_DELETION = 'deployed_data_deletion';
export const RAISE_SPEND_CAP = 'raise_spend_cap';
export const APP_ANNOUNCEMENT = 'app_announcement';
export const PAYMENT_ACCOUNT_CHANGE = 'payment_account_change';
export const PLAN_CHANGE = 'plan_change';

registerAlwaysAskKind(PRODUCTION_DEPLOY, {
  label: 'Production deploy',
  description: 'Deploying to the production environment.',
  verb: 'deploy',
  default: true,
  actionWords: ['deploy', 'release'],
});
registerAlwaysAskKind(CUSTOM_DOMAIN_CHANGE, {
  label: 'Custom domain change',
  description: "Adding, changing or removing the app's own domain.",
  verb: 'change the domain of',
  default: true,
  actionWords: ['domain'],
});
registerAlwaysAskKind(OUTSIDE_MESSAGE, {
  label: 'Message to someone outside the Hub',
  description: 'Sending, posting or submitting anything that people outside the Hub receive.',
  verb: 'send',
  default: true,
  actionWords: [
    ...['send', 'submit', 'publish', 'post', 'reply', 'comment', 'announce'],
    ...['email', 'mail', 'message', 'dm', 'sms', 'tweet', 'invite', 'contact'],
  ],
});
registerAlwaysAskKind(PURCHASE, {
  label: 'Purchase',
  description: 'Buying, ordering or subscribing to anything that costs money.',
  verb: 'purchase',
  default: true,
  actionWords: ['purchase', 'buy', 'order', 'pay', 'subscribe', 'checkout'],
});
registerAlwaysAskKind(DEPLOYED_DATA_DELETION, {
  label: 'Data deletion in a deployed environment',
  description: 'Deleting data that a deployed app uses.',
  verb: 'delete',
  default: true,
  actionWords: ['delete', 'remove', 'destroy', 'drop', 'purge', 'wipe', 'erase', 'truncate'],
});
// The autonomy settings take a loosening write from a person only
// (`autonomyLooseningRefusal`), so nothing has to ask for this one.
registerAlwaysAskKind(RAISE_SPEND_CAP, {
  label: 'Raising a spend cap',
  description: "Raising or removing one of the project's spend caps.",
  verb: 'raise a spend cap of',
  default: true,
});
registerAlwaysAskKind(APP_ANNOUNCEMENT, {
  label: 'Announcement to the users of the app',
  description: 'Mailing everyone who agreed to get news from the app.',
  verb: 'send the announcement',
  default: true,
  actionWords: ['announcement', 'newsletter'],
});
registerAlwaysAskKind(PAYMENT_ACCOUNT_CHANGE, {
  label: 'Payment account change',
  description: 'Connecting, replacing or disconnecting the Stripe account of the app.',
  verb: 'change the Stripe account of',
  default: true,
  actionWords: ['stripe'],
});
registerAlwaysAskKind(PLAN_CHANGE, {
  label: 'Price change outside your limits',
  description:
    "Changing a price past the plan's limits, adding, renaming or ending a plan, or moving existing subscribers to another price.",
  verb: 'change a plan of',
  default: true,
  actionWords: ['price', 'plan'],
});
