# amp-mcp Phase 0 spikes: results

Each spike answers one yes-or-no question from the Phase 0 list in the plan. Evidence cites files under `spikes/<spike>/captures/`. Captures are redacted: they hold no PAT, wsToken, JWT, or Rivet publishable token (`grep -c 'sgamp_\|eyJ\|pk_' captures/*` returns 0 for every file).

## W8b: an M2M client-credentials token calls v2; repository reads need an Amp-hosted project (2026-12-01, VERIFIED)

Script: `spikes/w8-v2-repository/w8b-m2m.sh` (read-only). Output: `w8-v2-repository/w8b-m2m.txt` (status codes, scopes, and claims only; no token). Credential: the workspace's existing M2M application "Grok Bot" (`client_01M8QFNKW83BX2YZRRQJWZ77VY`). Its secret is the project secret `AMP_M2M_CLIENT_SECRET`, entered by Ben through a masked prompt.

**How to get a token.** `POST https://auth.ampcode.com/oauth2/token` with `grant_type=client_credentials`, HTTP Basic `client_id:client_secret`, and `resource=https://ampcode.com/api/v2`. The response is `{token_type:"bearer", expires_in:3600, scope}`. Scope is optional; without it the token carries every scope the app was granted. The JWT has `iss:"https://auth.ampcode.com"`, `sub` set to the client ID, and the workspace's `org_id`. A Worker can mint and cache this hourly with no user present.

Auth-server discovery (`/.well-known/openid-configuration`) also lists `authorization_code` with PKCE, `device_code`, `token-exchange`, and CIMD. Each needs a registered client: a CIMD URL client id is refused with `invalid_client`, token exchange with the CLI key is refused with "Missing authorization header", and the device flow is refused for an M2M client ("Missing client_secret").

| Call with the M2M token | Result |
|---|---|
| `GET /api/v2/actor` | 200, `{actor{type:"m2m", id, scopes[9]}}` |
| `GET /api/v2/workspace/projects` | 200, 11 projects. Every one has `repository.mode:"github"`. |
| `GET /api/v2/workspace/threads`, `/threads/{id}/metadata`, `/threads/{id}/messages`, `/workspace/members` | 200 each |
| `…/repository/contents`, `contents/README.md`, `paths/search`, `content/search`, `commits/search`, `diff`, with `ref=HEAD` or `ref=main` (`amp-mcp` and `fleet`) | 404 `{"error":"Repository not found"}` |
| The same routes without `ref` | 400 (`ref` is required; `q` too for the searches) |

**Why the repository routes 404.** The spec says the repository routes need "current repository access for delegated users, or a workspace-owned repository for M2M clients". `WorkspaceProjectRepository.mode` is `amp-hosted`, `github`, or `mapped`. All 11 of Ben's projects are `github`, so the routes have no Amp-hosted repository to read. This is consistent with the error but not proven against an `amp-hosted` project, because none exists.

**What this settles for the plan.**

- v2 is callable: the Worker gets an M2M token with client credentials. It is a second upstream credential next to `AMP_PAT` (the CLI key), stored as Worker secrets `AMP_M2M_CLIENT_ID` and `AMP_M2M_CLIENT_SECRET`.
- What it adds over internal RPC is small: workspace-wide thread listing, transcript and metadata reads, members, and analytics. It acts for the whole workspace, not as Ben, and cannot create threads or send messages.
- Repository reads stay on the executor path (`client_filesystem_*`, `client_git_command`) for GitHub-mode projects, or on the GitHub API directly. The v2 repository tools become useful only for Amp-hosted projects.
- Grok Bot carries write scopes (`threads:delete`, `model-provider-keys:write`). Before production, use a dedicated `amp-mcp` M2M app with only `amp.api:projects:read`, `amp.git:read`, and the two thread read scopes.

**Decision (Ben, 2026-12-01): read GitHub directly.** No Amp-hosted test project. `amp_repo` maps a project to its `repositoryURL` with `getProject` and reads through the GitHub REST API with a read-only `GITHUB_TOKEN`. Checked from the orb with Ben's GitHub login: on private `benkraus/fleet`, `contents/` listed 6 entries, `search/code` found 5 matches, and `commits` returned the head commit. `agentifiers/amp-mcp` is still empty (no commits), so GitHub answered 404/409 there as expected.

## W8: the stored `AMP_PAT` is a CLI access token, and it reaches no v2 route and no repository contents (2026-12-01, VERIFIED negative)

Script: `spikes/w8-v2-repository/w8-probe.sh` (read-only, prints only status codes). Output: `w8-v2-repository/w8-probe.txt`. Spec: `/api/v2/openapi.json` fetched 2026-12-01.

