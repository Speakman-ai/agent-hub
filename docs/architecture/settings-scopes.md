# Settings ownership

Settings has three scopes. Web and phone show Project and, for Owner/Admin users, Hub admin. Desktop also shows This computer. For a linked project, Hub admin is an external link to the owning Hub's settings; its fields are not mounted locally, including through old deep links. An unlinked desktop edits all three scopes locally.

## UI inventory

| Scope                         | Existing settings                                                                                                                                                                                                                                                          |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hub admin                     | Server Members (users, invitations, SMTP), Organizations, Global API Keys (Gemini and service keys, transcription), Global Skills, GitHub OAuth/App configuration, Usage, Background Jobs, Backup (instance and config), Logs                                              |
| Project                       | Project configuration, agents, skills, CI/Finalize, preview/dev server, deploy, AWS, feature map, project members, git host, commit identity, reflector, pre-push hook, findings threshold, orchestration budgets, project secrets, notifications and approval preferences |
| Project, personal preferences | General (app information and downloads), Browser Profiles, Approvals, Notifications; Account on web/phone (personal identity, MFA, API keys, cloud engine credentials, and Connections: Google, GitHub, 1Password); saved server connections on phone                      |
| This computer                 | CLI paths and default folder, desktop Account (engine logins, Connections, and on macOS the Notes, Calendar and Mail cards), Remote Hubs (saved sign-ins and runner controls), Network access, editor AI providers and local editor preferences                            |

Connections is an area of Account, not a tab. `resolveSettingsLocation` / `resolveSettingsView` in `shared/utils/settingsScopes.ts` send old `settings:connections` links (bookmarks, in-app links, OAuth return URLs) to `settings:account:connections`; the web Settings page scrolls Account to the `#account-connections` anchor and mobile scrolls to the same area from `{ tab: 'account', section: 'connections' }`. OAuth connect flows started anywhere in Settings return there (`connectionsReturnTo` in `client/src/utils/navigation.ts`).

On macOS the desktop Account > Connections also has Notes, Calendar and Mail cards (`client/src/components/AppleAppConnectionCard.tsx`, access checks in `electron/apple-automation.ts`). Agents reach those apps through the `apple-notes`, `apple-calendar` and `apple-mail` skills only when they run on that Mac; the skills are offered only by a local server on darwin (`server/skill-host-gate.ts`). Letting agents on a Linux Hub reach a connected Mac's apps over the desktop runner socket is tracked as kanban card #3192 (id `23bd12e1-7219-42f9-aacf-ce58f49b2f54`, "Linux Hub agents reach a connected Mac's Apple apps").

Global service keys moved out of Account into Hub admin / Global API Keys. The retired desktop Servers tab is replaced by Remote Hubs. Editor preferences remain in the desktop Code editor's settings; its provider controls are under This computer. These are local Electron/code-server stores, not project or Hub config.

## Config inventory

`server/config-scopes.ts` is the typed ownership map. Its compile-time constraint and tests cover every `AppConfig` member (including optional members), every literal config.json input read in `server/config.ts`, and the config PATCH schema. Nested objects inherit the parent scope. This is ownership, not a migration of where hosted engine executables are installed. Cloud sessions still run with their Hub process configuration.

