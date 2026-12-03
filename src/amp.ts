// HTTP calls to Amp with the CLI access key (AMP_PAT): internal RPC, actor credentials, the one-shot
// thread send, user actor actions, attachments, and raw paths. No sockets here; see sessions/.
import { gatewayURL, isRecord, rivetJson } from "./rivet";

export type AmpEnv = Pick<Env, "AMP_URL"> & { AMP_PAT: string; RIVET_PK: string };

/** An Amp failure, reported to the MCP client as a tool error with Amp's code and message. */
export class AmpError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status?: number,
		readonly data?: unknown,
	) {
		super(message);
	}
}

const GZIP_OVER = 25_600;

async function ampFetch(env: AmpEnv, path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Response> {
	const headers: Record<string, string> = { authorization: `Bearer ${env.AMP_PAT}`, ...init.headers };
	let body: BodyInit | undefined = init.body;
	if (init.body !== undefined) {
		headers["content-type"] ??= "application/json";
		const bytes = new TextEncoder().encode(init.body);
		// The CLI gzips internal RPC bodies over 25,600 bytes (private-protocol.md, Internal RPC).
		if (bytes.length > GZIP_OVER) {
			body = await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
			headers["content-encoding"] = "gzip";
		}
	}
	return fetch(`${env.AMP_URL}${path}`, { method: init.method ?? (body === undefined ? "GET" : "POST"), headers, body });
}

async function readJson(res: Response): Promise<unknown> {
	const text = await res.text();
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function failure(status: number, body: unknown, what: string): AmpError {
	const err = isRecord(body) && isRecord(body.error) ? body.error : isRecord(body) ? body : undefined;
	const code = typeof err?.code === "string" ? err.code : status === 401 ? "AMP_PAT_REJECTED" : `HTTP_${status}`;
	const message =
		status === 401
			? "Amp rejected AMP_PAT (401). The access key was revoked or is wrong; put a new one with `wrangler secret put AMP_PAT`."
			: typeof err?.message === "string"
				? err.message
				: typeof err?.error === "string"
					? err.error
					: `${what} failed with HTTP ${status}`;
	return new AmpError(code, message, status, err);
}

/** `POST /api/internal?<method>` with `{method, params}`. Returns `result`, or throws AmpError with Amp's code. */
export async function internal<T = unknown>(env: AmpEnv, method: string, params: Record<string, unknown> = {}): Promise<T> {
	const res = await ampFetch(env, `/api/internal?${encodeURIComponent(method)}`, { body: rivetJson({ method, params }) });
	const body = await readJson(res);
	if (res.ok && isRecord(body) && body.ok === true) return body.result as T;
	throw failure(res.status, body, method);
}

/** POST to an Amp route with a JSON body; throws on non-2xx. */
export async function postJson<T = unknown>(env: AmpEnv, path: string, payload: unknown): Promise<T> {
	const res = await ampFetch(env, path, { body: rivetJson(payload) });
	const body = await readJson(res);
	if (!res.ok) throw failure(res.status, body, path);
	return body as T;
}

export type ThreadGrant = { threadId: string; wsToken: string; threadVersion: number; capability?: string; poolName?: string };

/**
 * `POST /api/thread-actors`. With `threadId` it mints a wsToken for that thread; without, it creates a thread.
 * Passing `runnerId` here returns 403 (S4): spawn the executor on the socket instead.
 */
export function threadGrant(env: AmpEnv, body: { threadId?: string; agentMode?: string; [k: string]: unknown }): Promise<ThreadGrant> {
	return postJson<ThreadGrant>(env, "/api/thread-actors", { usesThreadActors: true, ...body });
}

export type UserGrant = { userId: string; wsToken: string; poolName?: string };

export function userGrant(env: AmpEnv, capability: "read" | "write"): Promise<UserGrant> {
	return postJson<UserGrant>(env, "/api/user-actor-credentials", { capability });
}

/** Stateless user actor action: `POST /actors/gateway/userActor/action/<name>`. Returns `output`. */
export async function userAction<T = unknown>(env: AmpEnv, name: string, args: unknown[], capability: "read" | "write" = "read"): Promise<T> {
	const grant = await userGrant(env, capability);
	const url = gatewayURL(env.AMP_URL, env.RIVET_PK, "userActor", `/action/${encodeURIComponent(name)}`, grant.userId);
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", "x-rivet-encoding": "json", "x-rivet-conn-params": JSON.stringify({ type: "user", wsToken: grant.wsToken }) },
		body: rivetJson({ args }),
	});
	const body = await readJson(res);
	if (!res.ok) throw failure(res.status, body, `userActor.${name}`);
	return (isRecord(body) ? body.output : body) as T;
}

