import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { mcp, mockFetch, ORIGIN, TOKEN } from "./helpers";

const RESOURCE = `${ORIGIN}/mcp`;
const PASSPHRASE = env.OWNER_PASSPHRASE;
const CLAUDE_ID = "https://claude.ai/oauth/mcp-client-metadata";
const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";

let restore: (() => void) | undefined;
afterEach(() => {
	restore?.();
	restore = undefined;
});

/** Serves CIMD documents for the given client ids; everything else fails loudly. */
function serveCimd(docs: Record<string, { redirect: string; name: string }>) {
	const m = mockFetch((req) => {
		const doc = docs[req.url];
		if (!doc) return undefined;
		return Response.json({
			client_id: req.url,
			client_name: doc.name,
			redirect_uris: [doc.redirect],
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
		});
	});
	restore = m.restore;
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
	btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

async function pkce() {
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
	return { verifier, challenge };
}

function fetchWorker(path: string, init: RequestInit & { ip?: string } = {}) {
	const headers = new Headers(init.headers);
	headers.set("cf-connecting-ip", init.ip ?? "203.0.113.1");
	return exports.default.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers, redirect: "manual" }));
}

/** Cookie header carrying every cookie set (and not cleared) by a response. */
function cookiesFrom(res: Response): string {
	return res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0]!)
		.filter((c) => !c.endsWith("="))
		.join("; ");
}

async function getConsent(clientId: string, redirectUri: string, ip?: string) {
	const { verifier, challenge } = await pkce();
	const q = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: redirectUri,
		scope: "amp offline_access",
		state: "st-123",
		code_challenge: challenge,
		code_challenge_method: "S256",
		resource: RESOURCE,
	});
	const res = await fetchWorker(`/authorize?${q}`, { ip });
	const html = await res.text();
	const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
	return { res, html, handle, cookie: cookiesFrom(res), verifier };
}

function postConsent(consent: { handle?: string; cookie: string }, fields: Record<string, string>, ip?: string) {
	return fetchWorker("/authorize", {
		method: "POST",
		ip,
		headers: { "content-type": "application/x-www-form-urlencoded", cookie: consent.cookie },
		body: new URLSearchParams({ handle: consent.handle ?? "", ...fields }),
	});
}

function token(fields: Record<string, string>) {
	return fetchWorker("/oauth/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(fields),
	});
}

