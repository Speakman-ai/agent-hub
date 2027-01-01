# Where visitors and sign-ups come from

Visits and sign-ups of each production app by source, for projects created with the self-running option. They are on the **Sources** page of the project, in the operations report, in what the product owner reads before it plans, and in `GET /api/projects/:projectId/acquisition`. Goals can be measured by `visits`, `sign_ups` and `sign_up_conversion`. Any other project has none of this.

Agent Hub sets no cookie, puts nothing into the app's pages and identifies no visitor. What is stored is how many visits a source brought on a day.

## How it works

```mermaid
flowchart LR
  V["Visitor"] --> C["Caddy on the edge"]
  C -->|"request line, local socket"| K["Counter, in memory"]
  K -->|"counts"| D["File on the edge"]
  S["edge-visits.sh"] -->|"reads and deletes"| D
  S -->|"one batch every 5 minutes"| H["Hub: counts per day"]
```

- **Caddy** sends each request line to a socket on the same machine, through a log writer of its own (`ops/edge/visitstream`). While nobody listens, lines are dropped. Caddy's built-in `net` writer was not used because it writes such lines to stderr then, which is stored. A request never waits for the counter.
- **The counter** (`server/visit-counter/`) runs beside Caddy from the same image, without a network, a secret, swap or core dumps. It turns lines into counts and writes only those to the edge's disk.
- **`edge-visits.sh`** brings the counts to the Hub. Nothing connects to the edge, as for its configuration.
- **The Hub** adds a batch to its counts (`server/project-acquisition-store.ts`) and answers every question from them.

Apps are served the same whether the counter runs or not, and whether the Hub is there or not.

### After an outage

While the Hub is away the counts add up on the edge's disk, by the day they happened on, and arrive in one batch later. Each batch has an id it keeps, and the Hub counts an id once, so an answer that got lost or a crash in between counts nothing twice. A counter that is killed loses up to a minute of counts; one that is stopped loses only the visits that were going on.

### What the Hub has to run

The job `visitor-sources` reads the sign-up page from the feature map of each self-running project every five minutes and deletes counts older than 400 days. A second Hub does not run it.

## What counts

**A visit** begins when a browser opens a page of the app from outside of it, with a status below 400. It is over half an hour after its last request, and at midnight UTC. So these are visits, not people: somebody who comes back the next day is a new visit. Everything opened in between belongs to the visit and to the source it began with, also after a detour over another site to sign in or pay.

**The source** of a visit is the first of these that there is:

1. `campaign:<name>`: `utm_campaign` on the address that was opened, or `utm_source` when there is none;
2. `referrer:<host>`: the site the link was on, without `www.`;
3. `direct`: neither.

To find the visits of one link again, give it a campaign name of its own and look for that key. The link "made with" on pages people share should have `utm_campaign=made-with`.

**A sign-up** is a visit that reached the sign-up page. That says somebody wanted to sign up. It does not say that an account was made: the edge cannot see that. Which page it is, the app's feature map says:

```yaml
- id: sign-up
  name: Sign up
  route: /sign-up
  signUp: true
  steps: [Open the page and enter an email address]
  proof: [The start page greets the new user]
```

One feature can have `signUp: true`. Without one sign-ups are **unknown**, not zero. They are unknown as well when the route has a `#`, a `?` or a parameter in it. In an app that changes pages without asking the server, the sign-up page is noticed by the first thing it loads or sends. Counting begins when the field is on the default branch and is not made up for earlier visits.

Unknown stays unknown in a sum. When some visits of a source, a day or a period came before the page was declared, its sign-ups are unknown, not the part that was counted. The day of the change is among them for the sources it had visits from. Goals measured by `sign_ups` or `sign_up_conversion` read "Not readable" with the date from which they can be read, seven days after the last visit that was not measured, and the product owner is told that an epic's effect on them is not known. A period without any visit has 0 sign-ups, and no conversion.

An edge whose image is older than this adds up visits from before and after the change that wait in the same batch, usually five minutes, as if all were measured.

**Left out** are:

