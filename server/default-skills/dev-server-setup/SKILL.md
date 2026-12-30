---
name: dev-server-setup
description: >-
  Guided walkthrough for authoring a project's managed dev-server config
  (`prEnv.devServer`). Triggered by Settings → Dev Server → Agent walkthrough
  or POST .../dev-server/setup-wizard. Reads the server-precomputed repo scan
  (start-command candidates, package manager, monorepo layout, framework/port
  guesses, existing config, README), confirms the start command, port map,
  health path, and env/secret split interactively, then persists via
  dev-server/setup-apply. Also checks the app itself is reachable from a remote
  browser (bind address, host allowlist, API base URL, trusted origins). The
  config lives in projects.json; only the reachability fixes touch the repo.
version: 1.6.0
keep-coding-instructions: true
---

# Dev Server Setup — author `prEnv.devServer`

Agent Hub runs the project as a **managed long-lived process** for session
previews: it spawns `devServer.startCommand` inside the session env, injects
non-secret env + resolved secrets, and maps `portMap[]` internal ports out
through the authenticated preview proxy. Your job is to author that config with
the user, then POST it to `setup-apply`.

The config itself is stored in the project record (`projects.json`), not in a
repo file — unlike the preview/rum/finalize wizards, there is nothing for
Finalize to push. The one exception is step 7: most apps assume the browser runs
on the same machine as the server, which is false for a preview, and correcting
that means editing the repo. Commit those edits on this session's branch.

This is a worktree-backed session, so you can boot the preview yourself and
verify the dev server comes up. Setup is not finished until it does.

Preview is gated **solely** by a configured `devServer.startCommand`: once
`setup-apply` persists one, **Start preview** works. The legacy `prEnv.enabled`
flag is a **no-op** — a leftover of the removed PR-environments subsystem that
the dev-server runtime never reads. There is no enable toggle to flip, and
`enabled: false` in the project config does **not** block the preview. Never
report it to the user as a blocker.

## Bound values

- **`PROJECT_ID`**, **`PROJECT_CWD`** — from kickoff. `PROJECT_CWD` is where the
  draft was scanned; your working directory is this session's worktree clone.
