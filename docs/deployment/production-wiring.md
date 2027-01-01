# What a production app has without setup

A self-running project deploys on merge, shows its app's output on the Logs page and its uptime and use on the Infrastructure page, with nothing for a person to configure. Session replay is added to the app by an [unattended setup](#session-replay) run. Projects created without the self-running option have none of this, and the guided deploy, logs, infrastructure and replay setups are the same for them as before.

```mermaid
flowchart LR
  M["Merge to the default branch"] --> T["Merge trigger"]
  T -->|"waits for a person by default"| D["Production deploy"]
  D --> A["App on a production host"]
  A -->|"container output, use"| G["Agent of the host"]
  G -->|"its own connection"| H["Hub"]
  H --> L["Logs page"]
  H --> I["Infrastructure page"]
```

## Deploy on merge

A project created from a description is [launched](launch-run.md) first, and gets this trigger once its first deploy is verified. Until then a merge is a part of an app and deploys nothing. Any other self-running project gets it when it is created.

The Hub makes one deploy trigger: `production`, on a merge, for the default branch (`server/deploy/production-merge-trigger.ts`). It is an ordinary trigger on the Deployments page and follows the rules of all of them: it runs as the person automatic work runs as, a merge that arrives during a pause or over a spend limit is not deployed, and the deployment records that a merge started it. A squash, a merge by Finalize and a revert on the Hub count as merges. A push straight to the branch does not.

- **It waits for a person by default**, because "production deploy" is on the project's always-ask list. The merge creates the deployment, which then waits in the inbox. An owner who takes the kind off the list gets it deployed at once.
- `deploy.yaml` needs a `preview` block that says what to run. It does not have to name a `production` environment.
- A project from before this gets the trigger at its first merge, and that merge is deployed. One that a person turned off, changed or deleted stays that way.
- When the default branch changes, the trigger follows it at the next merge, unless a person changed its branch.

## Logs

The agent of each production host asks Docker for new output of every app container every 10 seconds and posts it with the token it already has (`server/finalize/runner-agent-production-observe.ts`). The apps have no part in it and still cannot reach the Hub. The Hub stores the lines (`server/preview/production-output.ts`) under a log source named **Production app**, which has no token and cannot be rotated, revoked or deleted. Filters, live view, issues, retention and the storage quota are those of every other source.

- **Masking.** The secret values this version of the app was built and started with are taken out first, those of the database and the mail relay included. They are kept encrypted with the version, so an old value is still masked after somebody changed or deleted it, for as long as that version prints it. Then the project's redaction rules apply. While the secrets cannot be read nothing is stored, and the host sends the lines again.
- **Level.** Taken from the line itself: a `level` field in JSON, a word such as `ERROR` near its start, or an exception. Which stream it came on decides nothing.
- **Gaps.** Docker keeps the last 30 MB per container, so output from while the Hub was down arrives later. The Hub stores where it got to together with the lines, so a failed write or a crash loses none and stores none twice. A container that prints more than 2000 lines or 512 KB in 10 seconds loses the older ones, and a line says so. After a restart of the host's agent that can be one line more, whose beginning it cannot tell. A single line longer than 16 KB is replaced by a note: Docker stores it in pieces, and a piece could hold half of a secret that nothing would recognize. What an app prints in its last seconds before it is stopped can be lost.
- What visitors request is in the [edge's request log](production-edge.md#request-log), not here.

## Uptime and use

`GET /api/projects/<id>/production/health`, on the Infrastructure page of web and mobile (`server/preview/production-health-history.ts`). It has one row per minute for seven days.

- **Uptime** is the part of minutes in which the version visitors get was up. A minute counts as down when it was seen down at any moment of it. Time a person had the app stopped does not count, nor time before it was first up, nor time its host was out of contact, since nobody knows then.
- **Restarts** are containers that ended and were started again.
- **CPU and memory** are measured once a minute with `docker stats`, all containers of the app together, against what is reserved for it. **Disk** is what the containers wrote, measured every five minutes, without their images. Data in the app's database is on the Database tab.

Nothing here asks AWS or needs an AWS profile.

## Session replay

`POST /api/projects/<id>/rum/setup-wizard` with `{"unattended": true}`, or `startUnattendedSetup({ kind: 'replay' })`, runs the `rum-setup` skill with nobody answering. The agent copies a recorder into the app's repository, and the change goes through Finalize. The Hub checks the commit itself: a key of the project, the recording address, and masking of all text and inputs have to be in it.

Visitors' browsers send recordings straight to the Hub's public recording address, `/api/replays`, which was made for other sites:

- The app and the Hub are on different registered domains. The edge serves no app under the Hub's.
- The recorder leaves cookies out of its requests, and the address sets none. It answers any site with `Access-Control-Allow-Origin: *`, and with that a browser withholds the answer from a page whose request carried cookies.
- The key in the page is public. It can add recordings to its project and nothing else, inside an hourly limit. **RUM** in the project's settings revokes it.
- The Hub's address can be read in the app's code. It gives a visitor nothing they could not have without it.

The run is refused with `replay_address_not_public` when the Hub's public URL is not HTTPS or is a private name.

All text, every input value (hidden inputs and buttons included) and every attribute that is not needed to draw the page are masked, comments are left out, addresses lose their query, fragment and password, and a CSS custom property is kept only when its whole value is colors, numbers and keywords. The recorder does this in the browser, and the Hub does it again when a recording arrives with a key of the project, since the recorder in an app can be an older copy. So text stays masked even if the app's copy is changed to record it. What is recorded as it is, such as `id`, `class` and `name`, is listed at the top of the recorder's file. Nothing is recorded in previews, on localhost, or for visitors who send Global Privacy Control or Do Not Track. A recording is sent when something fails on the page; **continuous** recording is off until an Admin turns it on for the project. It sends the page as soon as it is recorded and the rest every few minutes, when the page is hidden and when it is left. Browsers let a page that is being left send no more than 64 KB, so the last moments of a very busy page can be missing. A page whose recorded content is larger than 5 MB is not recorded, and the recorder stops for the visit when Agent Hub refuses three recordings in a row. Whether visitors have to be told or asked first depends on where they are, and is for the owner of the app to decide.

## Checking it with a real app

The tests use fake hosts, Docker and browsers. This is the same check with real ones. It needs a person, a throwaway self-running project whose app runs, and a Hub with the pool on. The agents of the hosts have to be of this version or newer: replace hosts from before it.

1. **Merge.** Merge a pull request. Expect a deployment of that commit on the Deployments page within a minute, waiting for approval. Allow it and expect it to go live. Take **Production deploy** off the always-ask list, merge again, and expect it to go live by itself.
2. **Logs.** Give the app a path that prints a line with the time, and open it. Expect the line on the Logs page within a minute, from the service that printed it. Print the value of one of its secrets and expect `***`.
3. **Restart.** Make the app end its process. Expect one restart on the Infrastructure page within a minute.
4. **Use.** Make the app use one core for five minutes. Expect the CPU bar at its limit. On the host, `sudo docker stats --no-stream` shows the same figures.
5. **Without the Hub.** Stop the Hub's container for five minutes while the app prints a line a minute. Start it and expect every line, each once.
6. **Replay.** Start the unattended replay setup and wait for its merge and deploy. Open the app at its public address, cause an error in the page, and expect a recording under Replays within a minute, with its text masked. In the browser's network panel, requests to `/api/replays` have no `Cookie` header.
7. **Another project.** Open a project created without the option. Expect no Production app source on its Logs page and the AWS setup on its Infrastructure page, as before.
