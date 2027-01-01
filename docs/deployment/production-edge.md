# Production edge

The public entrance of the production apps. Visitors of a self-running project's app reach this machine, which ends HTTPS and passes the request to the app on its [production host](production-host-pool.md). The Hub is not in that path: it only says what the edge should do.

Off by default. Without `enable_production_edge` in Terraform nothing of it exists, the Hub schedules nothing for it, and apps have no public address. Pull request environments do not use it: they stay behind the Hub's access check on the preview domain.

```mermaid
flowchart LR
  V["Visitor"] -->|"443"| E["Edge: Caddy"]
  E -->|"port of the app"| A["App on a production host"]
  S["Sync script on the edge"] -->|"held request: what is new?"| H["Hub"]
  S -->|"local socket"| E
  E -->|"certificates"| C["Let's Encrypt"]
```

## What the edge keeps

The edge has its routes, its certificates and the list of names it may hold certificates for on its own disk. Nothing it does for a visitor or for a certificate asks the Hub.

- **Configuration.** The Hub generates one Caddy configuration for all apps (`server/preview/production-edge-config.ts`). A script on the edge (`edge-sync.sh`) holds a request open at `GET /api/production-edge/config`, loads what it gets through a local socket, and names the version Caddy runs with its next request. Nothing connects to the edge for this, so there is no admin port to protect. The connection goes from the edge to the Hub and not the other way, because the edge's network denies the whole VPC.
- **What it runs.** The version is a digest of the configuration's content and is part of it, as Caddy's `@id`. Before each request the script reads it back from the running Caddy. It remembers none, so it also tells the Hub when Caddy was started again with an older one, and gets the current one. While a load goes on, or when Caddy does not answer, it says that it does not know. The Hub then counts no switch as done and stops no version of an app; after five minutes its Owners are told.
- **A slow load** is waited for however long it takes, because Caddy finishes it whether or not anyone waits. Visitors keep the configuration before until the new one is up.
- **Restart.** Caddy starts with the configuration it had last (`--resume`).
- **A configuration Caddy refuses** changes nothing for visitors. The Hub's Owners are told, as they are when the edge has been silent for five minutes.
- **Renewal** is Caddy's own work and goes on while the Hub is down.

### Certificates

Names are listed one by one and never issued on demand, so a stranger who points names at the edge causes no request to the certificate authority. The list is:

- the apps base and its wildcard, which cover every built-in address. A wildcard needs DNS validation. The edge's AWS role may write one record for that: the TXT record `_acme-challenge.<apps base>`.
- each custom domain whose DNS points at the edge, validated over HTTP or TLS on the edge itself.

Certificates, their keys and the account key are on an encrypted disk that is a resource of its own. It is attached again when the machine is replaced, as are the public addresses.

If the disk is lost, Caddy asks for everything again. That is one certificate for all built-in addresses and one per name of a custom domain. Let's Encrypt allows 300 new orders per account in 3 hours, 50 certificates per registered domain in 7 days and 5 for the same names in 7 days. Caddy itself starts at most 10 orders in 10 seconds and waits longer after each failure. Custom domains are different registered domains, so with fewer than about 300 names all come back within minutes; with more, the rest follow as the limit refills. Do not lose the disk five times in a week: the wildcard would then have to wait.

## Addresses

### Built-in

Every self-running project has `https://<project>.<apps base>` from its creation, with nothing to set up. The project id is used as it is when it is a DNS label. An id that is not one, that is reserved (`www`, `mail`, `admin` and so on) or that another organization's project has already, gets a cleaned form with a short hash. That form can be another project's id too, so there are 20 of them, always tried in the same order. A project keeps its name until it is deleted. One that could get none says so under **Web address** and in the setup status, and the Hub tries again every minute.

An app that is down, being built, stopped or not started yet gets a plain page with status 503. An address nobody has gets a 404 page. Neither says anything about the Hub.

### Custom domains

An Admin adds one under Project settings, **Web address**. Agent Hub shows the records and looks them up. It never changes DNS and never buys a domain.

| Domain                                | Record                                                                                                                            |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Subdomain, such as `shop.example.com` | CNAME to the built-in address                                                                                                     |
| Bare domain, such as `example.com`    | A and AAAA with the edge's fixed addresses. A provider with ALIAS, ANAME or CNAME flattening can use the built-in address instead |

A bare domain and its `www` name go together. The one that was added serves the app, and the other redirects to it once its DNS is right too.

1. **Waiting for DNS.** Looked up every minute for an hour, then every ten minutes for a day, then hourly. The page says what was found and what is expected. After 7 days the Hub stops.
2. **Getting a certificate.** Only now does the name reach the edge. DNS pointing here is the proof that whoever added it controls it.
3. **Live**, once the Hub has seen a valid certificate for it on the edge. The built-in address redirects to it from then on. All redirects are temporary and not kept by browsers, so names can change places and a removed domain leaves nobody stuck.