**Two token types exist.** Amp's secret scanner (web chunk `1e3ffa099f403c96.js`) knows an "Amp Access Token" `sgamp_user_<26>_<64 hex>`, the key from Settings → Security that the CLI uses as `AMP_API_KEY`, and a separate "Amp Personal Access Token" `amp_pat_<64 hex>_<8 hex>` from Settings → Access Tokens, created with scopes. The secret stored as `AMP_PAT` matches the first shape. Everything in W1 to W7 used it, and it works for internal RPC, both actors, and attachments.

**What the spec says.** Only six operations list `v2.PersonalAccessToken`: `GET /actor`, `POST /threads`, `GET /user/threads`, `GET /threads/{id}/metadata`, `GET` and `POST /threads/{id}/messages`. Every `/workspace/projects*` route, including all repository reads (`contents`, `contents/{path}`, `paths/search`, `content/search`, `commits/search`, `diff`), lists only the OAuth schemes (`OAuth2AppAuth` M2M and `SignInWithAmpOAuth`) with `amp.api:projects:read` plus `amp.git:read`. The spec states "Only operations listing this scheme accept PATs." A PAT with `amp.git:read` can clone over Git HTTPS instead.

| Probe with the CLI access token | Result |
|---|---|
| `GET /api/v2/actor`, `/user/threads` (PAT-listed routes) | 401 |
| `GET /api/v2/workspace/projects`, `…/repository/contents`, `…/repository/paths/search` | 401 |
| Internal `readRepository{thread, project, operation:"resolve"}` (and with a GitHub `repository`) | `permission-denied`: "Repository reads require the authenticated calling thread." It accepts only a thread executor's own credential. |
| Internal `listRepositoryProjects{thread, …}` | `permission-denied`: "Repository discovery requires the authenticated calling thread." |
| Internal `getProject{projectID}`, `listAccessibleProjects{}` | ok. Metadata only: name, `repositoryURL`, `remoteURLs`, `baseBranch`, scripts, orb settings. |

Not tested: a real `amp_pat_` token. By the spec it would reach the six thread routes and Git clone/fetch, but still not the v2 repository read routes.

**What this settles for the plan.** `amp_project` keeps `get` and `update` over internal RPC. Reading files, searching, and diffs of a project repository go through a thread's executor (`client_filesystem_*`, `client_git_command`, `client_git_diff_snapshot`, verified in amp-android S7, S19, S20b), which needs a runner or an orb thread on that project. The v2 repository routes need a Sign in with Amp or M2M OAuth app, which this single-user server does not have; that is optional later work. The `AMP_PAT` name is kept, but the plan says it holds the CLI access token.

## W7: `ask_user_choice` is the same plugin UI request as an approval, answered the same way (2026-12-01, VERIFIED)

Script: `spikes/w7-user-input/w7-ask-user-choice.ts` (reuses `w5-approvals/lib.ts`). Capture: `w7-user-input/captures/w7-ask-user-choice.jsonl`. Thread `T-01a2322a-8824-74a0-b800-31b690f129f7` on runner `amp-mcp-w7`, labelled `amp-mcp-spike` and archived. One low-mode turn told to call `ask_user_choice` with question "W7 spike: pick a fruit" and options Apple, Banana, Cherry.

CLI source first: `ask_user_choice` is a server tool whose status is `blocked-on-user` until a `userInputAnswer{answeredBy, answeredAt}` arrives. Internal `getThreadUserInputRequests` returns `{requests:[{requestID, method:"ui.select"|"ui.confirm"|"ui.input", options, toolUseID?, toolName?, secret, requiresHuman, createdAt}]}`, and `answerThreadUserInputRequest{threadID, requestID, result?, error?}` returns `{status:"accepted"|"not_pending"|"already_settled"}`.

