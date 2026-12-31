# Deploys of a production app

How a new version of a self-running project's app goes live without a break, and back when it fails. Only for projects created with the self-running option; the app runs on the [production hosts](production-host-pool.md) behind the [production edge](production-edge.md).

A deploy is a normal deployment of the environment `production` (`server/deploy/deploy-orchestrator.ts`), so approvals, the project's always-ask list and the lock work as for any other. `server/preview/production-deploy.ts` carries it out, one step every five seconds, from what the database says.

## The steps

```mermaid
flowchart TD
  A["Reserve a second place"] -->|"no room"| F["Failed: the old version was never touched"]
  A --> B["Build, migrate, start beside the old version"]
  B -->|"build, migration or health failed"| G["Stop the new version"] --> F
  B -->|"its host finds it healthy"| S["Switch the edge"]
  S -->|"edge does not confirm"| U["Switch back, wait until the edge confirms"] --> G
  S --> W["Watch window: both versions run"]
  W -->|"healthy to the end"| V["Verified: stop the old version"]
  W -->|"unhealthy"| R["Switch back, file a card, stop the new version"]
```

1. **Place.** The new version gets the size of the running one and needs a place of that size on the pool. Without one the deploy fails with `production_pool_full`, the project's owner gets one notice and the app is left alone. So plan room for **twice the size of an app** while it is deployed and watched. Apps deployed at different times can share that room.
2. **Build and migrate.** The version is built on the CI fleet. The host that takes it runs the `migrate` command of `deploy.yaml` before any container of the version starts.
3. **Health, before any visitor.** The host asks the health path of the `preview` block directly, on the machine. The Hub cannot reach a production host, so the host's report is the direct check. With a `health` block on the environment, the host also asks the new version for that address, as the edge would pass such a request on, and it has to answer `status` within `start_timeout_seconds`. So the `url` has to be an address of the app itself. A version that does not pass never gets a visitor. It is stopped and its place given back.
4. **Switch.** The edge sends new requests to the new version. Requests that are open finish on the old one.
5. **Watch window.** The old version keeps running, 300 seconds by default. Then it is stopped, which also ends WebSockets that are still open on it, or visitors are switched back.

Turning the self-running option off leaves out step 5: the old version is stopped 30 seconds after the switch.

### What the window looks at

Without a `health` block the host's report decides. With one, the Hub also asks its `url` every ten seconds, and `status` and `window_seconds` apply. `start_timeout_seconds` is for the time before the switch: a version that has visitors was healthy already, so it counts as failing after 30 seconds.

**An app that stops answering is switched back within two minutes**: 10 seconds until its host reports it, 10 until the Hub looks, 30 of failing, and up to 30 for the edge to confirm. One answer that is missed starts the window over. An app that keeps crashing but answers in between takes longer, until its host has used up the restarts. Time in which the Hub or the host was not in contact counts neither way, however long it is. The window then stays open, and later deploys wait, until the host reports again, is replaced, or a person stops the app. With a `health` block the Hub goes on asking its `url`.

A version that gets its visitors back is watched the way it was before, not the way the failed one asked for: for the `window_seconds` of its own `health` block (30 to 3600), or 300 seconds without one. It was verified already, so this watch holds the next deploy for that window plus one minute at most, also when its host is not in contact. Then the commit that waits is deployed. The watch itself goes on while the next version is built and started beside it, until visitors begin to move there, and pauses the project with `deploy_unhealthy` when the version fails. It is never switched back again.

## Migrations have to work with both versions

The old version serves visitors while the migration runs, and may get them back afterwards. The Hub cannot check that this works, and it cannot undo a migration, not even one that stopped half way. So:

> A migration must keep the version before it working. Add columns and tables first, and remove or rename what the old code still uses in a later deploy, once the new version is verified.

The text is `MIGRATION_RULE` in `shared/utils/productionDeploy.ts`, for whoever plans cards for an app's repository. The Deployments page shows it with each deploy that migrated. After a switch back it says that the old code now runs on the new schema; the card and the notice say so too.

A failed migration stops the deploy. Its output is on the step **Migrate the database**.

## Switching back