- requests without `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document`, which browsers send since 2023 when somebody opens a page, and programs usually do not;
- pages a browser loads ahead (`Sec-Purpose`, `Purpose`, `Next-Router-Prefetch`);
- crawlers, by their user agent, as the library [isbot](https://github.com/omrilotan/isbot) lists them;
- the Hub's own checks, by their user agent, which begins with `Agent-Hub-`. The edge does not know the Hub's address, so it cannot tell them by that;
- the way from the built-in address, or from `www`, to the custom domain. The visit is counted where it ends up.

This does not catch everything. A program that poses as a browser counts as a visit. Several people behind one address with the same browser version count as one visit within half an hour.

## Privacy

To tell that a later request belongs to an earlier landing, something has to connect the two. The counter keeps a keyed hash (HMAC-SHA256) of the visitor's address, the browser's name and the app for that:

- It is in the memory of one process on the edge and nowhere else: not on a disk, in a log, at the Hub or in a database.
- It is gone 30 minutes after the last request of the visit.
- The key is random, is never written down and is replaced at midnight UTC, when all hashes go too. No two days and no two apps can be connected. Cookieless analytics tools work the same way but keep the hash for a day or store it.

What is kept of a request:

| From                | Kept                                                                            | Dropped                                             |
| ------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------- |
| Address, user agent | Nothing                                                                         | Everything                                          |
| Referrer            | The host                                                                        | Path, query, hosts that are numbers or one word     |
| Opened address      | The campaign, and the first part of the path, with `/*` for more below it       | Every other parameter and every deeper part         |
| Names               | Lower case letters, digits and `. _ + -`, up to 64 characters (hosts up to 100) | What looks like an email address, a number or a key |

Names that are dropped count under **Other sources** and **Other pages**.

**Small counts.** One visit from a small personal site can say who it was. A site that brought a single visit on a day, and a page on which a single visit began, is not named on that day; it counts under Other. The sum stays right. Two was chosen because official statistics call cells of one or two unsafe and use limits from 3 to 10 for data about people's lives; here a cell says only that somebody followed a public link, and a new app has days with few visits, where a higher limit would hide everything. Campaigns are always named: the project made them up, and they say nothing about who followed them. The database has the counts before this rule is applied.

**How long request lines exist.** The line with the address exists for the moment the counter reads it. The [request log](production-edge.md#request-log) without addresses is another one, kept 30 days in CloudWatch, and the Hub does not read it.

**What the law says of it**, as of 2027-01-01. This is not legal advice, and who runs an app decides what its privacy notice says:

- While it exists, the hash is personal data. A keyed hash whose key exists is pseudonymous, not anonymous (WP216, Guidelines 01/2025), and so is the address it is made of. That is true for the minutes of a visit. The stored counts are not about a person.
- The ePrivacy rules can apply to an address and a user agent although every browser sends them (Guidelines 2/2023, sections 43 and 54 to 56). The same text says that this does not always mean consent is needed.
- The French regulator lets plain audience measurement go without consent under conditions, among them that people are told and that the figures are used for nothing else. So say in the app's privacy notice that visits are counted by source without cookies.

## Turning it on

It comes with a [production edge](production-edge.md) whose image was built since the counter was added. The edge tells the Hub with each request for its configuration what its image can do, and the Hub sends the part for the counter only then. An edge with an older image goes on as before and counts nothing.

## Checking it by hand

This needs a person, a Hub with the edge on and a throwaway self-running project with a running app. It is what the tests cannot show.

1. On the edge, `systemctl status agent-hub-edge-counter agent-hub-edge-visits` shows both running, and `journalctl -u agent-hub-edge-counter` has `started` and nothing about requests.
2. Put a link to `https://<project>.<apps base>/?utm_campaign=hand-check` on a page, open it in a private window and go on to the sign-up page. After ten minutes Sources has `hand-check` with 1 visit and 1 sign-up. Open two more pages and expect no second visit.
3. Run `curl https://<project>.<apps base>/` a few times and expect no new visit.
4. Stop the Hub, open the link in another browser, wait ten minutes, start the Hub, and expect the visit within a few minutes, once.
5. On the edge, `sudo grep -rc '<your address>' /var/lib/agent-hub-edge/visits` prints 0 for every file, and the app's lines in the CloudWatch log group have no `agent`, `hosts` or `remote_ip`.

## After a change

The counter is part of the edge image. Run its tests, then the generated configuration in the built Caddy, which also sends a visit through the counter's rules:

```bash
cd server && EDGE_CADDY_BIN=/path/to/caddy npx vitest run visit-counter preview/production-edge-config.caddy.test.ts
```

## Sources

Read on 2027-01-01.

- [Plausible: data policy](https://plausible.io/data-policy): a hash of a daily salt, the domain, the address and the user agent; the salt is deleted every 24 hours
- [Fathom: data](https://usefathom.com/data): the same with a salt that changes at midnight UTC; the signatures stay with the stored events
- [Matomo: how config_id is made](https://matomo.org/faq/general/how-is-the-visitor-config_id-processed/): a random seed that is discarded each day
- [Article 29 Working Party, Opinion 05/2014 on anonymisation techniques](https://ec.europa.eu/justice/article-29/documentation/opinion-recommendation/files/2014/wp216_en.pdf) (WP216): salted and keyed hashes are pseudonymisation
- [EDPB Guidelines 01/2025 on pseudonymisation](https://www.edpb.europa.eu/system/files/2025-01/edpb_guidelines_202501_pseudonymisation_en.pdf), version for public consultation
- [EDPB Guidelines 2/2023 on the technical scope of Article 5(3) of the ePrivacy Directive](https://www.edpb.europa.eu/system/files/2024-10/edpb_guidelines_202302_technical_scope_art_53_eprivacydirective_v2_en_0.pdf), version 2.0
- [CNIL: analytics on websites and apps](https://www.cnil.fr/en/sheet-ndeg16-use-analytics-your-websites-and-applications), from 2020
- [UK Government Analysis Function: disclosure control for tables from administrative data](https://analysisfunction.civilservice.gov.uk/policy-store/sdc-for-tables-produced-from-administrative-data/) and [Australian Bureau of Statistics: treating aggregate data](https://www.abs.gov.au/about/data-services/data-confidentiality-guide/treating-aggregate-data), from search results: cells of 1 or 2, and that no limit has a strict statistical basis
- [Caddy: log](https://caddyserver.com/docs/caddyfile/directives/log) and [netwriter.go](https://github.com/caddyserver/caddy/blob/v2.11.9/modules/logging/netwriter.go): what `net` does when its socket is gone
- [isbot](https://github.com/omrilotan/isbot): what its rule is, and that it does not recognize programs that hide what they are