| Check | Verdict | Evidence |
|---|---|---|
| How the question reaches the thread socket | VERIFIED: a plugin UI request | `:76` `plugin_message{event:"plugin.ui.request_added", request{requestId:"server-tool-ui-TU-<toolUseID>-<hex>", method:"ui.select", params{options{title:"W7 spike: pick a fruit", options:["Apple","Banana","Cherry"], allowOther:false}}, invocation{kind:"tool", id:"TU-…"}, target{kind:"interactive"}, requester:"server-tool", status:"pending"}}`. The only difference from a W5 approval is `requester:"server-tool"` instead of `"executor-plugin"` and the `server-tool-ui-` id prefix. |
| `tool_approval_queue` | Stays empty | `:22`, `:104` `{approvals:[]}`. |
| User actor status | VERIFIED | `:75` `threadStatusUpdated{state:"tool_use", indicator{kind:"action-required", description:"W7 spike: pick a fruit"}}`. The description is the question itself; for approvals it was "Approval Required". |
| Still pending after the observer disconnects, replayed on reconnect | VERIFIED | Socket A closed; socket B's connect burst `:108` carried `plugin.ui.snapshot` with the request `status:"pending"`. |
| Internal `getThreadUserInputRequests` and `answerThreadUserInputRequest` with the PAT | Refused | `:78` and `:117` both `{ok:false, error{code:"permission-denied"}}`. These are for server-side callers (Puck, Slack). |
| Answer over the socket | VERIFIED | `executor_plugin_message{message{type:"request", id:"plugin-ui-respond-<requestId>-1", method:"plugin.ui.respond", params{requestId, result:"Banana"}}}` sent on socket B. `:121` `request_settled` with `status:"responded", response:"Banana"`. The tool result `:126` is `"User selected option 2: Banana"` with `progress.userInputAnswer.answeredBy` set to Ben's user id. The agent replied "Banana" (`:134`), then idle. |

**What this settles for the plan.** Every human gate observed so far, including tool approvals (W5), `ask_user_choice` (W7), and plugin dialogs (amp-android S15b), is one wire shape: `plugin.ui.request_added` / `plugin.ui.snapshot`, answered by `plugin.ui.respond` on the thread socket. `amp_list_gates` reads the snapshot; `requester` and `invocation` tell an approval from a question. Answering needs a thread socket opened for that one call and closed right after, which keeps the no-open-socket-at-turn-end rule. The user actor indicator says which threads need attention without opening any thread socket.

Spend: one turn, $0.102, subscription-covered. Runner stopped, `listRunners` returns `[]`.

## W3b: Amp no longer delivers Web Push to any third-party endpoint we can register (2026-12-01, VERIFIED negative)

Follow-up to W3, looking for why no push arrived. Sources: the CLI binary (`~/.amp/bin/amp`, UTF-16LE text), the ampcode.com web bundle crawled 2026-12-01 (`service-worker.js`, chunk `61cb4bd51bce73c9.js` for the subscribe flow, `396c0fa4651114b8.js` for live notifications), and Amp's settings tool. Script: `spikes/w1-socket/scripts/w3b-push.ts`. Capture: `captures/w3b-skipoff.json`.

**How the web subscribes today** (`61cb4bd51bce73c9.js`, function `El`): register `/service-worker.js`, `pushManager.subscribe({userVisibleOnly:true, applicationServerKey:PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY})`, then `connection.upsertNotificationSubscription(sub, threadURL)` on the thread socket. The VAPID key is unchanged from amp-android S11b-4 (`BA0Biel…z9tBM`). The service worker shows only payloads with `kind` `approval_required` or `thread_idle`. Nothing about the wire format changed.

**Server-side senders.** Internal `dispatchUserNotification{threadID, kind, title, body, url, activeNativePlatform?, preferPhone?, interruptionLevel?, …}` returns `{destinations:"eligible"|"none-registered"|"all-disabled", attempted, accepted, unregistered, permanent, transient, notConfigured, pruned, suppressed?:"child-thread-unengaged"|"space-presents-result", live?:"delivered"|"rejected"|"no-ack"|"no-connection"|"failed", phonesOnly?, emailQueued?}`. With the PAT it answers `auth-required`, so a client cannot read those counts. The `notify_user` agent tool calls it server-side and returns only "Push notification sent".

| Probe | Subscription(s) on the thread | Trigger | Arrived |
|---|---|---|---|
| 1 | ntfy `up…` on this planning thread | `notify_user` | 0 |
| 2 | same, plus a user actor socket reporting `liveNotifications:true` | `notify_user` | 0 pushes, 0 `liveNotification` events |
| 3 | real Firefox autopush channel registered with Amp's VAPID key (`updates.push.services.mozilla.com`), the exact thing a browser would send | `notify_user` | 0 |
| 4 | same, with `skip_push_while_active` set to false | `notify_user` | 0 |
| 5 | fresh thread `T-01a23038-…`, runner attached, Firefox + ntfy, 45 s with no observer, then a `/request/rpc` turn (`end_turn` in 3.1 s), `skip_push_while_active` false | turn end (`thread_idle`) | 0 in 60 s (`w3b-skipoff.json`) |
| 6, 7 | user actor socket with `reportVisibility{visible:false, present:true, platform:"app", nativePlatform:"linux", liveNotifications:true, window{…}}`, `read` then `write` capability | `notify_user` | 0 `liveNotification` events |