describe("resource server", () => {
	it("challenges a request with no token and serves resource metadata", async () => {
		const res = await fetchWorker("/mcp", { method: "POST" });
		expect(res.status).toBe(401);
		const challenge = res.headers.get("www-authenticate") ?? "";
		expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
		const meta = await fetchWorker("/.well-known/oauth-protected-resource/mcp");
		expect(meta.status).toBe(200);
		expect(((await meta.json()) as any).resource).toBe(RESOURCE);
	});

	it("accepts the static token and rejects a wrong one", async () => {
		const ok = await mcp("tools/list");
		expect(ok.status).toBe(200);
		expect(ok.body.result.tools.map((t: any) => t.name)).toContain("amp_oauth_clients");
		const bad = await mcp("tools/list", {}, "wrong-token-0123456789abcdef0000");
		expect(bad.status).toBe(401);
	});

	it("accepts MCP_TOKEN_NEXT when it is set", async () => {
		const next = "next-static-token-fedcba9876543210";
		const call = async (e: Env, bearer: string) => {
			const ctx = createExecutionContext();
			const res = await worker.fetch(
				new Request(RESOURCE, {
					method: "POST",
					headers: {
						authorization: `Bearer ${bearer}`,
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
						"mcp-protocol-version": "2025-06-18",
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
				}),
				e,
				ctx,
			);
			await res.text();
			await waitOnExecutionContext(ctx);
			return res.status;
		};
		expect(await call({ ...env, MCP_TOKEN_NEXT: next }, next)).toBe(200);
		expect(await call({ ...env, MCP_TOKEN_NEXT: next }, TOKEN)).toBe(200);
		expect(await call({ ...env }, next)).toBe(401);
	});
});

describe("authorize", () => {
	it("serves a plain health page and 404s elsewhere", async () => {
		const res = await fetchWorker("/health");
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("amp-mcp");
		expect((await fetchWorker("/nope")).status).toBe(404);
	});

	it("runs the full CIMD flow: consent, code, token, MCP, refresh, revoke", async () => {
		serveCimd({ [CLAUDE_ID]: { redirect: CLAUDE_REDIRECT, name: "Claude <b>" } });
		const consent = await getConsent(CLAUDE_ID, CLAUDE_REDIRECT, "198.51.100.10");
		expect(consent.res.status).toBe(200);
		expect(consent.res.headers.get("x-frame-options")).toBe("DENY");
		expect(consent.html).toContain("claude.ai");
		expect(consent.html).toContain("Full control of Ben's Amp account through amp-mcp");
		expect(consent.html).not.toContain("Claude <b>");
		expect(consent.handle).toBeTruthy();

		const approved = await postConsent(consent, { decision: "allow", passphrase: PASSPHRASE }, "198.51.100.10");
		expect(approved.status).toBe(302);
		const location = new URL(approved.headers.get("location")!);
		expect(`${location.origin}${location.pathname}`).toBe(CLAUDE_REDIRECT);
		expect(location.searchParams.get("state")).toBe("st-123");
		const code = location.searchParams.get("code")!;
		expect(code).toBeTruthy();

		const exchanged = await token({
			grant_type: "authorization_code",
			code,
			redirect_uri: CLAUDE_REDIRECT,
			client_id: CLAUDE_ID,
			code_verifier: consent.verifier,
			resource: RESOURCE,
		});
		expect(exchanged.status).toBe(200);
		const tokens = (await exchanged.json()) as any;
		expect(tokens.access_token).toBeTruthy();
		expect(tokens.refresh_token).toBeTruthy();

		const listed = await mcp("tools/list", {}, tokens.access_token);
		expect(listed.status).toBe(200);
		expect(listed.body.result.tools.map((t: any) => t.name)).toContain("amp_oauth_revoke");

		const clients = await mcp("tools/call", { name: "amp_oauth_clients", arguments: {} }, tokens.access_token);
		const grants = JSON.parse(clients.body.result.content[0].text);
		expect(grants.some((g: any) => g.clientId === CLAUDE_ID && g.metadata.label === "claude.ai")).toBe(true);

		const refreshed = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CLAUDE_ID });
		expect(refreshed.status).toBe(200);
		const access2 = ((await refreshed.json()) as any).access_token;
		expect((await mcp("tools/list", {}, access2)).status).toBe(200);

		const revoked = await mcp("tools/call", { name: "amp_oauth_revoke", arguments: { all: true } }, access2);
		expect(revoked.body.result.isError).not.toBe(true);
		expect((await mcp("tools/list", {}, access2)).status).toBe(401);
		expect((await mcp("tools/list", {}, tokens.access_token)).status).toBe(401);
	});

	it("refuses a CIMD client that is not on the allowlist", async () => {
		const evil = "https://evil.example/oauth/client";
		serveCimd({ [evil]: { redirect: "https://evil.example/cb", name: "Claude" } });
		const consent = await getConsent(evil, "https://evil.example/cb");
		expect(consent.res.status).toBe(403);
		expect(consent.handle).toBeUndefined();
		expect(consent.res.headers.getSetCookie()).toEqual([]);
	});

	it("re-renders on a wrong passphrase and locks the IP out after 5 failures", async () => {
		serveCimd({ [CLAUDE_ID]: { redirect: CLAUDE_REDIRECT, name: "Claude" } });
		const ip = "198.51.100.66";
		let consent = await getConsent(CLAUDE_ID, CLAUDE_REDIRECT, ip);
		for (let i = 0; i < 5; i++) {
			const res = await postConsent(consent, { decision: "allow", passphrase: "wrong" }, ip);
			expect(res.status).toBe(401);
			const html = await res.text();
			expect(html).toContain("Wrong passphrase");
			const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
			expect(handle).toBeTruthy();
			expect(handle).not.toBe(consent.handle);
			consent = { ...consent, handle, cookie: cookiesFrom(res) };
		}
		const locked = await postConsent(consent, { decision: "allow", passphrase: PASSPHRASE }, ip);
		expect(locked.status).toBe(429);
		expect(locked.headers.get("location")).toBeNull();

		// Another IP is still allowed.
		const other = await getConsent(CLAUDE_ID, CLAUDE_REDIRECT, "198.51.100.67");
		const ok = await postConsent(other, { decision: "allow", passphrase: PASSPHRASE }, "198.51.100.67");
		expect(ok.status).toBe(302);
		expect(new URL(ok.headers.get("location")!).searchParams.get("code")).toBeTruthy();
	});

	it("redirects with access_denied on Deny", async () => {
		serveCimd({ [CLAUDE_ID]: { redirect: CLAUDE_REDIRECT, name: "Claude" } });
		const consent = await getConsent(CLAUDE_ID, CLAUDE_REDIRECT);
		const res = await postConsent(consent, { decision: "deny" });
		expect(res.status).toBe(302);
		expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
	});

	it("lets a DCR client with a loopback redirect reach consent and refuses one with an outside redirect", async () => {
		const register = async (redirect: string) => {
			const res = await fetchWorker("/oauth/register", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ client_name: "Local <script>", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
			});
			expect(res.status).toBe(201);
			return ((await res.json()) as any).client_id as string;
		};
		const local = await register("http://127.0.0.1:33418/callback");
		const allowed = await getConsent(local, "http://127.0.0.1:33418/callback");
		expect(allowed.res.status).toBe(200);
		expect(allowed.handle).toBeTruthy();
		expect(allowed.html).toContain("self-asserted");
		expect(allowed.html).toContain("Warning");
		expect(allowed.html).not.toContain("<script>");

		const evil = await register("https://evil.example/cb");
		const refused = await getConsent(evil, "https://evil.example/cb");
		expect(refused.res.status).toBe(403);
		expect(refused.handle).toBeUndefined();
	});

	it("allows Grok Bot's and grok.com's callbacks and refuses look-alike hosts", async () => {
		const register = async (redirect: string) => {
			const res = await fetchWorker("/oauth/register", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ client_name: "Grok", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
			});
			expect(res.status).toBe(201);
			return ((await res.json()) as any).client_id as string;
		};
		for (const ok of ["https://cursor.com/agents/mcp/oauth/callback", "https://grok.com/connectors/oauth/callback"]) {
			expect((await getConsent(await register(ok), ok)).res.status).toBe(200);
		}
		for (const bad of ["https://grok.com.evil.example/cb", "https://cursor.com/agents/mcp/oauth/callback/x"]) {
			expect((await getConsent(await register(bad), bad)).res.status).toBe(403);
		}
	});
});
