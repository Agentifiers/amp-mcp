// The one-user OAuth side of amp-mcp: static bearer tokens, the /authorize consent page, and its brute-force limits.
import {
	AuthorizationError,
	CimdFetchError,
	ExternalTokenError,
	type AuthRequest,
	type ConsentDescription,
	type OAuthHelpers,
	type ResolveExternalTokenInput,
	type ResolveExternalTokenResult,
} from "@cloudflare/workers-oauth-provider";

export const SCOPES = ["amp", "offline_access"] as const;

export function resourceURL(env: Pick<Env, "PUBLIC_URL">): string {
	return `${env.PUBLIC_URL}/mcp`;
}

const encoder = new TextEncoder();

/** Constant-time string comparison: hash both sides so lengths never leak. An empty secret never matches. */
async function secretEquals(given: string, secret: string | undefined): Promise<boolean> {
	if (!secret) return false;
	const [a, b] = await Promise.all([crypto.subtle.digest("SHA-256", encoder.encode(given)), crypto.subtle.digest("SHA-256", encoder.encode(secret))]);
	return crypto.subtle.timingSafeEqual(a, b);
}

function clientIP(request: Request): string {
	return request.headers.get("cf-connecting-ip") ?? "unknown";
}

export async function resolveStaticToken({ token, request, env }: ResolveExternalTokenInput<Env>): Promise<ResolveExternalTokenResult | null> {
	const [current, next] = await Promise.all([secretEquals(token, env.MCP_TOKEN), secretEquals(token, env.MCP_TOKEN_NEXT)]);
	if (current || next) return { props: { sub: "ben", via: "static" }, audience: resourceURL(env) };
	const { success } = await env.BEARER_LIMITER.limit({ key: clientIP(request) });
	if (!success) {
		throw new ExternalTokenError("temporarily_unavailable", { description: "Too many failed attempts", statusCode: 429, headers: { "Retry-After": "60" } });
	}
	return null;
}

// --- Client allowlist -------------------------------------------------------------------------------------------

function isLoopbackRedirect(uri: string): boolean {
	try {
		const url = new URL(uri);
		return (url.protocol === "http:" || url.protocol === "https:") && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	} catch {
		return false;
	}
}

function cimdHost(clientId: string): string | undefined {
	try {
		const url = new URL(clientId);
		return url.protocol === "https:" ? url.hostname.toLowerCase() : undefined;
	} catch {
		return undefined;
	}
}

/**
 * ALLOWED_CLIENTS entries: a bare host (CIMD client_id host), an exact `https://` redirect URI, an `https://` prefix
 * ending in `/*` (any redirect URI under that path, for clients whose callback path is undocumented), or `loopback`.
 */