Every upsert answered `{ok:true}`; none produced a delivery. Probe 3 rules out an endpoint-host allowlist that would admit only real browser push services, and probe 5 repeats amp-android S23b's no-observer recipe exactly. The most likely explanation is server-side and invisible to us: the subscriptions are stored but Amp's dispatcher no longer targets Web Push for this account, and/or routes to the native apps first (`activeNativePlatform`, `preferPhone`, `phonesOnly`). The live-notification channel is opt-in by the native shells (`ampNativeLocalNotification` on the Mac app, `postNotification` on the desktop shell) and did not fire for a socket that only claims the capability.

**Where the pushes went.** Ben's phone (the Amp mobile app) showed turn-end notifications titled "Exact response", "shell command", and "done". These are the auto-generated titles of the probe 5 thread, a W5 thread, and a W3 thread. So Amp still sends turn-end alerts for threads with no socket open, but delivers them to the native app, not to our Web Push endpoints. The six `notify_user` probes from this planning thread did not reach the phone.

**What this settles for the plan.** Push is not an event source for amp-mcp. The `Account` DO keeps a user actor socket open and derives "turn ended" and "needs approval" from `threadStatusUpdated` (`state`, `indicator.kind:"action-required"`, verified in W5) and `feedItemUpdated`. The Web Push receiver and `webpush.ts` move out of Phase 3 into "optional, not wired". If Ben wants phone alerts from the MCP server, they come from the DO calling an external notifier (ntfy, Pushover) on those socket events, not from Amp.

Spend: one turn, $0.093, subscription-covered. `skip_push_while_active` was restored to true. The runner is stopped (`listRunners` returns `[]`), and the thread is labelled `amp-mcp-spike` and archived.

## W5: tool approvals arrive as plugin UI dialogs, not `tool_approval_queue` (2026-12-01, VERIFIED with a changed premise)

Code: `spikes/w5-approvals/w5-approvals.ts` and `lib.ts` (Bun). Captures: `captures/w5-run1-timeout.jsonl` (first attempt, which waited for `tool_approval_queue`) and `captures/w5-approvals.jsonl` (the run cited below). Runner: `amp --settings-file /tmp/w5-settings.json --no-tui --runner-id amp-mcp-w5` in `/tmp/w5-scratch`, started as an orb service. The settings were written with `amp permissions add ask` for `shell_command`, `Bash`, and `async_shell_command`. `amp permissions test shell_command --command 'echo w5-1 > w5-1.txt'` answered `action: ask, matched-rule: 2, source: user`. CLI `0.0.1796097671-gc976f7`. Threads `T-01a23026-…` (run 1) and `T-01a2302b-7a37-7235-bd4d-51fd9e211884` (run 2), both labelled `amp-mcp-spike` and archived.

**The premise changed.** The task expected a `tool_approval_queue` item and `agent_state:"awaiting_approval"`. Neither appears for a runner thread on this CLI. The CLI's built-in `permissions` plugin handles an `ask` rule by calling `ctx.ui.select` (the CLI source has `BF$`: options `Allow Once`, `Reject with feedback`, `Allow All for This Session`, `Allow All for Every Session`, and `requireHuman:true`). That dialog reaches observers as the plugin UI wire that amp-android S15b verified. In every observed frame, `tool_approval_queue` stayed `{approvals:[]}`. The CLI still contains `sendExecutorToolApprovalRequest`, but this path never calls it. The runner also logs a warning that `amp.permissions` rules "are deprecated and will be removed on December 4, 2026. Use a plugin to control tool use instead".

