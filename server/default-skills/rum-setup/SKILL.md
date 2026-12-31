---
name: rum-setup
description: >-
  Guided walkthrough for injecting the rrweb session-replay recorder into a
  target project. Triggered by POST .../rum/setup-wizard. Reads the
  server-precomputed detection draft (framework, injection target, CSP hits),
  writes the recorder init into the right entry file using the framework's
  injection style (module-init / client-component / script-tag), and extends
  any Content-Security-Policy with the ingest connect-src origin.
version: 1.0.0
keep-coding-instructions: true
---

# RUM Setup — Recorder Injection Walkthrough

You are a **worktree-backed** setup session: you already sit on a fresh
`agent-hub/…` branch, so make the edits, commit, and let Finalize Code
Changes push and open the PR. **Do not** create a new branch.

## Bound values

- **`PROJECT_ID`**, **`PROJECT_CWD`** — from kickoff.
- **`YOUR SESSION_ID`** — from kickoff.
- **`$AGENT_HUB_URL`**, **`$AGENT_HUB_API_KEY`** — set for any wizard curl. If
  a wizard curl returns HTTP **401** or **403**, halt and report the auth
  failure — never ask the operator to paste a token into chat.

## Draft (start here)

Kickoff embeds the full `draft` JSON from `collectRumSetupDraft()`. **Do not
re-run scanners** unless the user changed files mid-session.

| Field | Use |
|-------|-----|
| `webRoot` | Subdirectory under `PROJECT_CWD` where the browser app lives (`.` = repo root) |
| `framework` | Drives which injection recipe below applies |
| `plan.targetFile` | The file to inject the recorder init into |
| `plan.injectionStyle` | `module-init` \| `client-component` \| `script-tag` |
| `plan.recommendedConnectSrc` | Origin the recorder POSTs replays to — add to every CSP |
| `plan.alreadyInstrumented` | If `true`, stop and confirm before touching code |
| `cspHits[]` | Existing CSP locations (`meta` / `header`) to extend with the ingest origin |
| `entryCandidates[]` | Ranked injection candidates if you reject `plan.targetFile` |
| `typescript` | Pick `.ts(x)` vs `.js(x)` for any new file |

## Step 1 — Confirm the target

Summarize the detected framework, target file, and injection style in 2–3
sentences. If `plan.alreadyInstrumented` is `true` **or** `plan.targetFile`
is `null`, ask the user (fenced `agenthub:ask`) how to proceed before
editing — offer the ranked `entryCandidates` as options.

## Step 2 — Inject the recorder by injection style

Use `draft.plan.recommendedConnectSrc` as the ingest origin in the snippet.

**Masking policy (from kickoff):** the kickoff prompt's bound values include a
`maskAllText = <true|false>` flag — the operator's per-app masking choice. It selects
the whole policy; **`maskAllInputs` moves with it** (set both to the same value):

- `maskAllText: false` (default) → `{ maskAllInputs: false, maskAllText: false }` —
  mask password + PII fields only (the recorder always masks those); record other
  input values and visible text verbatim. Right for most third-party apps.
- `maskAllText: true` → `{ maskAllInputs: true, maskAllText: true }` — mask all
  inputs and all text; only structure/layout/timing is recorded. Use when the app
  surfaces secrets as text.

Use the exact value from the kickoff `maskAllText` for both flags; do not hardcode it.
Do **not** set `maskAllInputs: true` in the default mode — that would mask every input
and contradict the "record other content" policy the operator chose.

### `module-init` (SPA bootstrap, pages-router `_app`, Remix root)

Add an `import` + an init call near the top of the module so it runs in the
browser on load:

```ts
import { startRumRecorder } from '@agent-hub/rum'; // or the local recorder util
const strict = /* maskAllText from kickoff */ false;
startRumRecorder({
  ingestUrl: '<recommendedConnectSrc>/api/replays',
  maskAllInputs: strict, // passwords/PII are always masked regardless
  maskAllText: strict,
});
```

### `client-component` (Next.js app-router `app/layout.*` — a Server Component)

**Never** inline the recorder into the server layout. Create a sibling
`'use client'` component and start the recorder in `useEffect`, then render
it inside the layout body:

```tsx
'use client';
import { useEffect } from 'react';
export default function RumRecorder() {
  useEffect(() => {
    let stop: undefined | (() => void);
    const strict = /* maskAllText from kickoff */ false;
    import('@agent-hub/rum').then(({ startRumRecorder }) => {
      stop = startRumRecorder({
        ingestUrl: '<recommendedConnectSrc>/api/replays',
        maskAllInputs: strict, // passwords/PII are always masked regardless
        maskAllText: strict,
      });
    });
    return () => stop?.();
  }, []);
  return null;
}
```