const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** A client ID in Amp's shape: a prefix and 22 base62 characters. "M-" message IDs dedupe on resend (S16); edits use "E-". */
export function newMessageId(prefix: "M-" | "E-" = "M-"): string {
	return prefix + Array.from(crypto.getRandomValues(new Uint8Array(22)), (b) => B62[b % 62]).join("");
}

/** Derives a stable message ID from a caller's idempotency key, so retries of one send dedupe. */
export async function messageIdFor(idempotencyKey: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`amp-mcp:${idempotencyKey}`)));
	return "M-" + Array.from(digest.subarray(0, 22), (b) => B62[b % 62]).join("");
}

export type ContentBlock = { type: "text"; text: string } | { type: "image"; source: { type: "url"; url: string }; sourcePath?: string };

/**
 * Sends a user message with no socket: `POST /actors/gateway/threadActor/request/rpc` with `client_append_user_msg`.
 * It is the only method that path accepts (S18). No socket means Ben's phone still gets the turn-end alert.
 */
export async function appendUserMessage(
	env: AmpEnv,
	threadId: string,
	params: { content: ContentBlock[]; messageId: string; agentMode?: string; steer?: boolean },
): Promise<{ ok: boolean; messageId: string }> {
	const grant = await threadGrant(env, { threadId });
	const url = gatewayURL(env.AMP_URL, env.RIVET_PK, "threadActor", "/request/rpc", threadId);
	const frame = { jsonrpc: "2.0", id: `thread-one-shot-client-${Date.now()}-0`, method: "client_append_user_msg", params: { ...params, userState: { currentlyVisibleFiles: [] } } };
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", "x-rivet-conn-params": JSON.stringify({ wsToken: grant.wsToken, transport: "json-rpc" }) },
		body: rivetJson(frame),
	});
	const body = await readJson(res);
	if (!res.ok) throw failure(res.status, body, "client_append_user_msg");
	if (isRecord(body) && isRecord(body.error)) throw new AmpError(String(body.error.code ?? "RPC_ERROR"), String(body.error.message ?? "send failed"), res.status, body.error);
	return { ok: true, messageId: params.messageId };
}

/** Uploads bytes as an Amp attachment (S12): prepare, PUT to the signed URL, complete. Returns the attachment URL. */
export async function uploadAttachment(env: AmpEnv, file: { bytes: Uint8Array; mediaType: string; filename: string; threadId?: string }): Promise<string> {
	const base = { jobID: crypto.randomUUID(), mediaType: file.mediaType, sizeBytes: file.bytes.length, filename: file.filename, ...(file.threadId ? { threadID: file.threadId } : {}) };
	const prep = await postJson<{ url?: string; uploadURL?: string }>(env, "/api/attachments/resumable", { ...base, action: "prepare" });
	if (prep.url) return prep.url;
	if (!prep.uploadURL) throw new AmpError("UPLOAD_FAILED", "Amp returned neither url nor uploadURL");
	const put = await fetch(prep.uploadURL, { method: "PUT", body: file.bytes, headers: { "content-type": file.mediaType } });
	if (!put.ok) throw new AmpError("UPLOAD_FAILED", `upload PUT answered ${put.status}`, put.status);
	const putBody = (await put.json().catch(() => null)) as { generation?: string } | null;
	const generation = putBody?.generation ?? put.headers.get("x-goog-generation") ?? undefined;
	const done = await postJson<{ url?: string }>(env, "/api/attachments/resumable", { ...base, action: "complete", generation });
	if (!done.url) throw new AmpError("UPLOAD_FAILED", "complete returned no url");
	return done.url;
}

/**
 * Any Amp path with the PAT as Bearer. The path must start with `/api/` or `/user-content/`, so the PAT
 * never leaves the Amp origin.
 */
export async function ampHttp(env: AmpEnv, method: string, path: string, body?: unknown): Promise<{ status: number; contentType: string; body: unknown; bytes?: Uint8Array }> {
	if (!/^\/(api|user-content)\//.test(path) || path.includes("..") || path.includes("//")) {
		throw new AmpError("BAD_PATH", "path must start with /api/ or /user-content/ and stay on the Amp origin");
	}
	const res = await ampFetch(env, path, { method: method.toUpperCase(), body: body === undefined ? undefined : typeof body === "string" ? body : rivetJson(body) });
	const contentType = res.headers.get("content-type") ?? "";
	if (contentType.includes("json") || contentType.startsWith("text/")) return { status: res.status, contentType, body: await readJson(res) };
	const bytes = new Uint8Array(await res.arrayBuffer());
	return { status: res.status, contentType, body: `<${bytes.length} bytes>`, bytes };
}