| Check | Verdict | Evidence |
|---|---|---|
| A shell `ask` rule puts the turn on hold for approval | VERIFIED | `w5-approvals.jsonl:73` `plugin_message{message{type:"event", event:"plugin.ui.request_added", data{request{requestId:"p-<uuid>-6", method:"ui.select", params{options{title:"Approval Required", options:["Allow Once","Reject with feedback","Allow All for This Session","Allow All for Every Session"], message:"Bash:\n  echo w5-1 > w5-1.txt\n  Working directory: /tmp/w5-scratch\n\nMatches user permissions rule 2: ask shell_command", requireHuman:true}}, invocation{kind:"tool", id:"TU-…"}, target{kind:"interactive"}, requester:"executor-plugin", status:"pending", createdAt, updatedAt}}}}`. `invocation.id` is the `tool_use` block id. |
| `tool_approval_queue` carries the approval | NOT OBSERVED | Only `{approvals:[]}`, in the connect burst of every socket (`:22`, `:162`, run 1 `:22`). No non-empty queue came in either run. |
| `agent_state` is `awaiting_approval` while pending | NOT OBSERVED | The sequence was `working → streaming → tool_use → running_tools → tool_use` (`:48-75`). The state stays `tool_use` until the dialog is answered, then goes `streaming → idle` (`:95`, `:102`). |
| The user actor reports the pending approval | VERIFIED | `:76` `threadStatusUpdated{state:"tool_use", indicator{kind:"action-required", description:"Approval Required", observedAt}}`, the same indicator kind as S15b. `:104` the indicator returns to `null` once the thread is idle. Round 2: `:131`, and the indicator stayed set after the observer closed (`:134`). |
| Accept over the socket, and the command runs | VERIFIED | `:86` the JSON-RPC notification `executor_plugin_message{message{type:"request", id:"plugin-ui-respond-<requestId>-1", method:"plugin.ui.respond", params{requestId, result:"Allow Once"}}}`. `:87` `plugin.ui.request_settled{request{…, status:"responded", response:"Allow Once", answeredBy:"user_…"}}`. `:91` `tool_result{run{status:"done", result{output:"", exitCode:0}}}`. `:100` reply "done". `/tmp/w5-scratch/w5-1.txt` held `w5-1`. |
| The source-read answer `client_tool_approval_response` | Accepted, no effect | `:83-85` the socket request `{toolCallId:"TU-…", accepted:true}` answered `{ok:true}`, but the dialog stayed pending for 5 s and the agent stayed in `tool_use`. The actor acknowledges it and nothing consumes it for plugin dialogs. |
| Deny with feedback, and the agent sees the feedback | VERIFIED | `:174` `result:"Reject with feedback"`. `:176` settled. `:178` the plugin opens a second dialog, `ui.input{options{title:"Tell Amp what to do differently", requireHuman:true}}`, with the same `invocation.id`. `:184` answered with the feedback string. `:189` `tool_result{run{status:"done", result:"Tool rejected by plugin: w5 spike: denied on purpose. Do not retry. Reply with the single word PINEAPPLE."}}`. `:198` the agent replied "PINEAPPLE". `w5-2.txt` was not created. |
| The approval stays answerable after the observer disconnects and a new socket connects | VERIFIED | Socket A closed with the dialog pending. 10 s later socket B connected (`client_resume{version:0}`, `:172`). Its connect burst held `tool_approval_queue{approvals:[]}` (`:162`) and `plugin.ui.snapshot` (`:166`). The snapshot listed request `-7` as `status:"pending"` and the earlier `-6` as `responded`. Answering from socket B settled it (`:176`). |
| `getThreadUserInputRequests` (W7) | NOT OBSERVED | It answered HTTP 200 `{ok:false, error{code:"permission-denied"}}` with the PAT while the select and input dialogs were pending (`:81`, `:136`, `:182`). `answerThreadUserInputRequest` was not tried. `ask_user_choice` was not tried. Both are left to W7. |
| Liveness | Found in passing | Run 1's socket was closed by the actor with `4000 "Client liveness timeout"` after about 150 s of client silence (`w5-run1-timeout.jsonl:105`). The CLI sends the text frame `ping` on an interval, and the actor answers `pong`. `lib.ts` now sends `ping` every 10 s. A Durable Object holding a socket must do the same. |

**What this means for amp-mcp.**

- "List approvals" for a thread means the `ui.select` requests titled `Approval Required` with `invocation.kind:"tool"` and `status:"pending"`, rebuilt from `plugin.ui.snapshot` on every connect and updated by `request_added` and `request_settled`. Keep watching `tool_approval_queue` as well, in case Amp moves approvals back to it, but do not rely on it.
- Answer approve with `plugin.ui.respond{result:"Allow Once"}`. Answer deny with `result:"Reject with feedback"`, then answer the `ui.input` that follows with the feedback text. The option strings are the API. Never send the two `Allow All …` options from a tool: one turns permissions off for the session and the other writes `dangerouslyAllowAll:true` to the runner's global settings.
- `threadStatusUpdated.indicator.kind:"action-required"` on the user actor is the account-wide "needs approval" signal, and it holds while no observer is connected.
- The permissions plugin and `amp.permissions` rules are deprecated as of 2026-12-04. After that date, approvals will come only from plugins that call `ctx.ui.*`. The plugin dialog wire is the stable target. The deprecated rule is just today's way to trigger it.

Spend (`threadDisplayCostInfo`): run 1 $0.094 (one turn, then the observer timed out and the thread was archived with the dialog still pending), run 2 $0.121 (two turns). Total $0.215, all `coverage:"subscription"`. The runner service `amp-mcp-w5` is stopped and `listRunners` returns `runners:[]`. `grep -c 'sgamp_\|eyJ\|pk_' spikes/w5-approvals/captures/*` returns 0 for both files, and `lib.ts` refuses to write a capture line that matches.

Rerun:

