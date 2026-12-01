# amp-mcp

An MCP server on Cloudflare Workers that gives one person, Ben, full control of his Amp account from any MCP client. It speaks the Amp CLI's own protocol upstream, so it covers what Amp's public v2 API and the Puck MCP do not: driving threads, human gates (tool approvals and agent questions), the executor's files, git, and terminal, portals, attachments, and live status.

- Plan and tool catalogue: [Amp MCP server plan](https://ampcode.com/artifacts/amp-mcp-server-plan-09e1f251-95b8-40e4-9a73-a4281732edb2)
- Protocol evidence: [spikes/RESULTS.md](spikes/RESULTS.md) (W1 to W8b) and the amp-android protocol spikes

## How it works

| Piece | Role |
| --- | --- |
| `src/index.ts` | `OAuthProvider` around `createMcpHandler`. `/mcp` is the MCP endpoint. Everything else is the OAuth server and the `/authorize` consent page. |
| `src/auth/` | One-user OAuth (CIMD and DCR) approved with `OWNER_PASSPHRASE` and an `ALLOWED_CLIENTS` allowlist, plus the static `MCP_TOKEN` bearer. |
| `src/amp.ts` | Amp HTTP: internal RPC, actor credentials, the socketless send (`/request/rpc`), user actor actions, attachments. |
| `src/rivet.ts` | Rivet gateway URLs and subprotocols, frame parsing, relay frames, the `N.0` integer rule. |
| `src/sessions/thread-session.ts` | `ThreadSession` Durable Object, one per thread. Opens the thread socket for one call and closes it before returning. |
| `src/sessions/account.ts` | `Account` Durable Object (`me`). Holds the user actor socket while someone waits, keeps the event and audit logs. |
| `src/tools/` | MCP tools by group. `TOOLSETS` in `wrangler.jsonc` trims the groups. |

Thread sockets never stay open after a tool returns. Amp skips the phone's turn-end alert while a client is connected, so closing them keeps Ben's alerts working. The one exception is an open `amp_terminal` session.

## Setup

Requires Node 24+ and a Cloudflare account.

```sh
npm ci
npx wrangler kv namespace create amp-mcp-oauth   # for a new account: put the id into wrangler.jsonc kv_namespaces
```

Set `PUBLIC_URL` in `wrangler.jsonc` to the Worker's origin, then set the secrets. Each command prompts for the value; never paste secrets into a chat or a file in the repo.

| Secret | Value |
| --- | --- |
| `AMP_PAT` | Amp CLI access key (`sgamp_user_…`) from Amp Settings → Security |
| `RIVET_PK` | Rivet publishable key from the Amp CLI binary (command below) |
| `MCP_TOKEN` | `openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '='` |
| `OWNER_PASSPHRASE` | 24+ characters from a password manager |
| `GITHUB_TOKEN` | Optional. Fine-grained, read-only Contents and Metadata, for `amp_repo` |
| `AMP_M2M_CLIENT_ID`, `AMP_M2M_CLIENT_SECRET` | Optional. Workspace M2M app for the v2 API |
| `ALERT_WEBHOOK_URL` | Optional. Receives turn-ended, needs-you, and drift alerts as JSON POSTs |

```sh
npx wrangler secret put AMP_PAT
# Rivet key: the regex matches the CLI's UTF-16LE string table.
node -e 'const b=require("fs").readFileSync(process.env.HOME+"/.amp/bin/amp").toString("utf16le");process.stdout.write(b.match(/password="(pk_[A-Za-z0-9]+)/)[1])' | npx wrangler secret put RIVET_PK
npx wrangler deploy
```

## Connect a client

Claude.ai: Settings → Connectors → Add custom connector, URL `<PUBLIC_URL>/mcp`. Claude opens the consent page; type the passphrase.

Amp and Claude Code, with the static token:

```sh
amp mcp add amp-mcp --header "Authorization=Bearer $MCP_TOKEN" <PUBLIC_URL>/mcp
claude mcp add --transport http amp-mcp <PUBLIC_URL>/mcp --header "Authorization: Bearer $MCP_TOKEN"
```

`amp_oauth_clients` lists connected OAuth clients and `amp_oauth_revoke` ends them. To rotate `MCP_TOKEN`, set `MCP_TOKEN_NEXT` first, move clients over, then replace `MCP_TOKEN`.

## Development

```sh
npm run typecheck
npm test            # workerd tests with a fake Rivet gateway; no Amp calls
npm run types       # after changing wrangler.jsonc
npx wrangler dev    # needs .dev.vars with the secrets above (mode 600, gitignored)
```

## Security notes

Any valid grant or `MCP_TOKEN` equals full control of the Amp account, including the raw escape hatches (`amp_internal_call`, `amp_thread_rpc`, `amp_user_action`, `amp_http`). Secrets live only in Worker secrets; OAuth storage holds no Amp credential. Every tool call writes an audit row (tool, thread, time, no payload). Approval answers are limited to allow once or reject with feedback; the "Allow All" options are never sent.