A live domain is looked up hourly. When its DNS has pointed elsewhere for 6 hours it is given up: not served, not renewed, and not taken back by itself if DNS points here again. So whoever registers the name later does not find the old app there. Name servers that do not answer count neither way.

Refused: a name another project on this Hub uses, anything under the apps base, and anything on the registered domain of the Hub or the previews. A CNAME to another app's address is wrong too, which keeps a name that was left pointing here from being taken over by another project. That last check cannot work for a bare domain, whose A record looks the same for every app: remove the DNS record of a domain you no longer use.

**Who may change it.** An Admin or Owner. When no person sent the change in Agent Hub, it waits for the project's owner in the inbox, and nothing changes until they allow it (`custom_domain_change` on the project's always-ask list). A denial, a day without an answer, or an answer that could not be carried out ends the request for good.

## What visitors send

- No credential of the Hub reaches an app: keys, tickets, sign-in and runner tokens, the operator's `AGENT_HUB_API_KEY` and the other secrets in the Hub's settings. A module of the edge (`ops/edge/hubcredentials`) knows them by value and takes them out wherever they stand: any header, a cookie, the query, the path (a `-` takes its place), a Basic sign-in, a URL in a header. That happens before the request is logged or answered, so the request log has none either. Cookies and headers with names of the Hub's own go whatever they hold. The app's own cookies, `Authorization` and `X-Api-Key` stay.
- `server/hub-credentials.ts` is the one list of what counts. Its test reads the source and fails for a kind of token, a header or a secret setting that is missing there. Secrets that can be any text go to the edge as six characters of a salted digest, never as themselves. About one other text in 16 million has the same six and would be dropped too.
- Two things cannot be told from an app's own: the password of a person's Hub account in a Basic sign-in, and sign-in tokens from before the Hub marked them (`kid` in `server/jwt.ts`). The latter expire within 7 days, so turn the edge on no sooner than a week after the update that brought it.
- `X-Forwarded-For`, `-Host`, `-Proto` and `X-Real-IP` are set by the edge. What a client sends in those, or in similar headers, is dropped, and so is any header with an underscore in its name, which many app servers read as a dash.

### Limits

Per app, so a flood at one does not touch another.

| Limit                    | Default                                 | Answer | Terraform variable                            |
| ------------------------ | --------------------------------------- | ------ | --------------------------------------------- |
| Requests of one visitor  | 30 per second, averaged over 10 seconds | 429    | `production_edge_visitor_requests_per_second` |
| Requests of all visitors | 200 per second                          | 429    | `production_edge_app_requests_per_second`     |
| Size of a request        | 25 MiB                                  | 413    | `production_edge_max_body_mb`                 |

Terraform writes them to the Hub's environment (`AGENT_HUB_PRODUCTION_EDGE_*`); the edge gets them with its next configuration, without a restart. The app limit counts whatever the visitor limit let through. A flood too large for the machine's network is not something this stops.

## Request log

One JSON line per request in the CloudWatch log group `/agent-hub/<name>-production-edge`, kept 30 days (`production_edge_log_days`). The Hub gets its name as `AGENT_HUB_PRODUCTION_EDGE_LOG_GROUP` and has no right to read it yet. Lines of requests have `logger` starting with `http.log.access`; the others are about certificates and configuration. What Caddy would write about single requests beside that is turned off, because it names the visitor.

| Field                                   | What                                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------------------------- |
| `ts`, `status`, `duration`, `size`      |                                                                                               |
| `org`, `project`                        | The app                                                                                       |
| `request.method`, `request.host`, `uri` | The query stays, without parameters that carry a way in (`token`, `code`, `email` and others) |
| `referrer`                              | Without its query                                                                             |

No address of the visitor, no other header and no cookie is written. Addresses are held in memory for the ten seconds of the visitor limit. Requests answered 429, and those for addresses nobody has, are not logged, so a flood does not fill the log.

## Visit counter

Beside Caddy runs a small program that counts visits by source, from request lines it gets over a local socket and keeps nowhere. Those lines have the visitor's address and browser, the log above does not. It can stop without any effect on apps. [Where visitors and sign-ups come from](visitor-sources.md) says what it counts and keeps.

## For code that builds on it