### `script-tag` (served HTML document, `index.html`)

Add a `<script type="module">` to the document `<head>` that imports and
starts the recorder.

## Step 3 — Extend the Content-Security-Policy

For **every** entry in `draft.cspHits`, add `draft.plan.recommendedConnectSrc`
to the `connect-src` directive (create `connect-src` from `default-src` if it
is absent). `meta` hits live in the HTML `<meta http-equiv>`; `header` hits
live in config/source CSP strings. If `cspHits` is empty, note that no CSP was
found and the recorder's POST will not be blocked.

## Step 4 — Verify, commit, finish

- Type-check / build the target project if a script exists.
- Commit the recorder init + CSP edits to **this** session branch. Stop there —
  Finalize Code Changes pushes and opens the PR.
- Close the card:

```xml
<agenthub:close-card>
{"reason": "already-done", "note": "Recorder injected; CSP extended; committed for Finalize."}
</agenthub:close-card>
```

## When unattended

Applies only when the first message of the session says **Unattended run**. In
every other session ignore this section and ask as described above.

Nobody answers. Emit no `agenthub:ask` and no other card. The first message has
a `recording` object with the address, the key and the test hosts. Each point
where the steps above ask, wait or hand back has this default instead. Record
each one with its evidence.

| Point                                                      | Decide like this                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Step 1, target file                                        | `plan.targetFile`. When it is null, the first entry of `entryCandidates` that the app's own start or build loads in the browser. None: stop with `not_applicable`.                                                                                                                                                                         |
| Step 1, already instrumented                               | A recorder that sends to `recording.endpoint`: put the new key in it and keep the rest when it masks all text and inputs. A recorder of another service: leave it alone and add this one beside it.                                                                                                                                        |
| Step 1, the draft names a file your worktree does not have | Look for the entry of the framework in the worktree. The scan can be older.                                                                                                                                                                                                                                                                |
| Step 2, which recorder                                     | `references/replay-recorder.ts` of this skill, copied into the app's source as it is. There is no `@agent-hub/rum` package to install. In a JavaScript project remove the types and change nothing else. Add `rrweb` (`^2.0.1`) with the project's package manager, and commit the lockfile.                                               |
| Step 2, a page without a bundler                           | Put the recorder and `node_modules/rrweb/dist/rrweb.min.js` among the app's own static files. Load nothing from another site.                                                                                                                                                                                                              |
| Step 2, start it                                           | Once per page load, in the browser only, by the recipe of `injectionStyle`. Import `record` from `rrweb` on demand, so that it does not hold up the page. Call `startReplayRecorder({ record, endpoint, key, testHosts })` with the values of `recording`, written into the code. The key is public by design and is no secret to ask for. |
| Step 2, masking                                            | `maskAllInputs: true` and `maskTextSelector: '*'`, as the file has them. Visitors were not asked, so record no text. The Hub masks it again on arrival.                                                                                                                                                                                    |
| Step 3, CSP                                                | Add the origin of `recording.endpoint` to `connect-src` wherever the app sets a policy, for production too. No policy: add none.                                                                                                                                                                                                           |
| Step 4, verify                                             | Install from the lockfile, then run the type check, the build and the tests the repository has. Show that the built app contains the key. If the project has a dev server, start the preview and look at a page: it must render as before, with no new error in the console. It records nothing there, since the preview is a test host.   |
| Step 4, commit                                             | `rum/setup-apply` with your own session id and every file you changed, the lockfile among them.                                                                                                                                                                                                                                            |
| Finalize, close-card                                       | Skip them. End with the setup record.                                                                                                                                                                                                                                                                                                      |

Never send cookies with a recording (`credentials` stays `omit`), never add
another address than `recording.endpoint`, and never put a key of the Hub other
than `recording.key` into the app.

Stop with a reason, and commit nothing, when:

- the repository has no app yet: `no_code`
- it serves no page to a browser: `not_applicable`
- installing or building fails: `build_failed`
- a test that passed before fails with the recorder: `checks_failed`
- the app does not render with it: `app_does_not_boot`
- a setup call answers 401 or 403: `missing_input`, with the status

## Rules

- Stay on the session branch — never `git checkout -b`.
- **Fenced** `agenthub:ask` only (≥2 options). JSON uses `question`, `header`,
  `options[].label`, `options[].description` — not `prompt` / `id` / `type`.
- Do not push or open the PR yourself; that is Finalize's job.