```sh
mkdir -p /tmp/w5-scratch && echo '{}' > /tmp/w5-settings.json
for t in shell_command Bash async_shell_command; do amp --settings-file /tmp/w5-settings.json permissions add ask $t; done
amp orb service start amp-mcp-w5 --command 'bash -c "cd /tmp/w5-scratch && AMP_API_KEY=$AMP_PAT exec amp --settings-file /tmp/w5-settings.json --no-tui --runner-id amp-mcp-w5"'
cd spikes/w5-approvals && bun w5-approvals.ts
amp orb service stop amp-mcp-w5   # from /tmp, or wherever the service was started
```

## W3: Web Push decryption works in the Worker; Amp sent no push to decrypt (2026-12-01, PARTIAL)

Code: `spikes/w1-socket/src/webpush.ts` (RFC 8291 with RFC 8188 `aes128gcm`, WebCrypto only), the `/push/<capability>` route and VAPID check in `src/index.ts`, and the live trigger `scripts/w3-trigger.ts`.

| Check | Verdict | Evidence |
|---|---|---|
| Decrypt the RFC 8291 Appendix A message | VERIFIED in Bun, local workerd, and on the deployed edge | `GET /w3/vector` on `amp-mcp-w1-socket.cinematic-software.workers.dev` answered `{vector:true, tamperedRejected:true, wrongAuthRejected:true}`. The plaintext is "When I grow up, I want to be a watermelon", record size 4096. The same vector also decrypted with `node:crypto`, the method amp-android S11 used. |
| Reject a tampered body and a wrong auth secret | VERIFIED | Same call. AES-GCM throws `OperationError` for both. |
| Key generation and storage in a DO | VERIFIED | `/w3/subscription` generated a P-256 pair and 16-byte auth secret in WebCrypto, kept the private key in DO storage, and returned only the 65-byte `p256dh` and the auth secret. |
| Push route guards | VERIFIED | An unknown capability answers 410. `/w3/results` without the spike token answers 401. |
| Amp accepts a `workers.dev` endpoint | VERIFIED | `client_upsert_notification_subscription` answered `{ok:true}` in every run (summarized below). |
| Amp delivers a real push to the Worker and it decrypts | NOT OBSERVED | No request reached `/push/*` in any run. See below. |
| VAPID check against Amp's real signature | NOT OBSERVED | Implemented as in amp-android `relay/src/vapid.ts`, with Amp's key from S11b-4 pinned, but never exercised without a real push. |

### Why no push arrived

Four runs, each a fresh labelled thread (`amp-mcp-spike`), archived afterwards:

| Run | Thread | Setup | Turn | Requests at `/push/*` |
|---|---|---|---|---|
| 1 | `T-01a23012-…` | No executor attached | Never ran: the message sat with no executor for 2 min. $0.001. | 0 |
| 2 | `T-01a23017-…` | Runner `amp-mcp-w3` attached, upsert, socket closed, send 3 s later | `end_turn`, reply "done", 4.2 s. $0.093. | 0 in 90 s |
| 3 | `T-01a23019-…` | Same, 45 s with no observer before the send, as amp-android S23b | `end_turn`, 4.1 s. $0.093. | 0 in 90 s |
| 4 | `T-01a2301c-…` | Same as 3, plus a second subscription on an ntfy `up…` topic as a control | `end_turn`, 4.1 s. $0.093. | 0, and 0 ntfy messages (`captures/w3-push.json`) |

Run 4 is the deciding one. ntfy is the endpoint type that received Amp's push in amp-android S11, and it got nothing either. So the gap is on Amp's side of the send, not in the Worker: for these threads Amp did not send Web Push at all. The Worker's invocation log for the window (Cloudflare GraphQL `workersInvocationsAdaptive`) shows only the probe's own requests.

Possible causes, none confirmed:

- The account's `thread.idle.push` preference is on, so it is not a muted setting.
- These threads were created through the API and driven only by the stateless `/request/rpc`. In amp-android S11 and S23b the turn ran the same way and pushes arrived, so this alone does not explain it. Amp's rules for when a turn end produces a push may have changed since 2026-10-27 (the last amp-android push run).
- The CLI's own threads, like this planning thread, may push only to subscriptions the web or app registered. Untested.

### What this means for the plan

The `Account` DO can decrypt Web Push, but Web Push cannot be the source of "turn ended" events until a run shows Amp sending one. The user actor's `threadStatusUpdated` and `feedItemUpdated` events (verified in W1 and amp-android S14) carry the same information whenever a socket is open. Phase 3 should use the user actor socket as the primary event source and treat Web Push as an optional wake-up.

Spend: 3 turns at $0.093 and one at $0.001, $0.28 in total, all covered by the subscription plan. The scratch runner `amp-mcp-w3` is stopped, `listRunners` returns `[]`, and the Worker is deleted.

