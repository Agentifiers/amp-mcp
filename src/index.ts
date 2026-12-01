// amp-mcp: one Worker that is both a one-user OAuth server and the MCP resource it protects.
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { authorizeHandler, resolveStaticToken, resourceURL, SCOPES } from "./auth/oauth";
import { driftCheck } from "./sessions/drift";
import type { AccountApi, ThreadSessionApi } from "./sessions/types";
import type { ToolContext, ToolGroup } from "./tools/context";
import { accountTools } from "./tools/account";
import { adminTools } from "./tools/admin";
import { escapeTools } from "./tools/escape";
import { gateTools } from "./tools/gates";
import { mediaTools } from "./tools/media";
import { oauthTools } from "./tools/oauth";
import { repoTools } from "./tools/repo";
import { resourceTools } from "./tools/resources";
import { threadTools } from "./tools/threads";
import { waitTools } from "./tools/wait";
import { workspaceTools } from "./tools/workspace";

export { Account } from "./sessions/account";
export { ThreadSession } from "./sessions/thread-session";

/** Tool groups by TOOLSETS name. "all" serves every group. */
export const TOOL_GROUPS: Record<string, ToolGroup> = {
	account: accountTools,
	threads: threadTools,
	wait: waitTools,
	gates: gateTools,
	workspace: workspaceTools,
	media: mediaTools,
	admin: adminTools,
	repo: repoTools,
	oauth: oauthTools,
	escape: escapeTools,
	resources: resourceTools,
};

export type Props = { sub: "ben"; via: "oauth" | "static" };

export function buildServer(env: Env, ctx: ExecutionContext, via: Props["via"]): McpServer {
	const server = new McpServer(
		{ name: "amp-mcp", version: "0.1.0" },
		{
			instructions:
				"Controls Ben's Amp account through Amp's own client protocol. Start with amp_list_threads or amp_whoami. " +
				"Send with amp_send, then wait with amp_wait instead of polling. Human gates (tool approvals, agent questions) are in amp_list_gates.",
		},
	);
	const account = () => env.ACCOUNT.get(env.ACCOUNT.idFromName("me")) as unknown as DurableObjectStub & AccountApi;
	const toolCtx: ToolContext = {
		env,
		amp: env,
		via,
		account,
		thread: (threadId) => env.THREAD_SESSION.get(env.THREAD_SESSION.idFromName(threadId)) as unknown as DurableObjectStub & ThreadSessionApi,
		audit: (tool, threadId, ok, ms) => ctx.waitUntil(account().audit({ tool, threadId, ok, via, ms }).catch(() => {})),
		waitUntil: (p) => ctx.waitUntil(p),
	};
	const wanted = env.TOOLSETS === "all" ? Object.keys(TOOL_GROUPS) : env.TOOLSETS.split(",").map((s) => s.trim());
	for (const name of wanted) TOOL_GROUPS[name]?.(server, toolCtx);
	return server;
}

const mcpApi = {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const via = (ctx.props as Props | undefined)?.via ?? "oauth";
		const handler = createMcpHandler(() => buildServer(env, ctx, via));
		return handler.fetch(request);
	},
};

let provider: OAuthProvider<Env> | undefined;
let providerFor = "";

/** Built on first request, because the resource URL comes from the PUBLIC_URL var. */
function oauthProvider(env: Env): OAuthProvider<Env> {
	if (provider && providerFor === env.PUBLIC_URL) return provider;
	providerFor = env.PUBLIC_URL;
	provider = new OAuthProvider<Env>({
	apiRoute: "/mcp",
	apiHandler: mcpApi,
	defaultHandler: authorizeHandler,
	authorizeEndpoint: "/authorize",
	tokenEndpoint: "/oauth/token",
	clientRegistrationEndpoint: "/oauth/register",
	clientIdMetadataDocumentEnabled: true,
	scopesSupported: [...SCOPES],
	requiredScopes: ["amp"],
	accessTokenTTL: 3600,
	refreshTokenIdleTTL: 30 * 86400,
	resourceMetadata: { resource: resourceURL(env), authorization_servers: [env.PUBLIC_URL], resource_name: "amp-mcp" },
	resolveExternalToken: resolveStaticToken,
	});
	return provider;
}

export default {
	fetch: (request: Request, env: Env, ctx: ExecutionContext) => oauthProvider(env).fetch(request, env, ctx),
	scheduled: (_event: ScheduledController, env: Env, ctx: ExecutionContext) => ctx.waitUntil(driftCheck(env)),
} satisfies ExportedHandler<Env>;