- `moveProductionTraffic(instanceId)` in `server/preview/production-edge.ts` sends an app's visitors to another live instance and resolves once the edge does it: the configuration the edge read from Caddy sends this app to that instance. An edge that does not say so within 30 seconds, or does not know, is a failure. Visitors are then most likely where they were, and nothing is stopped until the edge has said where they go. When a later switch of the same app comes in between, the earlier call ends as `superseded`: that one stands, so undo nothing. Open requests and WebSockets finish where they are, so stop the old instance a while later. Call it with the old instance to go back, and wait for `edgeReportedSince` when the move before was not confirmed. [Deploys](production-deploy.md) do all of that.
- `stopProductionInstance` in `production-environment.ts` refuses while the edge may still send visitors to the instance (`edgeMaySendTo` in `production-edge-routes.ts`): the configuration it named last does, or one it was handed since, or it does not know what it runs. `takeDownProductionInstance` does not ask. It is for stopping the whole app.
- `setDomainRecords(domainId, source, records)` in `production-domains-store.ts` shows more DNS records on a domain and looks them up with its own.
- `publicUrlOf(projectId)` and `readProductionDomain` in `production-domains.ts` say where an app is reached.
- With [email](production-mail.md) turned on, `/_mail/unsubscribe/*` on every address of an app goes to the mail relay instead of the app.
- Ports of apps are counted up over all hosts and starts. An edge that has not heard of a change yet finds nothing at an old address, never another app.

## Setting it up

The operator does this once per Hub. Nothing of it is for an agent: no DNS or AWS credentials are ever given to one.

1. **Register a domain for apps**, such as `example-apps.com`. It has to be a registered domain of its own. Under the Hub's or the previews' domain, an app could set cookies the Hub reads. Terraform refuses a base that contains or is part of the Hub's domain; the Hub also refuses one with the same registered domain, says why on the Web address page, and sends the edge nothing.
2. **Create a public Route 53 hosted zone for it** in the Hub's AWS account and point the registrar at its name servers. The preview wildcard works the same way, except that there AWS issues the certificate and a load balancer holds it; here the edge validates and holds it itself. A domain that has to stay at another DNS provider does not work, because the edge can only write to Route 53.
3. **Turn the pool on first** ([Production host pool](production-host-pool.md)).
4. **Publish the edge image.** `ops/edge/Dockerfile` builds it from the root of the repository. After `enable_production_edge` is applied with `manage_ecr_public_repositories`, the release workflow pushes it as `agent-hub-edge:<hash>`, a hash of what it is built from. For the first apply, push it by hand or apply the repository alone with `-target`.
5. **Set the variables and apply:** `enable_production_edge`, `production_edge_apps_base`, `production_edge_zone_id`, `production_edge_acme_email`, `production_edge_image_uri`. For a first try set `production_edge_acme_directory` to Let's Encrypt's staging directory. Browsers do not trust its certificates, so custom domains stay at "Getting a certificate".
6. **Give the Hub its settings.** The release sync brings the non-secret ones. Add `AGENT_HUB_PRODUCTION_EDGE_TOKEN` to its `.env` from the secret `agent-hub/<project>-production-edge-token` and restart it.
7. **Start apps again** that ran on hosts from before this version: they have no port for the edge.

`terraform init -backend=false && terraform test` in `ops/terraform` plans all of it with no account.

### Public Suffix List

All built-in addresses share the apps base, so one app can set a cookie for `.example-apps.com` that a browser sends to the others. It cannot read theirs, but it can plant one, which matters for an app that trusts a cookie's name alone. Browsers prevent it for domains on the [Public Suffix List](https://publicsuffix.org/submit/), which is what other hosts do. Submit the apps base to its private section once real apps run there: a pull request from the domain's owner, a `_psl` TXT record, and more than two years of registration left. Small projects are often declined, and it takes months to reach browsers, so until then apps should name their cookies with the `__Host-` prefix, which no other app can set. A custom domain is not affected.

### Updating

A new `production_edge_image_uri` or machine setting replaces the machine: visitors get no answer for the minutes until the new one runs. The addresses, certificates and configuration stay. There is one edge, in the pool's availability zone. EC2 moves it to other hardware by itself when its hardware fails.

The image build runs the tests of the edge's own modules. After a change to `ops/edge`, also run the generated configuration in the Caddy it builds (`docker cp` takes `/usr/bin/caddy` out of the image):

```bash
cd server && EDGE_CADDY_BIN=/path/to/caddy npx vitest run preview/production-edge-config.caddy.test.ts
```

## Checking it by hand

This needs a person, a throwaway self-running project, a domain you control and a Hub with the pool and the edge on. It is what the tests cannot show.

