// OAuth grant management: list and revoke the clients Ben approved on the /authorize page.
import type { GrantSummary, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { z } from "zod";
import { DESTRUCTIVE, json, READ, run, toolError, type ToolContext, type ToolGroup } from "./context";

const USER = "ben";

/** OAuthProvider puts its helpers on env before the API handler runs. */
function helpers(ctx: ToolContext): OAuthHelpers | undefined {
	return (ctx.env as Env & { OAUTH_PROVIDER?: OAuthHelpers }).OAUTH_PROVIDER;
}

const NO_HELPERS = "OAuth helpers are not available: env.OAUTH_PROVIDER is set by OAuthProvider, and this request did not come through it.";

async function allGrants(oauth: OAuthHelpers): Promise<GrantSummary[]> {
	const grants: GrantSummary[] = [];
	let cursor: string | undefined;
	do {
		const page = await oauth.listUserGrants(USER, cursor ? { cursor } : undefined);
		grants.push(...page.items);
		cursor = page.cursor;
	} while (cursor);
	return grants;
}

const iso = (seconds: number | undefined) => (seconds === undefined ? undefined : new Date(seconds * 1000).toISOString());

export const oauthTools: ToolGroup = (server, ctx) => {
	server.registerTool(
		"amp_oauth_clients",
		{
			title: "List OAuth clients",
			description: "Lists the OAuth grants Ben approved for amp-mcp: grant id, client id, scopes, label, and when it was approved and expires.",
			inputSchema: z.object({}),
			annotations: { ...READ, openWorldHint: false },
		},
		async () =>
			run(ctx, "amp_oauth_clients", undefined, async () => {
				const oauth = helpers(ctx);
				if (!oauth) return toolError(NO_HELPERS);
				const grants = await allGrants(oauth);
				return json(
					grants.map((g) => ({
						id: g.id,
						clientId: g.clientId,
						scope: g.scope,
						metadata: g.metadata,
						createdAt: iso(g.createdAt),
						expiresAt: iso(g.expiresAt),
						redirectUri: g.redirectUri,
					})),
				);
			}),
	);

	server.registerTool(
		"amp_oauth_revoke",
		{
			title: "Revoke OAuth clients",
			description:
				"Revokes one OAuth grant (grantId, from amp_oauth_clients) or every grant (all: true), deleting its tokens. " +
				"Revoking all also cuts off the caller if it connected through OAuth. Static bearer tokens are not affected.",
			inputSchema: z.object({
				grantId: z.string().min(1).optional().describe("Grant to revoke, from amp_oauth_clients."),
				all: z.boolean().optional().describe("Revoke every grant."),
			}),
			annotations: { ...DESTRUCTIVE, openWorldHint: false },
		},
		async ({ grantId, all }) =>
			run(ctx, "amp_oauth_revoke", undefined, async () => {
				const oauth = helpers(ctx);
				if (!oauth) return toolError(NO_HELPERS);
				if (all === true && grantId) return toolError("Pass grantId or all, not both.");
				if (all === true) {
					const ids = (await allGrants(oauth)).map((g) => g.id);
					for (const id of ids) await oauth.revokeGrant(id, USER);
					return json({ revoked: ids, note: ctx.via === "oauth" ? "This also revoked the grant you are connected with." : undefined });
				}
				if (!grantId) return toolError("Pass grantId, or all: true.");
				await oauth.revokeGrant(grantId, USER);
				return json({ revoked: [grantId] });
			}),
	);
};
