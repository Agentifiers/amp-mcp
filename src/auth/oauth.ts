// STUB: replaced by the auth agent.
import type { ResolveExternalTokenInput, ResolveExternalTokenResult } from "@cloudflare/workers-oauth-provider";
export const SCOPES = ["amp", "offline_access"] as const;
export function resourceURL(env: Pick<Env, "PUBLIC_URL">): string {
	return `${env.PUBLIC_URL}/mcp`;
}
export async function resolveStaticToken(_input: ResolveExternalTokenInput<Env>): Promise<ResolveExternalTokenResult | null> {
	return null;
}
export const authorizeHandler: ExportedHandler<Env> = { fetch: async () => new Response("not found", { status: 404 }) };