## W2: terminal relay frames survive a Durable Object in both directions (2026-12-01, VERIFIED)

Run: `GET /w2` in `spikes/w1-socket`, once in local workerd (`w2-local.json`) and once deployed to Cloudflare (`w2-edge.json`). Thread: this planning thread, which runs in an orb (`executorType:"sandbox"`). The probe opened an `amp-terminal-v1` channel the way amp-android S8 did, ran one command in this orb's shell, and closed the channel. It sent no message to the thread and started no turn.

Sequence: `client_executor_relay_open{service:"amp-terminal-v1", binaryFrames:true}`, then the `open` control (`cols:120, rows:40, sessionKey:"w2-spike"`) as JSON `client_executor_relay_data`. After the actor's first binary relay frame, `resize`, the command, and `exit` went as binary relay frames (`kind:1`).

The command makes the shell compute its sentinels, so the echoed input line cannot satisfy the check:

```sh
printf 'W2-%s-START\n' $((40+2)); printf 'utf8: %s\n' 'héllo ✓ 日本'; seq 1 20000 | sha256sum; seq 1 3000; printf 'W2-%s-END\n' $((40+2))
```

| Check | Local | Edge |
|---|---|---|
| `ready` control arrives as a binary relay frame (`kind:2`, binary bit clear) | 573 ms | 531 ms |
| Client switches from JSON to binary frames after the actor's first binary frame | Yes, 3 of 4 sends binary | Same |
| PTY output arrives as binary relay frames | 18,797 bytes in 12 frames, largest 8,556 | 18,797 bytes in 12 frames, largest 4,378 |
| Start and end sentinels in the output | Both | Both |
| Multibyte UTF-8 in input and output (`héllo ✓ 日本`) | Round-trips, 0 replacement characters | Same |
| `sha256(seq 1 20000)` computed in the orb, read back through the relay | `f6351f5e…c069587a` | Same. Equals the value computed directly on the orb. |
| `exit` closes the channel | `{type:"exit", error:"tmux client exited with status 1"}`, then `client_executor_relay_exit` | Same |

The `exit` error text is the same one amp-android S8 saw on a runner. It is how the tmux-backed PTY reports a normal shell exit, not a fault.

**What this settles.** `amp_exec` and `amp_terminal` can run inside `ThreadSession`. Sentinel framing works for detecting the end of a command, and the frame codec from amp-android needs no change.

**What it does not settle.**

- Payloads that need chunking. The largest frame seen was 8,556 bytes; the 1,000,000-byte chunk limit and `fin` reassembly were never hit (every frame had `fin` set).
- Reattaching with `sessionKey` across two sockets, and output a client misses while no socket is open.
- A runner thread. This ran on an orb thread. S8 already covered a runner from Bun.
- The exit code of the command itself. The sentinel shows the command finished, not whether it succeeded. `amp_exec` will print `$?` inside the end sentinel.

## W1 on the edge: the same checks pass on deployed Cloudflare (2026-12-01, VERIFIED)

Run: `spikes/w1-socket` deployed with `wrangler deploy` to the Cinematic Software Cloudflare account as `amp-mcp-w1-socket.cinematic-software.workers.dev`, with `AMP_PAT`, `RIVET_PK`, and `SPIKE_TOKEN` as Worker secrets. The Worker was deleted after the run (`wrangler delete`, then the URL answered 404). Same thread, same read-only probe.

| Check | Verdict | Evidence |
|---|---|---|
| Requests without the spike token are refused | VERIFIED | No header and a wrong token both answered 401. |
| Thread actor socket, `new WebSocket` | VERIFIED | `edge-thread-ctor.json`: negotiated `rivet`, resume answered `{replayMessageCount:1, storedEventCount:4, replayThroughSeq:498}` at 420 ms. |
| Thread actor socket, `fetch` upgrade | VERIFIED | `edge-thread-fetch.json`: same answer at 366 ms. |
| User actor socket, both ways | VERIFIED | `edge-user-ctor.json`, `edge-user-fetch.json`: `Init`, then `getRecentThreads` returned 3 summaries. |
| Socket held open from the edge | VERIFIED for 50 s | `edge-thread-hold50.json`: `held{seconds:50, stillOpen:true}`. |
| Amp accepts connections from Cloudflare's egress IPs | VERIFIED | Every call above. No IP-based refusal. |

The resume reported `replayMessageCount:1` here because the probe used `threadVersion` from the grant, and this live thread gained a message between the grant and the resume. That is the expected catch-up, not a fault.

Not yet measured: holds of many minutes, `client_reauthorize` at token expiry, and an outbound socket across DO hibernation. Phase 2 covers them.

