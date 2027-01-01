/**
 * What the checks of an app's site say, and what is kept of it from one look to the next.
 * Each kind of check names its codes and the item each belongs to ({@link SiteChecks}).
 */

/** Every single thing a check looks for, and the item it belongs to. The codes are stored. */
export type SiteChecks<Code extends string = string, Item extends string = string> = Readonly<
  Record<Code, Item>
>;

/**
 * What one check says. `ok` and `fault` were seen on the site. `undecided` says nothing of
 * it: what was known before stays, no card is opened and none is closed.
 */
export type SiteVerdict =
  | { is: 'ok' }
  | {
      is: 'fault';
      /** `missing`: it is not there. `failing`: it is there and does not do its job. */
      state: 'missing' | 'failing';
      /** A full sentence. It names addresses of the site and never quotes a page. */
      text: string;
      /** Nothing on the site is wrong: the app does not claim to have it. Files no card. */
      notClaimed?: true;
    }
  | {
      is: 'undecided';
      /** To follow "could not tell:". */
      reason: string;
      /** The site gave no answer this time, so the same version is asked again. */
      retry?: true;
      /** The plan does not want it, so an earlier fault is of no interest either. */
      leftOut?: true;
    };

/** One verdict per check, so none can be forgotten. */
export type SiteResult<Code extends string = string> = Record<Code, SiteVerdict>;

export interface SiteFault<Item extends string = string> extends Omit<
  Extract<SiteVerdict, { is: 'fault' }>,
  'is'
> {
  item: Item;
  /** Stable: the same problem has the same code at every deploy. */
  code: string;
}

export interface Undecided {
  reason: string;
  retry?: true;
  /** Deploys in a row after which it stayed undecided. */
  deploys?: number;
}

export interface SiteCheckRecord<Item extends string = string> {
  /** What is wrong as far as is known, also from earlier checks. */
  faults: SiteFault<Item>[];
  /** What the last check could not decide. An item with neither was seen to be there. */
  unknown: Partial<Record<Item, Undecided>>;
  deploymentId: string;
  /** Epoch ms. */
  checkedAt: number;
  /** The card that stands for the faults. Kept when a person cancels or deletes the card. */
  cardId: string | null;
  /** The codes that card was last told of. */
  cardFaults: string | null;
  /** Its description as the Hub wrote it, to see whether somebody changed it. */
  cardBody: string | null;
}

const codesOf = <Code extends string>(checks: SiteChecks<Code>): Code[] =>
  Object.keys(checks) as Code[];

/** What the check itself saw to be wrong. */
export const faultsSeen = <Code extends string, Item extends string>(
  checks: SiteChecks<Code, Item>,
  result: SiteResult<Code>,
): SiteFault<Item>[] =>
  codesOf(checks).flatMap((code) => {
    const verdict: SiteVerdict = result[code];
    if (verdict.is !== 'fault') return [];
    const { is: _, ...fault } = verdict;
    return [{ item: checks[code], code, ...fault }];
  });

/** What is wrong now: what was seen, and every earlier fault this check could not decide. */
export function faultsNow<Code extends string, Item extends string>(
  checks: SiteChecks<Code, Item>,
  before: readonly SiteFault<Item>[],
  result: SiteResult<Code>,
): SiteFault<Item>[] {
  const open = before.filter(({ code }) => {
    const verdict = (result as Partial<Record<string, SiteVerdict>>)[code];
    return verdict?.is === 'undecided' && !verdict.leftOut;
  });
  return [...faultsSeen(checks, result), ...open];
}

/** The items of which something could not be decided, and for how many deploys by now. */
export function undecidedNow<Code extends string, Item extends string>(
  checks: SiteChecks<Code, Item>,
  before: Pick<SiteCheckRecord<Item>, 'deploymentId' | 'unknown'> | null,
  result: SiteResult<Code>,
  deploymentId: string,
): SiteCheckRecord<Item>['unknown'] {
  const unknown: SiteCheckRecord<Item>['unknown'] = {};
  const notClaimed = new Set(
    faultsSeen(checks, result).flatMap((fault) => (fault.notClaimed ? [fault.item] : [])),
  );
  for (const item of new Set<Item>(Object.values(checks))) {
    // Without a page to look at, that the app names none is all there is to say.
    if (notClaimed.has(item)) continue;
    const own = codesOf(checks).filter((code) => checks[code] === item);
    const open = own.flatMap((code) => {
      const verdict: SiteVerdict = result[code];
      return verdict.is === 'undecided' ? [verdict] : [];
    });
    const wanted = open.filter((verdict) => !verdict.leftOut);
    // Part of an item can be left out with another one. The rest was looked at.
    const allLeftOut = wanted.length === 0 && open.length === own.length;
    if (allLeftOut) unknown[item] = { reason: open[0]!.reason };
    if (wanted.length === 0) continue;
    const earlier = before?.unknown[item];
    const again = before?.deploymentId === deploymentId;
    unknown[item] = {
      reason: [...new Set(wanted.map((verdict) => verdict.reason))].join(' '),
      deploys: earlier ? (earlier.deploys ?? 0) + (again ? 0 : 1) || 1 : 1,
      ...(wanted.some((verdict) => verdict.retry) && { retry: true as const }),
    };
  }
  return unknown;
}
