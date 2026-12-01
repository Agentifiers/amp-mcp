// Minimal Amp private-protocol client for the W5 spike, after amp-android spikes/protocol/lib.ts.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const AMP = "https://ampcode.com";
const PAT = process.env.AMP_PAT ?? "";
if (!PAT) throw new Error("set AMP_PAT");

// amp-android's exact-string search no longer matches this CLI build (W1); match the assignment instead.
const cli = Buffer.from(await Bun.file(process.env.AMP_CLI_BINARY ?? join(homedir(), ".amp/bin/amp")).arrayBuffer()).toString("utf16le");
export const RIVET_PK = cli.match(/password="(pk_[A-Za-z0-9]+)/)?.[1] ?? "";
if (!RIVET_PK) throw new Error("publishable rivet token not found in CLI binary");

const SECRET_KEYS = new Set(["wsToken", "apiKey", "orbToken", "token", "ingressToken", "authorization", "Authorization", "device_code", "access_token", "refresh_token", "password", "p256dh", "auth"]);
export function redact(value: unknown): unknown {
	const text = JSON.stringify(value, (k, v) => (SECRET_KEYS.has(k) && typeof v === "string" ? "<redacted>" : v));
	if (text === undefined) return value;
	return JSON.parse(
		text
			.split(PAT).join("<redacted-apikey>")
			.split(RIVET_PK).join("<rivet-pk>")
			.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<redacted-jwt>")
			.replace(/eyJ[\w%-]{20,}/g, "<redacted-jwt>")
			.replace(/sgamp_[\w-]+/g, "<redacted-apikey>")
			.replace(/([?&](?:token|code|ticket|login|auth|sig|signature|x-goog-signature|x-goog-credential|upload_id)[\w-]*=)[^&"\s\\]+/gi, "$1<redacted>"),
	);
}

export class Capture {
	readonly file: string;
	line = 0;
	constructor(name: string, dir = join(import.meta.dir, "captures")) {
		mkdirSync(dir, { recursive: true });
		this.file = join(dir, `${name}.jsonl`);
		writeFileSync(this.file, "");
	}
	log(ch: string, dir: "send" | "recv" | "note", data: unknown): number {
		this.line++;
		const row = JSON.stringify({ n: this.line, t: new Date().toISOString(), ch, dir, data: redact(data) });
		if (/sgamp_|eyJ|pk_/.test(row)) throw new Error(`capture line ${this.line} still holds a secret marker`);
		appendFileSync(this.file, row + "\n");
		return this.line;
	}
}

export const pick = (v: unknown, path: string): unknown => path.split(".").reduce<any>((o, k) => (o == null ? undefined : o[k]), v);

async function post(cap: Capture, ch: string, url: string, body: unknown, headers: Record<string, string> = {}) {
	cap.log(ch, "send", { url, body });
	const r = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${PAT}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
	const json = (await r.json().catch(() => null)) as any;
	const line = cap.log(ch, "recv", { status: r.status, body: json });
	return { status: r.status, body: json, line };
}

export const internal = (cap: Capture, method: string, params: unknown) => post(cap, `internal.${method}`, `${AMP}/api/internal?${method}`, { method, params });
export const threadCredentials = async (cap: Capture, body: Record<string, unknown>) => (await post(cap, "thread-actors", `${AMP}/api/thread-actors`, { usesThreadActors: true, ...body })).body as { threadId: string; wsToken: string };

function gatewayURL(actor: string, path: string, key: string) {
	const q = new URLSearchParams({ "rvt-namespace": "default", "rvt-method": "get", "rvt-key": key, "rvt-token": RIVET_PK, "rvt-skip-ready-wait": "true" });
	return `${AMP}/actors/gateway/${actor}${path}?${q}`;
}
const rivetProtocols = (encoding: string, params: unknown) => ["rivet", `rivet_encoding.${encoding}`, "rivet_skip_ready_wait", `rivet_conn_params.${encodeURIComponent(JSON.stringify(params))}`];

const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const messageId = () => "M-" + Array.from(crypto.getRandomValues(new Uint8Array(22)), (b) => B62[b % 62]).join("");

export type Notification = { method: string; params: any; at: number; line: number };

export class ThreadSocket {
	ws!: WebSocket;
	notifications: Notification[] = [];
	closed: { code: number; reason: string } | null = null;
	private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void; method: string }>();
	private n = 0;
	constructor(readonly cap: Capture, readonly threadId: string, readonly ch: string) {}

	async open() {
		const { wsToken } = await threadCredentials(this.cap, { threadId: this.threadId });
		const params = { wsToken, clientApplication: { type: "cli", name: "amp-mcp-w5-spike", version: "0.0.1" }, interactiveClient: true, transport: "json-rpc" };
		this.cap.log(this.ch, "note", { open: "threadActor /websocket/", protocols: rivetProtocols("bare", params) });
		this.ws = new WebSocket(gatewayURL("threadActor", "/websocket/", this.threadId), rivetProtocols("bare", params));
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		// The actor closes a silent client after ~150 s with 4000 "Client liveness timeout"; the CLI sends text "ping".
		let pinger: ReturnType<typeof setInterval> | undefined;
		this.ws.onopen = () => {
			this.cap.log(this.ch, "note", { opened: true, protocol: this.ws.protocol });
			pinger = setInterval(() => this.ws.readyState === 1 && this.ws.send("ping"), 10_000);
			resolve();
		};
		this.ws.addEventListener("close", () => clearInterval(pinger));
		this.ws.onerror = (e) => { this.cap.log(this.ch, "note", { error: String(e) }); reject(new Error("ws error")); };
		this.ws.onclose = (e) => {
			this.closed = { code: e.code, reason: e.reason };
			this.cap.log(this.ch, "note", { closed: this.closed });
			for (const p of this.pending.values()) p.reject(new Error(`socket closed ${e.code}`));
			this.pending.clear();
		};
		this.ws.onmessage = (e) => {
			if (typeof e.data !== "string" || e.data === "pong") return;
			for (const m of [JSON.parse(e.data)].flat()) {
				const line = this.cap.log(this.ch, "recv", m);
				if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
					const p = this.pending.get(m.id);
					if (!p) continue;
					this.pending.delete(m.id);
					m.error ? p.reject(Object.assign(new Error(`${p.method}: ${m.error.message}`), { rpc: m.error, line })) : p.resolve(m.result);
				} else if (m.method || m.type) {
					this.notifications.push({ method: m.method ?? m.type, params: m.params ?? m, at: Date.now(), line });
				}
			}
		};
		return promise;
	}

	notify(method: string, params: unknown) {
		const frame = { jsonrpc: "2.0", method, params };
		this.cap.log(this.ch, "send", frame);
		this.ws.send(JSON.stringify(frame));
	}

	request(method: string, params: unknown): Promise<unknown> {
		const id = `thread-client-${Date.now()}-${this.n++}`;
		const frame = { jsonrpc: "2.0", id, method, params };
		this.cap.log(this.ch, "send", frame);
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		this.pending.set(id, { resolve, reject, method });
		this.ws.send(JSON.stringify(frame));
		return promise;
	}

	async waitFor(pred: (n: Notification) => boolean, ms: number, what: string, from = 0): Promise<Notification> {
		for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(200)) {
			const hit = this.notifications.slice(from).find(pred);
			if (hit) return hit;
		}
		throw new Error(`timed out waiting for ${what}`);
	}

	close() { this.ws.close(1000, "w5 done"); }
}

export type UserEvent = { name: string; args: any; at: number; line: number };
export async function connectUserActor(cap: Capture) {
	const creds = (await post(cap, "user-actor-credentials", `${AMP}/api/user-actor-credentials`, { capability: "read" })).body as { userId: string; wsToken: string };
	const ws = new WebSocket(gatewayURL("userActor", "/connect", creds.userId), rivetProtocols("json", { type: "user", wsToken: creds.wsToken }));
	const events: UserEvent[] = [];
	await new Promise<void>((resolve, reject) => {
		ws.onopen = () => {
			cap.log("user", "note", { opened: true });
			ws.send(JSON.stringify({ body: { tag: "SubscriptionRequest", val: { eventName: "threadStatusUpdated", subscribe: true } } }));
			resolve();
		};
		ws.onerror = () => reject(new Error("user actor ws error"));
	});
	ws.onmessage = (e) => {
		const msg = JSON.parse(typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer));
		if (pick(msg, "body.tag") !== "Event") return;
		const line = cap.log("user", "recv", msg);
		events.push({ name: String(pick(msg, "body.val.name")), args: pick(msg, "body.val.args"), at: Date.now(), line });
	};
	return { events, close: () => ws.close(1000, "done") };
}
