// Secrets, which `wrangler types` does not see. Set them with `wrangler secret put <NAME>`.
interface AmpMcpSecrets {
	/** Ben's Amp CLI access key (sgamp_user_…). Sent as Bearer on every Amp call. */
	AMP_PAT: string;
	/** Rivet publishable token from the Amp CLI binary (pk_…). */
	RIVET_PK: string;
	/** Static bearer token for MCP clients that can send a header. */
	MCP_TOKEN: string;
	/** Accepted alongside MCP_TOKEN during a rotation. */
	MCP_TOKEN_NEXT?: string;
	/** Typed on the /authorize consent page to approve an OAuth client. */
	OWNER_PASSPHRASE: string;
	/** Fine-grained read-only GitHub token for amp_repo. */
	GITHUB_TOKEN?: string;
	/** Optional M2M app for Amp's public v2 API. */
	AMP_M2M_CLIENT_ID?: string;
	AMP_M2M_CLIENT_SECRET?: string;
	/** Optional URL the Account DO POSTs alerts to (turn ended, needs you, drift). */
	ALERT_WEBHOOK_URL?: string;
}

declare namespace Cloudflare {
	interface Env extends AmpMcpSecrets {}
}
interface Env extends AmpMcpSecrets {}