## W1: a Durable Object can hold Amp's actor sockets (2026-12-01, VERIFIED locally)

Run: `spikes/w1-socket`, a Worker with one Durable Object class, under `wrangler dev` 4.169.1 (workerd, the runtime Cloudflare deploys) in an Amp orb. It opened real outbound sockets to `https://ampcode.com/actors`. Credential: Ben's personal access token. Thread: this planning thread, which was live during the run. Nothing was written: the probe resumed at the current version, so no history replayed and no turn started.

| Check | Verdict | Evidence |
|---|---|---|
| Thread actor socket via `new WebSocket(url, protocols)` | VERIFIED | `w1-thread-ctor.json`: `POST /api/thread-actors` granted `capability:"write"`, `threadVersion:386`. The socket opened with the four Rivet subprotocols and negotiated `rivet`. `client_resume{version:386}` answered `{replayMessageCount:0, storedEventCount:1, replayThroughSeq:387}` 417 ms after the request started. |
| Thread actor socket via `fetch` with `Upgrade: websocket` and `Sec-WebSocket-Protocol` | VERIFIED | `w1-thread-fetch.json`: same result, 433 ms. Both ways work, so the server can use the plain constructor. |
| Frame shapes match the amp-android captures | VERIFIED | Both runs got `pong`, a JSON-RPC `observers` notification, a bare `thread_title` frame, a JSON-RPC `discussion_typing` notification, then the response last. This is the connect order in amp-android `docs/design/transport.md`, "Connect and resume". |
| A live event arrives on the held socket | VERIFIED | `w1-thread-hold45.json`: a `message_added` notification arrived 73 ms after open, because the thread gained a message during the run. |
| The socket stays open while the DO waits | VERIFIED for 45 s | `w1-thread-hold45.json`: `held{seconds:45, stillOpen:true}`, no close event. Longer holds are not yet measured. |
| User actor socket (`/connect`, `rivet_encoding.json`) | VERIFIED | `w1-user-ctor.json`, `w1-user-fetch.json`: `Init`, then `ActionResponse` for `getRecentThreads{limit:3}` with three thread summaries. Both ways work. |

**What this settles.** The design keeps Durable Objects as the socket owners. The Node relay fallback is not needed.

**What it does not settle.**

- It ran in local workerd. The edge run above settles deployment.
- Holds beyond 45 s, token expiry (`client_reauthorize`), and DO hibernation with an outbound socket are untested. They belong to Phase 2.
- The Rivet publishable token was read from the CLI binary on this orb (`~/.amp/bin/amp`, version `0.0.1796097671-gc976f7`). The search string changed from amp-android's `else t.password="pk_` to `else e.password="pk_`. The `lib.ts` exact-string search would now fail, so the extractor matches `password="(pk_[A-Za-z0-9]+)` instead.

## Rerun

```sh
cd spikes/w1-socket
npm install
RIVET_PK=$(bun -e 'const b=Buffer.from(await Bun.file(process.env.HOME+"/.amp/bin/amp").arrayBuffer()).toString("utf16le");process.stdout.write(b.match(/password="(pk_[A-Za-z0-9]+)/)[1])')
printf 'AMP_PAT=%s\nRIVET_PK=%s\nSPIKE_TOKEN=%s\n' "$AMP_PAT" "$RIVET_PK" "$(openssl rand -hex 24)" > .dev.vars
npx wrangler dev --port 8787
# in another shell, with T set to the SPIKE_TOKEN from .dev.vars:
curl -H "Authorization: Bearer $T" 'http://127.0.0.1:8787/w1?via=ctor'            # latest thread
curl -H "Authorization: Bearer $T" 'http://127.0.0.1:8787/w1?thread=T-…&via=fetch&hold=45'
curl -H "Authorization: Bearer $T" 'http://127.0.0.1:8787/w1u?via=ctor'
curl -H "Authorization: Bearer $T" 'http://127.0.0.1:8787/w2?thread=T-…'   # runs one command in that thread's executor
```

`.dev.vars` is gitignored. Delete it after the run.

On the edge, with `CLOUDFLARE_API_TOKEN` set:

```sh
npx wrangler deploy
jq -n --arg a "$AMP_PAT" --arg r "$RIVET_PK" --arg s "$T" '{AMP_PAT:$a, RIVET_PK:$r, SPIKE_TOKEN:$s}' > /tmp/s.json
npx wrangler secret bulk /tmp/s.json && rm /tmp/s.json
curl -H "Authorization: Bearer $T" 'https://amp-mcp-w1-socket.<subdomain>.workers.dev/w1?thread=T-…&via=ctor&hold=50'
npx wrangler delete --force   # when done
```