- **`$AGENT_HUB_URL`**, **`$AGENT_HUB_API_KEY`** — set for curl. Send
  `-H "X-API-Key: $AGENT_HUB_API_KEY"` on `setup-apply` and `wizard-complete`.
  If a wizard call returns HTTP **401**/**403**, halt and report the auth
  failure. **Never** ask the operator to paste a token into chat.

## Draft (start here)

The kickoff prompt embeds a server-computed draft — do **not** re-run scanners.
Key fields:

- `startCommandCandidates[]` — each `{ command, script, raw, recommended }`
  parsed from `package.json` scripts (package-manager aware). Offer these as
  `agenthub:ask` options, recommended first.
- `packageManager` — `npm` | `pnpm` | `yarn` | `bun` | null.
- `isMonorepo` / `monorepoDirs[]` — when true, decide whether the command runs
  from the repo root or a subdir; set `devServer.cwd` to the subdir.
- `frameworks[]` / `portGuesses[]` — inferred defaults for the port map.
- `healthPathGuess` — sensible readiness path default (usually `/`).
- `existing` — the project's current `prEnv.devServer` (edit it, do not clobber).
- `readme` — `{ path, excerpt }` for how the team runs the app locally.

## `prEnv.devServer` schema (mirror `server/dev-server-config.ts`)

| Field            | Contract                                                                                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `startCommand`   | Non-empty string, run via `sh -c` from `cwd`/worktree root. Default `npm run dev`. Run backing services first if needed, e.g. `docker compose up -d --wait db && npm run dev`.                         |
| `buildCommand`   | Optional. Runs to completion before `startCommand` (e.g. `npm ci`, `docker compose build`). A non-zero exit fails the start.                                                                           |
| `seedCommand`    | Optional. Fills an empty database with test data. Finalize QA environments only: a fresh checkout per commit, after `buildCommand`, before `startCommand`. Must start any database it needs.           |
| `env`            | Map of **non-secret** `KEY: value`. POSIX key names. Reserved keys rejected: `PORT`, `AGENT_HUB_*`, `NODE_*`, `PATH`, `HOME`.                                                                          |
| `secretKeys`     | Array of secret **names** only — references into the encrypted project-secrets store. Must be disjoint from `env`. Plaintext never goes here.                                                          |
| `portMap`        | Up to 16 `{ internalPort, label, primary? }`. Unique ports; exactly one `primary` (auto-promoted to the first if you omit it). Primary keeps `/preview/proxy/`; extras get `/preview/proxy/p/<port>/`. |
| `healthPath`     | Optional readiness path on the primary port. Must start with `/`.                                                                                                                                      |
| `readyTimeoutMs` | Optional int, 5000–3600000. Max wait for `healthPath` 2xx before the preview flips to failed.                                                                                                          |
| `cwd`            | Optional worktree-relative subdir (monorepo). No leading `/`, no `..`.                                                                                                                                 |

## Walkthrough

1. **Read the README** at `PROJECT_CWD/<draft.readme.path>` and summarize local run steps.
2. **Start command** — `agenthub:ask` with `startCommandCandidates[].command`. For a monorepo, set `cwd` to the app subdir.
3. **Port map** — ask for each internal port + short label; mark one primary. Seed defaults from `portGuesses`.
4. **Health path** — ask (default `draft.healthPathGuess`); optional.
5. **Seed command** — if the app has a database and the repo has a command that fills it with test data, set `seedCommand`. Session previews never run it; Finalize QA does, before the app starts, so include what it depends on (`docker compose up -d --wait db && npm run db:seed`).
6. **Env vs secrets** — scan `process.env` / `import.meta.env` usage (`Read`/`grep` the source). For each var, ask whether it is non-secret (→ `env`) or a secret (→ `secretKeys` + a value stored via `secrets.env`). Never echo secret values back.
7. **Reachability from a remote browser** — work the checklist below and edit the repo where it fails. Skipping this is how a preview goes green and still shows a blank page or an app whose every request fails.
8. **Persist, then verify** — POST `setup-apply`, boot the preview, and fix until it comes up (see **Verify** below). Do not finish before that.

## Reachability from a remote browser

A preview browser is **not** on the machine running the app. It reaches a dev
server in the session env through the Hub's authenticated proxy, so four
assumptions that hold locally break, three of them silently. Check each against
the repo and fix what fails — these are real code edits, so commit them.

| #   | Assumption that breaks       | How it shows up                                                                | Fix                                                                                                                                                                                                          |
| --- | ---------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Server binds `127.0.0.1`     | Preview never goes ready; health probe times out                               | Bind `0.0.0.0` (`vite --host 0.0.0.0`, `ng serve --host 0.0.0.0`, `manage.py runserver 0.0.0.0:8000`, `rails s -b 0.0.0.0`). Prefer a flag in `startCommand` over editing config.                            |
| 2   | Host header is trusted       | Blank page, or a 400/403 the dev server explains in its own log                | Allow the proxied host. Vite `server.allowedHosts`, webpack-dev-server `allowedHosts`, Django `ALLOWED_HOSTS`, Rails `config.hosts`. The proxy sends a container address that is not knowable ahead of time. |
| 3   | The API is at a loopback URL | **Page loads, every request fails.** The nastiest one — the preview looks fine | The client must not hardcode `http://127.0.0.1:<port>` / `localhost`. Derive it same-origin (see below) so extra ports resolve through their proxy mount.                                                    |
| 4   | Cross-site POSTs are trusted | GETs fine, every form/login 403s                                               | Trust the preview origin: Django `CSRF_TRUSTED_ORIGINS`, Rails `protect_from_forgery` origin check, any framework "trusted origins" list.                                                                    |

**Deriving the API base URL (#3).** The primary port is served under a base href
of `/api/sessions/<id>/preview/proxy/`, and every other port in `portMap` is
mounted at `/p/<port>/` on that same origin. So resolve the API root from the
document's base URI when one is present and fall back to the loopback default
otherwise, which leaves plain local dev untouched:

```ts
function resolveApiRootUrl(): string {
  const loopback = 'http://127.0.0.1:8000'; // unchanged for local dev
  if (typeof document === 'undefined') return loopback;
  const base = new URL(document.baseURI);
  const mount = /^(\/api\/sessions\/[^/]+\/preview\/proxy)\/$/.exec(base.pathname);
  return mount ? `${base.origin}${mount[1]}/p/8000` : loopback;
}
```

Match the `<id>` segment as above rather than expecting a UUID: a Finalize QA
environment serves the same paths under a fixed name. It also refuses a page's
requests to loopback, so an app that skips this step fails QA.

Staying same-origin is what keeps the preview's auth cookie attached and avoids
CORS entirely; a separate origin needs both solved.

**Never hardcode a deployment hostname in the repo.** The Hub's preview domain
differs per deployment, and a baked-in guess fails silently on every other one.
Read hosts and origins from environment variables and set those in
`devServer.env`, so the platform names its own domains:

```python
def _env_list(name):
    return [item.strip() for item in os.environ.get(name, "").split(",") if item.strip()]

ALLOWED_HOSTS = [".localhost"] + _env_list("EXTRA_ALLOWED_HOSTS")
CSRF_TRUSTED_ORIGINS = _env_list("EXTRA_CSRF_TRUSTED_ORIGINS")
```

Unset means empty, so local dev behaves exactly as before. Ask the user before
loosening anything to a wildcard, and keep it to dev-only settings files.

## Persist

```bash
curl -s -X POST "$AGENT_HUB_URL/api/projects/$PROJECT_ID/dev-server/setup-apply" \
  -H "X-API-Key: $AGENT_HUB_API_KEY" -H 'Content-Type: application/json' \
  -d '{
    "devServer": {
      "startCommand": "npm run dev",
      "cwd": "apps/web",
      "env": { "API_BASE_URL": "http://localhost:4000" },
      "secretKeys": ["STRIPE_SECRET_KEY"],
      "portMap": [{ "internalPort": 3000, "label": "web", "primary": true }],
      "healthPath": "/"
    },
    "secrets": { "env": "STRIPE_SECRET_KEY=sk_test_...", "defaultKind": "secret" }
  }'
```

- `devServer.env` holds non-secret values; `devServer.secretKeys` lists secret
  NAMES; the plaintext secret values go in `secrets.env` as dotenv `KEY=value`
  lines (stored encrypted, referenced by name — never inlined into the config).
- On HTTP **400** the body is `{ "error": "prEnv.devServer.<path>: <message>" }`
  — fix that field and retry.

## Verify (required)

Saving the config is not the end. The wizard is done only when the preview
boots and the app renders.

1. Boot it: `<agenthub:react>{"actions":[{"tool":"preview","op":"start"}]}</agenthub:react>`
   (naked tag, not in a code fence). First boot can take several minutes.
2. Poll `{"tool":"preview","op":"state"}` and `{"tool":"preview","op":"logs"}`
   until the status is `ready` or `failed`.
3. When `ready`, take `{"tool":"preview","op":"screenshot"}` and check the page
   really rendered: no blank page, error overlay, host-rejection 400/403, or
   API calls that all fail (reachability #2 and #3).
4. If it failed or rendered broken, read the logs, fix the cause, and boot
   again. Config fixes go through `setup-apply`; code fixes (bind address,
   allowed hosts, loopback API URL, missing native deps) are repo edits you
   commit on this branch. `op:"start"` re-boots a failed preview. A `ready`
   preview that needs a restart to pick up a config change needs the human to
   press **Restart**, so ask.
5. Repeat until it is `ready` and renders.

Only hand back without a working preview when the fix needs something you
cannot provide (a secret value, an external service, a host-level change). Say
exactly what is missing and do **not** call `wizard-complete`.

## Finish

1. Mark the wizard complete, passing this session's id:

   ```bash
   curl -s -X POST "$AGENT_HUB_URL/api/projects/$PROJECT_ID/dev-server/wizard-complete" \
     -H "X-API-Key: $AGENT_HUB_API_KEY" -H 'Content-Type: application/json' \
     -d "{\"sessionId\":\"$AGENT_HUB_SESSION_ID\"}"
   ```

   The server answers **409** `{ "error": "preview_not_ready", "previewStatus", "message" }`
   unless this session's preview is `ready`. On 409, go back to Verify.

2. After a 200, end with `<agenthub:close-card>`.

Do **not** create a new branch and do **not** create or move any kanban card.

## Auth failure

A `401`/`403` from a wizard curl means the injected `$AGENT_HUB_API_KEY` was not
accepted. Halt, report the exact status and endpoint, and stop — do not retry in
a loop and never ask the operator to paste a token into chat.

## When unattended

Applies only when the first message of the session says **Unattended run**.
In every other session ignore this section and ask as described above.

Nobody answers. Emit no `agenthub:ask`, no credential card and no question in
prose. Each point where the steps above ask or hand back has this default
instead. Record each one with its evidence.

| Point | Decide like this |
| --- | --- |
| Start command | The one the README or the main compose file documents, else the recommended candidate. Between a dev server and a production start, the dev server. Run it here before you save it. |
| Existing config | Keep every field that works. Change only what the preview shows to be wrong. |
| Monorepo and `cwd` | The package that serves the web pages. Start the API with it when the pages need one and the repository has a script that starts both. |
| Build command | Unset when the start command builds or installs by itself. Otherwise the lockfile install (`npm ci`, ...) plus the build script the app needs to start. |
| Seed command | Only one the repository already has, together with what starts its database. Otherwise leave it out; QA setup adds one. |
| Ports and labels | The ports the app reports when you run it, not the guesses. Primary is the one that serves the pages; label the others by what they are (`api`). |
| Health path | A health route that exists in the code and answers 2xx, else `/`. |
| Env or secret | Non-secret when `.env.example`, a compose file or the code has a development value: put it in `env`. A name the project has stored already goes in `secretKeys`. A secret nobody stored: leave it out if the app starts and renders without it, else stop with `missing_secret`. Send no `secrets`. |
| Loosening hosts or origins | Read them from an environment variable that is empty by default, and set it in `devServer.env`. Wildcards only in settings that apply to development. |
| A ready preview needs a restart | Nobody can press **Restart**. Send `setup-apply` again, with the same config if only code changed: in an unattended run that stops the preview, and `op:"start"` boots it anew. |
| Giving up on a fix | After three different fixes that did not help, stop with `app_does_not_boot` and quote the error. |

Commit repository changes only after the preview is `ready` and the screenshot
shows the app. Skip `wizard-complete` and `close-card`, and leave the preview
running: Agent Hub looks at it when you end with the setup record.

Stop with a reason when:

- the repository has no app yet: `no_code`
- it has nothing to serve in a browser: `not_applicable`
- no command starts it: `no_start_command`
- installing or building fails: `build_failed`
- the preview fails or stays blank: `app_does_not_boot`
- a value is missing that only a person has: `missing_secret`
- a setup call answers 401 or 403, or a fix needs a change to the host:
  `missing_input`, with what it needs