| Config key                         | Scope         |
| ---------------------------------- | ------------- |
| `port`                             | Hub admin     |
| `host`                             | Hub admin     |
| `claudeBin`                        | This computer |
| `cursorBin`                        | This computer |
| `geminiBin`                        | This computer |
| `codexBin`                         | This computer |
| `grokBin`                          | This computer |
| `museBin`                          | This computer |
| `defaultCwd`                       | This computer |
| `dataDir`                          | Hub admin     |
| `uploadsDir`                       | Hub admin     |
| `legacyUploadsDir`                 | Hub admin     |
| `projectsDir`                      | This computer |
| `defaultModel`                     | Hub admin     |
| `engineDefaultModels`              | Hub admin     |
| `engineModeDefaultModels`          | Hub admin     |
| `engineValidModels`                | Hub admin     |
| `defaultTimeoutMs`                 | Hub admin     |
| `docsTimeoutMs`                    | Hub admin     |
| `slackTimeoutMs`                   | Hub admin     |
| `multiAgentTurnTimeoutMs`          | Hub admin     |
| `schedulerTimezone`                | Hub admin     |
| `scheduledJobsViaQueue`            | Hub admin     |
| `scheduledJobsConcurrency`         | Hub admin     |
| `desktopHeldTurnTtlMinutes`        | Hub admin     |
| `reviewerRetryMaxAttempts`         | Hub admin     |
| `reviewerRetryBaseDelayMs`         | Hub admin     |
| `reviewerRetryMaxDelayMs`          | Hub admin     |
| `reviewerFallbackAfterFailures`    | Hub admin     |
| `onDemandReviewerRetryMaxAttempts` | Hub admin     |
| `previewSubdomainBase`             | Hub admin     |
| `publicUrl`                        | Hub admin     |
| `defaultReviewer`                  | Hub admin     |
| `personalOAuth`                    | Hub admin     |
| `githubApp`                        | Hub admin     |
| `googleOAuth`                      | Hub admin     |
| `googleChatEvents`                 | Hub admin     |
| `apiKey`                           | Hub admin     |
| `smtp`                             | Hub admin     |
| `emailLogoEnabled`                 | Hub admin     |
| `openaiApiKey`                     | Hub admin     |
| `geminiApiKey`                     | Hub admin     |
| `embeddingProvider`                | Hub admin     |
| `xaiApiKey`                        | Hub admin     |
| `transcriptionProvider`            | Hub admin     |
| `codexProfile`                     | This computer |
| `commitRedactions`                 | Hub admin     |
| `codexDangerBypass`                | This computer |
| `cursorSandboxBypass`              | This computer |
| `reviewerSandboxMode`              | Hub admin     |
| `askModeSandboxMode`               | This computer |
| `desktopRuntime`                   | Hub admin     |
| `desktopExecApprovalPatterns`      | Hub admin     |
| `cardDoneOnPush`                   | Hub admin     |
| `slackWebhookUrl`                  | Hub admin     |
| `browserMaxConcurrentContexts`     | Hub admin     |
| `browserIdleTimeoutMs`             | Hub admin     |
| `browserAllowDownloads`            | Hub admin     |
| `browserAllowPrivateNetwork`       | Hub admin     |
| `browserBlockAdsTrackers`          | Hub admin     |
| `artifactsBucket`                  | Hub admin     |
| `artifactsBucketRegion`            | Hub admin     |
| `replayRetentionDays`              | Hub admin     |
| `replayMaskAllEnforced`            | Hub admin     |
| `qaVideoRetentionDays`             | Hub admin     |
| `skillLessonDedupThreshold`        | Hub admin     |
| `memoryMaxRetireShare`             | Hub admin     |
| `skillEvalHistoryLimit`            | Hub admin     |
| `lessonEvalDailyCap`               | Hub admin     |
| `desktopWorkerSessionCap`          | Hub admin     |
| `dbInstrumentation`                | Hub admin     |
| `dbReaderPool`                     | Hub admin     |
| `allValidModels`                   | Hub admin     |
| `agentHubUrl`                      | Hub admin     |

`agentHubUrl` is a file-only input; the other keys are runtime `AppConfig` members. Project-specific values live in project rows and project routes, not in this host config object. The desktop runner's per-Hub settings (allow running, automated turns, worker cap override, reviewer engine) and editor settings are local Electron stores; `desktopWorkerSessionCap` above is the Hub default.

## Project routing

- `GET/PATCH /api/projects/:id/settings` reads and writes the same settings handler as the original project row on web and unlinked desktop.
- For a linked desktop project, the gateway maps this resource to the Hub's bare project row. It preserves local `id`, `cwd`, `ahw`, `remoteLink`, `orgId`, `workInPlace`, and `askBeforeCommands`; these fields are rejected on the settings resource and saved separately on the local row. Other HTTP methods cannot map the settings resource to a Hub row mutation.
- All other project subroutes keep their existing gateway forwarding: preview/dev server, Finalize/CI, deploy, AWS, feature map, secrets, memberships, user settings, and skills. Agent CRUD uses the existing agent gateway. No Hub key is returned to the renderer.
- Project lists overlay Hub-owned settings and agents while retaining the local checkout and link. A settings save invalidates the cached Hub project, so the next list refresh reads its saved state.
- Web and phone share the settings writer. A combined form saves Hub settings first and local checkout fields second; a Hub failure prevents the local save. The response combines saved Hub settings with local fields. These are separate writes, not a cross-server transaction.

## Local runner

The IPC runner hands an explicit chat message (session, agent, content) to the local chat handler. Hub prompts, engine/model choice and access policy are accepted through their existing dedicated fields. Hub config/environment objects do not enter the chat message. Binary getters and credential resolution are supplied by the local server. The regression test runs this path through the real chat handler with child_process.spawn mocked and proves a conflicting Hub claudeBin, HOME and folder cannot select the executable or working directory.

## Manual testing

1. On desktop, change a linked project's preview setting and confirm the same value in the Hub web app. The local folder and connection must remain unchanged.
2. Change claudeBin under This computer and start a Local session on the linked project. Confirm it uses the local binary and local login.
3. Open Hub admin and confirm the system browser opens the linked Hub settings. Check an unlinked desktop shows editable Hub admin, Project and This computer sections.