function isAllowedClient(env: Env, request: Pick<AuthRequest, "clientId" | "redirectUri">): boolean {
	const entries = (env.ALLOWED_CLIENTS ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const host = cimdHost(request.clientId);
	for (const entry of entries) {
		if (entry === "loopback") {
			if (isLoopbackRedirect(request.redirectUri)) return true;
		} else if (entry.startsWith("https://") && entry.endsWith("/*")) {
			// The prefix keeps its trailing slash, so https://grok.com/* never matches https://grok.com.evil.example/.
			if (request.redirectUri.startsWith(entry.slice(0, -1))) return true;
		} else if (entry.startsWith("https://")) {
			if (request.redirectUri === entry) return true;
		} else if (host && host === entry.toLowerCase()) {
			return true;
		}
	}
	return false;
}

// --- Brute-force limits on the consent-page token -----------------------------------------------------------------------

const FAIL_PREFIX = "amp-mcp:authfail:";
const IP_WINDOW_SECONDS = 600;
const IP_MAX_FAILURES = 5;
const DAY_MAX_FAILURES = 20;

const ipKey = (ip: string) => `${FAIL_PREFIX}ip:${ip}`;
const dayKey = () => `${FAIL_PREFIX}day:${new Date().toISOString().slice(0, 10)}`;

/** Failure timestamps (ms) for one IP within the window. */
async function ipFailures(env: Env, ip: string): Promise<number[]> {
	const list = (await env.OAUTH_KV.get<number[]>(ipKey(ip), "json")) ?? [];
	const since = Date.now() - IP_WINDOW_SECONDS * 1000;
	return list.filter((t) => t > since);
}

async function isLockedOut(env: Env, ip: string): Promise<boolean> {
	const [ip10, day] = await Promise.all([ipFailures(env, ip), env.OAUTH_KV.get(dayKey())]);
	return ip10.length >= IP_MAX_FAILURES || Number(day ?? 0) >= DAY_MAX_FAILURES;
}

async function recordFailure(env: Env, ip: string): Promise<void> {
	const list = await ipFailures(env, ip);
	list.push(Date.now());
	const day = Number((await env.OAUTH_KV.get(dayKey())) ?? 0) + 1;
	await Promise.all([
		env.OAUTH_KV.put(ipKey(ip), JSON.stringify(list), { expirationTtl: IP_WINDOW_SECONDS }),
		env.OAUTH_KV.put(dayKey(), String(day), { expirationTtl: 2 * 86400 }),
	]);
}

// --- Pages ------------------------------------------------------------------------------------------------------

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(title: string, body: string, status: number, headers?: Headers): Response {
	const h = headers ?? new Headers({ "Cache-Control": "no-store", "Content-Security-Policy": "frame-ancestors 'none'", "X-Frame-Options": "DENY" });
	h.set("Content-Type", "text/html; charset=utf-8");
	return new Response(`<!doctype html>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width">\n<title>${escape(title)}</title>\n${body}`, { status, headers: h });
}

function errorPage(message: string, status = 400): Response {
	return page("amp-mcp", `<h1>Can't continue</h1>\n<p>${escape(message)}</p>`, status);
}

function refusalPage(): Response {
	return page("amp-mcp", "<h1>This app is not allowed</h1>\n<p>amp-mcp only accepts the clients its owner has listed.</p>", 403);
}

function consentPage(details: ConsentDescription, handle: string, headers: Headers, error?: string): Response {
	const name = escape(details.clientName);
	const origin = details.clientDomain
		? `<p>Published by <strong>${escape(details.clientDomain)}</strong>.</p>`
		: `<p>This app registered itself as <strong>${name}</strong>; that name is self-asserted and not verified.</p>`;
	const loopback = details.redirectIsLoopback
		? "<p><strong>Warning: this sends access to an app on your computer.</strong> Any local program could be listening; continue only if you just started signing in from it.</p>"
		: "";
	const title = details.clientDomain ? escape(details.clientDomain) : name;
	return page(
		"Authorize amp-mcp",
		`<h1>Allow ${title} to use amp-mcp?</h1>
${origin}
<p>Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
${loopback}
<p>Full control of Ben's Amp account through amp-mcp</p>
${error ? `<p role="alert"><strong>${escape(error)}</strong></p>` : ""}
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<label>MCP token <input type="password" name="token" autocomplete="current-password"></label>
<p><button name="decision" value="allow">Allow</button> <button name="decision" value="deny">Deny</button></p>
</form>`,
		error ? 401 : 200,
		headers,
	);
}

/** Starts a consent transaction and renders the page with the library's binding cookie and anti-framing headers. */
async function renderConsent(oauth: OAuthHelpers, authRequest: AuthRequest, error?: string, extra?: Headers): Promise<Response> {
	const details = await oauth.describeConsent(authRequest);
	const consent = await oauth.beginConsent(authRequest);
	for (const cookie of extra?.getSetCookie() ?? []) consent.headers.append("Set-Cookie", cookie);
	return consentPage(details, consent.handle, consent.headers, error);
}

// --- Handler ----------------------------------------------------------------------------------------------------

type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

async function getAuthorize(request: Request, env: AuthEnv): Promise<Response> {
	const oauth = env.OAUTH_PROVIDER;
	const authRequest = await oauth.parseAuthRequest(request);
	if (!isAllowedClient(env, authRequest)) return refusalPage();
	return renderConsent(oauth, authRequest);
}

async function postAuthorize(request: Request, env: AuthEnv): Promise<Response> {
	const oauth = env.OAUTH_PROVIDER;
	const form = await request.formData();
	const handle = String(form.get("handle") ?? "");
	if (form.get("decision") !== "allow") {
		const denied = await oauth.denyConsent(request, handle);
		return new Response(null, { status: 302, headers: denied.headers });
	}
	const ip = clientIP(request);
	if (await isLockedOut(env, ip)) return errorPage("Too many wrong tokens. Try again later.", 429);
	const given = String(form.get("token") ?? "").trim();
	// The consent page takes the same MCP_TOKEN (or MCP_TOKEN_NEXT) that header clients send; there is no second secret.
	if (!((await secretEquals(given, env.MCP_TOKEN)) || (await secretEquals(given, env.MCP_TOKEN_NEXT)))) {
		await recordFailure(env, ip);
		console.log(`amp-mcp: wrong token on /authorize from ${ip}`);
		// Opening the transaction consumes the handle, so show a fresh consent page for the same stored request.
		const stale = await oauth.approveConsent(request, handle);
		if (!isAllowedClient(env, stale.request)) return refusalPage();
		return renderConsent(oauth, stale.request, "Wrong token.", stale.headers);
	}
	const approved = await oauth.approveConsent(request, handle, { scope: [...SCOPES] });
	if (!isAllowedClient(env, approved.request)) return refusalPage();
	const details = await oauth.describeConsent(approved.request);
	const { redirectTo } = await oauth.completeAuthorization({
		request: approved.request,
		userId: "ben",
		metadata: { label: details.clientDomain ?? details.clientName, approvedAt: new Date().toISOString() },
		scope: approved.request.scope,
		props: { sub: "ben", via: "oauth" },
	});
	approved.headers.set("Location", redirectTo);
	return new Response(null, { status: 302, headers: approved.headers });
}

export const authorizeHandler: ExportedHandler<Env> = {
	async fetch(request, env) {
		const { pathname } = new URL(request.url);
		const method = request.method;
		if ((pathname === "/" || pathname === "/health") && (method === "GET" || method === "HEAD")) {
			return new Response("amp-mcp", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
		}
		if (pathname !== "/authorize" || (method !== "GET" && method !== "POST")) return new Response("not found", { status: 404 });
		try {
			return method === "GET" ? await getAuthorize(request, env as AuthEnv) : await postAuthorize(request, env as AuthEnv);
		} catch (error) {
			// Never redirect on a validation error: render it here.
			if (error instanceof AuthorizationError) return errorPage(error.description);
			if (error instanceof CimdFetchError) return errorPage("This app could not be verified.");
			throw error;
		}
	},
};