1. **Built-in address.** Start the project's app. In a private window with no Hub sign-in open the address on its Production app card. Expect the app over HTTPS with a certificate for `*.<apps base>`.
2. **Nothing of the Hub's arrives.** With an app that prints its request headers:

   ```bash
   curl -s https://<project>.<apps base>/ -H 'Cookie: ah_pr_env=1; mine=2' -H 'X-Forwarded-For: 1.2.3.4' -H 'X-Agent-Hub-Session-Id: x'
   ```

   Expect only `mine=2`, your own address, and no `X-Agent-Hub` header.

3. **Wrong record.** Add a subdomain of your domain and point it at `192.0.2.1`. Expect the page to say so. Correct it, press **Check now**, and expect **Live** within a few minutes and the built-in address to redirect.
4. **Bare domain.** Change to the bare domain with the A and AAAA records shown, and give `www` its CNAME. Expect the bare one to serve and `www` to redirect. Remove the domain and expect the built-in address to serve again.
5. **Without the Hub.** Stop the Hub's container. Expect the app to answer as before. Open a shell on the edge with SSM Session Manager, run `sudo systemctl restart agent-hub-edge` and expect it to answer again within seconds. In the app's container cause a crash and expect it back within seconds.

   Then start the Hub and check what the edge says of itself. On the edge:

   ```bash
   sudo curl -s --unix-socket /run/agent-hub-edge/admin.sock http://localhost/config/ | jq -r '."@id"'
   journalctl -u agent-hub-edge-sync | grep loaded | tail -1
   ```

   Expect the same version twice. Now let the edge start with an older configuration: copy `/var/lib/agent-hub-edge/config/caddy/autosave.json` aside, add a custom domain so that a new one is loaded, run `sudo systemctl stop agent-hub-edge`, put the copy back and start the service again. Expect `loaded` with the newer version in the journal within a minute.

6. **Renewal without the Hub.** Stop the Hub again. On the edge, move the custom domain's certificate away and restart Caddy, which then has to get a new one:

   ```bash
   sudo mv /var/lib/agent-hub-edge/data/caddy/certificates/*/<domain> /tmp/
   sudo systemctl restart agent-hub-edge
   ```

   Expect `https://<domain>` to answer with a certificate issued today. Start the Hub again and expect the Web address page to show no problem. Do this once: it counts against the five certificates per week.

7. **A burst.** `seq 2000 | xargs -P 100 -I{} curl -s -o /dev/null -w '%{http_code}\n' https://<project>.<apps base>/ | sort | uniq -c`. Expect `429` among the answers while another app answers `200`.
8. **A pull request environment is still private.** Open one in the private window and expect the Hub's sign-in page.
9. **From inside.** On a production host run `sudo agent-hub-pool-check app <instanceId>` and expect `ok` on every line.

`journalctl -u agent-hub-edge-sync` on the edge shows why a configuration did not arrive.

## Why Caddy

It has what this needs in one process: certificates by name and by wildcard with renewal, a whole configuration loaded at once and rolled back when it is wrong, the last one resumed at start, headers and cookies rewritten, and request logs with fields removed. Request limits, Route 53 and the credentials module are compiled in. Traefik has limits built in but cannot remove one cookie and keep the rest without a plugin, and replaces an app's own error pages when it shows its own. nginx needs another program for wildcard certificates.

## Sources

Read on 2026-12-30.

- [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https): names, on-demand issuance and why it must be restricted, renewal, retries and its own limit of 10 orders in 10 seconds
- [Caddy API](https://caddyserver.com/docs/api): `/load` blocks until the load is over and keeps the old configuration when a new one fails; `GET /config/`; `@id`; `--resume`
- [caddy.go](https://github.com/caddyserver/caddy/blob/v2.11.9/caddy.go) and [admin.go](https://github.com/caddyserver/caddy/blob/v2.11.9/admin.go) of the version in `ops/edge/Dockerfile`, read on 2026-12-31: a load does not end when its client leaves, reading the configuration waits for it, and a configuration that could not be stored for `--resume` is only logged
- [reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy): forwarding headers, and `stream_close_delay`, without which a new configuration closes WebSockets
- [log](https://caddyserver.com/docs/caddyfile/directives/log) and [log_append](https://caddyserver.com/docs/caddyfile/directives/log_append)
- [caddy-ratelimit](https://github.com/mholt/caddy-ratelimit) and [caddy-dns/route53](https://github.com/caddy-dns/route53)
- [Let's Encrypt rate limits](https://letsencrypt.org/docs/rate-limits/), [challenge types](https://letsencrypt.org/docs/challenge-types/), [CAA](https://letsencrypt.org/docs/caa/) and [IPv6](https://letsencrypt.org/docs/ipv6-support/)
- [Route 53 conditions](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/specifying-rrset-conditions.html): how the edge's role is held to one record
- [Public Suffix List guidelines](https://github.com/publicsuffix/list/wiki/Guidelines)