The health watch of `deploy/deploy-health-watch.ts` starts it as an `auto_rollback`, as for any deployment. It needs no approval and goes on while the project is paused, because it protects the live app. Nothing else gets past the approvals: a person or an agent who wants an older version asks for a normal deploy of it.

It files the `deploy_health` card. When there is no verified version before, or it cannot be switched back within five minutes, the project is paused with `deploy_unhealthy` and both versions are left where they are.

An app a person started by hand gets a deployment of its own at the first deploy after it, with the time it had been live by then. So there is a version to go back to. That time is history (`observed_seconds`); the watch after going back to it is the normal 300 seconds.

## One at a time

A deploy is over when its window is. `requestProductionDeploy({ project, environment, commit })` in `server/preview/production-release.ts` starts one for work no person asked for. It keeps the newest commit when another deploy is under way, so three merges during a deploy make one further deploy, of the last one. That is stored, and waits through a restart and a pause. A commit that arrives during a pause is refused, like every other deploy trigger. A deploy that has begun is finished also when a pause comes. A deploy trigger on a branch that names the hosted environment uses it. One that names another environment with `hosting: hub` is refused, because Agent Hub hosts only `production`. Every self-running project has [one for merges](production-wiring.md#deploy-on-merge), from its creation or once its [launch](launch-run.md) is over.

## After a restart of the Hub

| It was                        | What happens                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| Waiting in the queue          | It still does                                                                             |
| Being placed                  | The id of the version is stored first, so the same one is started, never a second         |
| Building, migrating, starting | It goes on. The build and the host work without the Hub                                   |
| Being switched                | Its health is checked again. Healthy: the edge is asked again. If not, visitors go back   |
| Being taken back              | The old version is asked for until the edge confirms; only then is the new one stopped    |
| In the window                 | The rest of the window is watched                                                         |
| Recorded and not begun        | It fails and says so. A queued commit is started again by itself; a person starts it anew |

Which version visitors are meant to get is one value per app (`current_instance_id`). Nothing here stops that version, or one the edge may still send visitors to. The steps of one app are taken one after another, so a deploy and its switch back never overlap. A deploy that finds another switch came in between fails, and leaves the visitors where that one sent them.

## Checking it with a real app

The tests use a simulated edge, host and app. This is the same check against a real one. It needs a person, a throwaway self-running project with a custom or built-in address, a Hub with the pool and the edge on, and room for two copies of the app.

1. Give the app a path that names its version (`/version`, answering with the commit) and one that takes 20 seconds to answer (`/slow`). Deploy it, and wait until the Deployments page says **verified**.
2. On any computer, ask every 200 ms and keep what comes back. Two or three requests at once keep up with it when one is slow. Stay under the edge's limit of 30 requests per second per visitor.

   ```bash
   url=https://<project>.<apps base>
   while :; do
     curl -s -o /dev/null -m 10 -w '%{time_total} %{http_code}\n' "$url/" >> polls.txt &
     sleep 0.2
   done
   ```

3. In a second terminal, watch the version: `while :; do date +%T; curl -s "$url/version"; echo; sleep 1; done`
4. Merge a visible change and press **Deploy latest commit** under Production app. While the step **Start it beside the running one and check its health** runs, start slow requests one after another: `while :; do curl -s -o /dev/null -w '%{http_code}\n' "$url/slow"; done`
5. When the page says **checking health**, the version from step 3 has changed. Wait for **verified**, then stop all three.
6. `awk '{print $2}' polls.txt | sort | uniq -c` has to show `200` only. `000` is a connection that failed, `502` and `503` come from the edge. Every slow request has to be `200` too.
7. **Going back.** Deploy a commit whose app answers its health path for 60 seconds and `500` after that. Polling again, expect the old version back within two minutes of the first `500`, **rolled back** on the page, and one card on the board. Failures between the first `500` and the switch are the app's own.
8. **A bad migration.** Deploy a commit whose `migrate` command is `exit 1`. Expect **failed** with `The migration ended with exit code 1.`, and only `200` in the polls.
9. **A restart.** Deploy again and restart the Hub's container while the version is built. Expect the deploy to finish, and only `200` in the polls.
