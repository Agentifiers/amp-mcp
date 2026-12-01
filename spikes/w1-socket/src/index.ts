import { DurableObject } from "cloudflare:workers";
import { b64u, decryptPush, generatePushKeys, unb64u } from "./webpush";

// W1: can a Cloudflare Durable Object open Amp's Rivet actor sockets as a client?
//
// Read-only. The probe resumes an existing thread at its current version, so the actor
// replays no history and no turn starts. It sends nothing else.
//
// GET /w1?thread=<T-…>&via=ctor|fetch&hold=<seconds>   thread actor socket
// GET /w1u?via=ctor|fetch&hold=<seconds>                user actor socket
// Both need `Authorization: Bearer <SPIKE_TOKEN>`.

export interface Env {
	PROBE: DurableObjectNamespace<Probe>;
	AMP_URL: string;
	AMP_PAT: string;
	RIVET_PK: string;
	SPIKE_TOKEN: string;
}

type Via = "ctor" | "fetch";
type Frame = { ms: number; dir: "recv" | "send" | "note"; kind: string; summary: unknown };

// Amp's VAPID public key, observed in amp-android S11b-4.
const AMP_VAPID_KEY = "BA0BielWB9tDSsedAEuBPujSJr580MjArIQjpyjy_AsPcWQDMBhUCbZMvEjVTs9xoUul8FnE4HFQl3hIW_z9tBM";

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		// W3: the push route is public, guarded by the unguessable capability in its path.
		if (url.pathname.startsWith("/push/") && request.method === "POST") return env.PROBE.get(env.PROBE.idFromName("push")).fetch(request);
		if (!(await bearerMatches(request, env.SPIKE_TOKEN))) return new Response(null, { status: 401 });
		if (url.pathname.startsWith("/w3/")) return env.PROBE.get(env.PROBE.idFromName("push")).fetch(request);
		if (url.pathname !== "/w1" && url.pathname !== "/w1u" && url.pathname !== "/w2") return new Response("not found", { status: 404 });
		// One DO per run, so each run starts with a cold object like a real ThreadSession.
		const stub = env.PROBE.get(env.PROBE.newUniqueId());
		return stub.fetch(request);
	},
};

export class Probe extends DurableObject<Env> {

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.startsWith("/push/")) return this.receivePush(request, url);
		if (url.pathname === "/w3/subscription") return this.newSubscription(url);
		if (url.pathname === "/w3/vector") return Response.json(await rfc8291Vector());
		if (url.pathname === "/w3/results") return Response.json(redact(this.ctx.storage.kv.get("pushes") ?? [], this.env));
		if (url.pathname === "/w3/hits") return Response.json(this.ctx.storage.kv.get("hits") ?? []);
		const via = (url.searchParams.get("via") ?? "ctor") as Via;
		const hold = Math.min(Number(url.searchParams.get("hold") ?? "0"), 120);
		const report =
			url.pathname === "/w2"
				? await this.terminal(url.searchParams.get("thread"), url.searchParams.get("session") ?? "w2-spike")
				: url.pathname === "/w1u"
					? await this.userActor(via, hold)
					: await this.threadActor(url.searchParams.get("thread"), via, hold);
		return Response.json(redact(report, this.env), { headers: { "cache-control": "no-store" } });
	}

	async threadActor(threadParam: string | null, via: Via, hold: number) {
		const t0 = Date.now();
		const frames: Frame[] = [];
		const note = (kind: string, summary: unknown) => frames.push({ ms: Date.now() - t0, dir: "note", kind, summary });

		const threadId = threadParam ?? (await this.latestThreadId());
		const grant = await this.amp("/api/thread-actors", { usesThreadActors: true, threadId });
		if (!grant.ok) return { verdict: "FAIL", stage: "thread-actors", status: grant.status, body: grant.body };
		const { wsToken, threadVersion, capability, poolName } = grant.body as { wsToken: string; threadVersion: number; capability: string; poolName: string };
		note("grant", { threadVersion, capability, poolName });

		const protocols = rivetProtocols("bare", { wsToken, transport: "json-rpc" });
		const opened = await openSocket(this.gateway("threadActor", "/websocket/", threadId), protocols, via);
		if ("error" in opened) return { verdict: "FAIL", stage: "open", via, ...opened, frames };
		const ws = opened.ws;
		note("open", { via, protocol: opened.protocol, status: opened.status });

		const resumeId = `thread-client-${Date.now()}-0`;
		const done = collect(ws, t0, frames, (msg) => isObj(msg) && msg.id === resumeId && ("result" in msg || "error" in msg));
		const resume = { jsonrpc: "2.0", id: resumeId, method: "client_resume", params: { version: rivetNumber(threadVersion) } };
		ws.send(JSON.stringify(resume).replace(/"version":"(\d+\.0)"/, '"version":$1'));
		frames.push({ ms: Date.now() - t0, dir: "send", kind: "client_resume", summary: { version: threadVersion } });

		const resumed = await race(done, 20_000);
		const held = hold > 0 ? await holdOpen(ws, t0, frames, hold) : undefined;
		const closed = closeSocket(ws);

		const response = resumed === "timeout" || !isObj(resumed) ? undefined : resumed;
		return {
			verdict: response && "result" in response ? "PASS" : "FAIL",
			via,
			threadId,
			negotiatedProtocol: opened.protocol,
			resumeResponse: response,
			resumeMs: frames.find((f) => f.kind === "response")?.ms,
			typeCounts: counts(frames.filter((f) => f.dir === "recv").map((f) => f.kind)),
			held,
			closed,
			frames,
		};
	}

	// W3: one subscription at a time. New keys and a new capability replace the old ones.
	async newSubscription(url: URL) {
		const keys = await generatePushKeys();
		const capability = b64u(crypto.getRandomValues(new Uint8Array(32)));
		this.ctx.storage.kv.put("sub", { capability, private: b64u(keys.private), public: b64u(keys.public), auth: b64u(keys.auth) });
		this.ctx.storage.kv.put("pushes", []);
		const endpoint = `${url.origin}/push/${capability}`;
		// The response leaves the private key behind; only the endpoint and public half go to Amp.
		return Response.json({ endpoint, keys: { p256dh: b64u(keys.public), auth: b64u(keys.auth) } });
	}

	async receivePush(request: Request, url: URL) {
		const sub = this.ctx.storage.kv.get("sub") as { capability: string; private: string; public: string; auth: string } | undefined;
		const capability = url.pathname.slice("/push/".length);
		const hits = (this.ctx.storage.kv.get("hits") as unknown[] | undefined) ?? [];
		hits.push({ at: new Date().toISOString(), known: !!sub && (await constantTimeEqual(capability, sub.capability)), ua: request.headers.get("user-agent") });
		this.ctx.storage.kv.put("hits", hits);
		if (!sub || !(await constantTimeEqual(capability, sub.capability))) return new Response(null, { status: 410 });
		const body = new Uint8Array(await request.arrayBuffer());
		const headers = Object.fromEntries(["content-encoding", "content-type", "ttl", "urgency", "topic", "user-agent"].map((h) => [h, request.headers.get(h)]));
		const vapid = await checkVapid(request.headers.get("authorization"), url.origin);
		let result: unknown;
		try {
			const out = await decryptPush(body, { private: unb64u(sub.private), public: unb64u(sub.public), auth: unb64u(sub.auth) });
			let payload: unknown = out.plaintext;
			try { payload = JSON.parse(out.plaintext); } catch {}
			result = { ok: true, recordSize: out.recordSize, payload };
		} catch (e) {
			result = { ok: false, error: String(e) };
		}
		const pushes = (this.ctx.storage.kv.get("pushes") as unknown[] | undefined) ?? [];
		pushes.push({ at: new Date().toISOString(), bodyBytes: body.length, headers, vapid, result });
		this.ctx.storage.kv.put("pushes", pushes);
		return new Response(null, { status: 201 });
	}

	// W2: amp-terminal-v1 over the thread socket's relay, as amp-android S8 did from Bun.
	// The first control message goes as JSON client_executor_relay_data; after the actor's
	// first binary relay frame, everything goes as binary relay frames (transport.md, Relay).
	async terminal(threadParam: string | null, sessionKey: string) {
		const t0 = Date.now();
		const frames: Frame[] = [];
		const threadId = threadParam ?? (await this.latestThreadId());
		const grant = await this.amp("/api/thread-actors", { usesThreadActors: true, threadId });
		if (!grant.ok) return { verdict: "FAIL", stage: "thread-actors", status: grant.status, body: grant.body };
		const { wsToken, threadVersion } = grant.body as { wsToken: string; threadVersion: number };

		const opened = await openSocket(this.gateway("threadActor", "/websocket/", threadId), rivetProtocols("bare", { wsToken, transport: "json-rpc" }), "ctor");
		if ("error" in opened) return { verdict: "FAIL", stage: "open", ...opened };
		const ws = opened.ws;
		ws.binaryType = "arraybuffer";

		const channelId = `relay-${crypto.randomUUID()}`;
		const enc = new TextEncoder();
		const dec = new TextDecoder();
		let actorSendsBinary = false;
		let ptyBytes = 0;
		let ptyFrames = 0;
		let maxFrame = 0;
		let output = "";
		const controls: { ms: number; via: string; msg: unknown }[] = [];
		let observers: unknown;
		let relayExit: unknown;
		let resumed = false;
		const resumeId = `thread-client-${Date.now()}-0`;

		const onPayload = (payload: Uint8Array, binary: boolean, via: string) => {
			if (binary) {
				ptyBytes += payload.length;
				ptyFrames++;
				maxFrame = Math.max(maxFrame, payload.length);
				output += dec.decode(payload, { stream: true });
				return;
			}
			const msg = JSON.parse(dec.decode(payload));
			controls.push({ ms: Date.now() - t0, via, msg });
		};
		ws.addEventListener("message", (e) => {
			const data = e.data as string | ArrayBuffer;
			if (typeof data !== "string") {
				const f = decodeRelayFrame(new Uint8Array(data));
				if (!f || f.channelId !== channelId) return;
				actorSendsBinary = true;
				onPayload(f.payload, f.binary, "binary-frame");
				return;
			}
			const c = classify(data);
			frames.push({ ms: Date.now() - t0, dir: "recv", kind: c.kind, summary: c.summary });
			const m = c.msg as { id?: string; method?: string; params?: Record<string, unknown> } | undefined;
			if (m?.id === resumeId) resumed = true;
			if (m?.method === "observers") observers = m.params;
			if (m?.params?.channelId !== channelId) return;
			if (m.method === "client_executor_relay_output") {
				const bytes = Uint8Array.from(atob(String(m.params.dataBase64)), (ch) => ch.charCodeAt(0));
				onPayload(bytes, m.params.binary === true, "json-output");
			}
			if (m.method === "client_executor_relay_exit") relayExit = { ms: Date.now() - t0, ...m.params };
		});

		const sent: { ms: number; as: "json" | "binary"; what: string }[] = [];
		const relaySend = (payload: Uint8Array, binary: boolean, what: string) => {
			if (actorSendsBinary) ws.send(encodeRelayFrame(1, channelId, payload, binary));
			else ws.send(JSON.stringify({ jsonrpc: "2.0", method: "client_executor_relay_data", params: { channelId, dataBase64: btoa(String.fromCharCode(...payload)), binary } }));
			sent.push({ ms: Date.now() - t0, as: actorSendsBinary ? "binary" : "json", what });
		};
		const waitFor = async (pred: () => boolean, ms: number) => {
			const end = Date.now() + ms;
			while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
			return pred();
		};

		ws.send(JSON.stringify({ jsonrpc: "2.0", id: resumeId, method: "client_resume", params: { version: threadVersion } }));
		await waitFor(() => resumed, 15_000);
		const executor = observers as { hasExecutor?: boolean; executorType?: string; directTerminalAvailable?: boolean } | undefined;

		ws.send(JSON.stringify({ jsonrpc: "2.0", method: "client_executor_relay_open", params: { channelId, service: "amp-terminal-v1", binaryFrames: true } }));
		relaySend(enc.encode(JSON.stringify({ type: "open", cols: 120, rows: 40, sessionKey })), false, "open");
		const ready = await waitFor(() => controls.some((c) => (c.msg as { type?: string }).type === "ready") || relayExit !== undefined, 10_000);
		const readyMs = controls.find((c) => (c.msg as { type?: string }).type === "ready")?.ms;
		relaySend(enc.encode(JSON.stringify({ type: "resize", cols: 120, rows: 40 })), false, "resize");
		await new Promise((r) => setTimeout(r, 400));

		// The sentinels are computed by the shell, so the echoed input line never matches them.
		// The UTF-8 line checks multibyte input and output; the hash checks a 108,894-byte stream.
		const command = "printf 'W2-%s-START\\n' $((40+2)); printf 'utf8: %s\\n' 'héllo ✓ 日本'; seq 1 20000 | sha256sum; seq 1 3000; printf 'W2-%s-END\\n' $((40+2))\r";
		relaySend(enc.encode(command), true, "command");
		const finished = await waitFor(() => output.includes("W2-42-END"), 20_000);
		const outputAtEnd = output;

		relaySend(enc.encode("exit\r"), true, "exit");
		await waitFor(() => relayExit !== undefined || controls.some((c) => (c.msg as { type?: string }).type === "exit"), 8_000);
		ws.send(JSON.stringify({ jsonrpc: "2.0", method: "client_executor_relay_close", params: { channelId } }));
		await new Promise((r) => setTimeout(r, 300));
		try { ws.close(1000, "w2 done"); } catch {}

		const plain = stripAnsi(outputAtEnd);
		const hash = plain.match(/\b([0-9a-f]{64})\s+-/)?.[1];
		return {
			verdict: ready && finished ? "PASS" : "FAIL",
			threadId,
			executor: executor && { hasExecutor: executor.hasExecutor, executorType: executor.executorType, directTerminalAvailable: executor.directTerminalAvailable },
			readyMs,
			actorSendsBinary,
			sent,
			controls,
			relayExit,
			pty: { bytes: ptyBytes, frames: ptyFrames, maxFrame },
			checks: {
				startSentinel: plain.includes("W2-42-START"),
				endSentinel: plain.includes("W2-42-END"),
				utf8Roundtrip: plain.includes("utf8: héllo ✓ 日本"),
				seqHash: hash ?? null,
				replacementChars: (outputAtEnd.match(/\uFFFD/g) ?? []).length,
			},
			tail: plain.split(/\r?\n/).filter((l) => l.trim()).slice(-8),
			frameKinds: counts(frames.map((f) => f.kind)),
		};
	}

	async userActor(via: Via, hold: number) {
		const t0 = Date.now();
		const frames: Frame[] = [];
		const creds = await this.amp("/api/user-actor-credentials", { capability: "read" });
		if (!creds.ok) return { verdict: "FAIL", stage: "user-actor-credentials", status: creds.status, body: creds.body };
		const { userId, wsToken } = creds.body as { userId: string; wsToken: string };

		const protocols = rivetProtocols("json", { type: "user", wsToken });
		const opened = await openSocket(this.gateway("userActor", "/connect", userId), protocols, via);
		if ("error" in opened) return { verdict: "FAIL", stage: "open", via, ...opened };
		const ws = opened.ws;

		const done = collect(ws, t0, frames, (msg) => isObj(msg) && isObj(msg.body) && msg.body.tag === "ActionResponse");
		for (const eventName of ["threadStatusUpdated", "feedItemUpdated", "resourceRevisionUpdated"]) {
			ws.send(JSON.stringify({ body: { tag: "SubscriptionRequest", val: { eventName, subscribe: true } } }));
		}
		ws.send(JSON.stringify({ body: { tag: "ActionRequest", val: { id: 1, name: "getRecentThreads", args: [{ limit: 3 }] } } }));
		frames.push({ ms: Date.now() - t0, dir: "send", kind: "ActionRequest", summary: { name: "getRecentThreads" } });

		const answered = await race(done, 20_000);
		const held = hold > 0 ? await holdOpen(ws, t0, frames, hold) : undefined;
		const closed = closeSocket(ws);
		const output = answered === "timeout" ? undefined : (answered as { body: { val: { output: unknown } } }).body.val.output;
		return {
			verdict: Array.isArray(output) || isObj(output) ? "PASS" : "FAIL",
			via,
			negotiatedProtocol: opened.protocol,
			recentThreads: Array.isArray(output) ? output.map((t) => ({ state: t.state, executorConnected: t.executorConnected })) : output,
			typeCounts: counts(frames.filter((f) => f.dir === "recv").map((f) => f.kind)),
			held,
			closed,
			frames,
		};
	}

	async latestThreadId(): Promise<string> {
		const r = await this.amp("/api/internal?listThreads", { method: "listThreads", params: { limit: 1 } });
		const thread = (r.body as { result?: { id: string }[] | { threads: { id: string }[] } }).result;
		const list = Array.isArray(thread) ? thread : thread?.threads;
		if (!list?.[0]) throw new Error(`listThreads returned no thread (${r.status})`);
		return list[0].id;
	}

	async amp(path: string, body: unknown) {
		const res = await fetch(`${this.env.AMP_URL}${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${this.env.AMP_PAT}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		const text = await res.text();
		let parsed: unknown = text;
		try { parsed = JSON.parse(text); } catch {}
		return { ok: res.ok, status: res.status, body: parsed };
	}

	gateway(actor: string, path: string, key: string): string {
		const q = new URLSearchParams({ "rvt-namespace": "default", "rvt-method": "get", "rvt-key": key, "rvt-token": this.env.RIVET_PK, "rvt-skip-ready-wait": "true" });
		return `${this.env.AMP_URL}/actors/gateway/${actor}${path}?${q}`;
	}
}

// Rivet subprotocols, as measured in amp-android captures/s04-live-thread.jsonl:7 and s14-user-actor.jsonl:3.
function rivetProtocols(encoding: "bare" | "json", params: unknown): string[] {
	return ["rivet", `rivet_encoding.${encoding}`, "rivet_skip_ready_wait", `rivet_conn_params.${encodeURIComponent(JSON.stringify(params))}`];
}

// Rivet JSON rejects integers at 2^32 (amp-android probe-json-int). The caller splices the literal in.
function rivetNumber(n: number): number | string {
	return n >= 2 ** 31 ? `${n}.0` : n;
}

async function openSocket(httpsUrl: string, protocols: string[], via: Via): Promise<{ ws: WebSocket; protocol: string; status?: number } | { error: string; status?: number; body?: string }> {
	try {
		if (via === "ctor") {
			const ws = new WebSocket(httpsUrl.replace(/^http/, "ws"), protocols);
			const { promise, resolve } = Promise.withResolvers<{ ws: WebSocket; protocol: string } | { error: string }>();
			ws.addEventListener("open", () => resolve({ ws, protocol: ws.protocol ?? "" }));
			ws.addEventListener("error", (e) => resolve({ error: `error event: ${(e as ErrorEvent).message ?? "unknown"}` }));
			ws.addEventListener("close", (e) => resolve({ error: `closed before open: ${e.code} ${e.reason}` }));
			return (await race(promise, 15_000)) === "timeout" ? { error: "open timed out" } : await promise;
		}
		const res = await fetch(httpsUrl, { headers: { upgrade: "websocket", "sec-websocket-protocol": protocols.join(", ") } });
		if (!res.webSocket) return { error: "no webSocket on response", status: res.status, body: (await res.text()).slice(0, 500) };
		res.webSocket.accept();
		return { ws: res.webSocket, protocol: res.headers.get("sec-websocket-protocol") ?? "", status: res.status };
	} catch (e) {
		return { error: String(e) };
	}
}

// Relay frame codec, from amp-android spikes/protocol/lib.ts:126-145.
// [0xAE, 0x01, kind (1 to executor, 2 from executor), flags (bit0 binary, bit1 fin), idLen, id…, payload…]
function encodeRelayFrame(kind: 1 | 2, channelId: string, payload: Uint8Array, binary: boolean): Uint8Array {
	const id = new TextEncoder().encode(channelId);
	const out = new Uint8Array(5 + id.length + payload.length);
	out.set([0xae, 0x01, kind, (binary ? 1 : 0) | 2, id.length]);
	out.set(id, 5);
	out.set(payload, 5 + id.length);
	return out;
}

function decodeRelayFrame(buf: Uint8Array) {
	if (buf[0] !== 0xae || buf[1] !== 0x01) return null;
	const idLen = buf[4];
	return { kind: buf[2], binary: (buf[3] & 1) === 1, fin: (buf[3] & 2) === 2, channelId: new TextDecoder().decode(buf.subarray(5, 5 + idLen)), payload: buf.subarray(5 + idLen) };
}

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;?<>=]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>78DEHM]/g, "").replace(/\r(?!\n)/g, "");
}

// Frame shapes from amp-android docs/design/transport.md, "Three inbound text frame shapes".
function classify(data: string | ArrayBuffer): { kind: string; summary: unknown; msg?: unknown } {
	if (typeof data !== "string") {
		const b = new Uint8Array(data);
		return { kind: b[0] === 0xae && b[1] === 0x01 ? "relay" : "binary", summary: { len: b.length } };
	}
	if (data === "pong") return { kind: "pong", summary: null };
	let msg: unknown;
	try { msg = JSON.parse(data); } catch { return { kind: "unparseable", summary: data.slice(0, 80) }; }
	const one = Array.isArray(msg) ? msg[0] : msg;
	if (!isObj(one)) return { kind: "unknown", summary: null, msg };
	if (one.jsonrpc && one.id !== undefined && ("result" in one || "error" in one)) return { kind: "response", summary: one.result ?? one.error, msg: one };
	if (one.jsonrpc && typeof one.method === "string") return { kind: one.method, summary: { seq: (one.params as { seq?: number })?.seq }, msg: one };
	if (typeof one.type === "string") return { kind: `bare:${one.type}`, summary: { seq: one.seq }, msg: one };
	if (isObj(one.body) && typeof one.body.tag === "string") {
		const val = one.body.val as { name?: string } | undefined;
		return { kind: one.body.tag === "Event" ? `Event:${val?.name}` : one.body.tag, summary: null, msg: one };
	}
	return { kind: "unknown", summary: Object.keys(one), msg: one };
}

function collect(ws: WebSocket, t0: number, frames: Frame[], isDone: (msg: unknown) => boolean): Promise<unknown> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	ws.addEventListener("message", (e) => {
		const c = classify(e.data as string | ArrayBuffer);
		frames.push({ ms: Date.now() - t0, dir: "recv", kind: c.kind, summary: c.summary });
		if (c.msg !== undefined && isDone(c.msg)) resolve(c.msg);
	});
	ws.addEventListener("close", (e) => {
		frames.push({ ms: Date.now() - t0, dir: "note", kind: "close", summary: { code: e.code, reason: e.reason } });
		resolve(undefined);
	});
	return promise;
}

async function holdOpen(ws: WebSocket, t0: number, frames: Frame[], seconds: number) {
	const start = Date.now();
	await new Promise((r) => setTimeout(r, seconds * 1000));
	const closedEarly = frames.find((f) => f.kind === "close" && f.ms >= start - t0);
	return { seconds, stillOpen: ws.readyState === WebSocket.OPEN, closedEarly: closedEarly?.summary };
}

function closeSocket(ws: WebSocket) {
	const was = ws.readyState;
	try { ws.close(1000, "w1 done"); } catch {}
	return { readyStateBeforeClose: was };
}

function race<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
	return Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);
}

function counts(xs: string[]) {
	const out: Record<string, number> = {};
	for (const x of xs) out[x] = (out[x] ?? 0) + 1;
	return out;
}

function isObj(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function bearerMatches(request: Request, expected: string): Promise<boolean> {
	const got = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
	return expected !== "" && constantTimeEqual(got, expected);
}

async function constantTimeEqual(got: string, expected: string): Promise<boolean> {
	const enc = new TextEncoder();
	const [a, b] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(got)), crypto.subtle.digest("SHA-256", enc.encode(expected))]);
	return crypto.subtle.timingSafeEqual(a, b);
}

// RFC 8291 Appendix A, run inside workerd, plus a tampered body and a wrong auth secret.
async function rfc8291Vector() {
	const keys = {
		private: unb64u("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"),
		public: unb64u("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
		auth: unb64u("BTBZMqHH6r4Tts7J_aSIgg"),
	};
	const body = unb64u("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
	const out = await decryptPush(body, keys);
	const tampered = body.slice();
	tampered[tampered.length - 1] ^= 1;
	const rejects = (p: Promise<unknown>) => p.then(() => false, () => true);
	return {
		vector: out.plaintext === "When I grow up, I want to be a watermelon",
		tamperedRejected: await rejects(decryptPush(tampered, keys)),
		wrongAuthRejected: await rejects(decryptPush(body, { ...keys, auth: new Uint8Array(16) })),
	};
}

// VAPID (RFC 8292) as Amp sends it: `Authorization: vapid t=<ES256 JWT>, k=<public key>`.
// Same checks as amp-android relay/src/vapid.ts: pinned key, signature, audience, expiry.
async function checkVapid(authorization: string | null, audience: string) {
	if (!authorization) return { ok: false, reason: "absent" };
	const m = /^vapid\s+(.*)$/i.exec(authorization.trim());
	if (!m) return { ok: false, reason: `scheme ${authorization.split(" ")[0]}` };
	const params = Object.fromEntries(m[1].split(",").map((p) => { const [k, ...v] = p.trim().split("="); return [k.toLowerCase(), v.join("=")]; }));
	const [h, c, s] = String(params.t ?? "").split(".");
	if (!h || !c || !s) return { ok: false, reason: "malformed jwt" };
	const header = JSON.parse(new TextDecoder().decode(unb64u(h))) as { alg?: string };
	const claims = JSON.parse(new TextDecoder().decode(unb64u(c))) as { aud?: string; exp?: number; sub?: string };
	const key = String(params.k ?? "").replace(/=+$/, "");
	const pub = await crypto.subtle.importKey("raw", unb64u(key), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
	const signed = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, unb64u(s), new TextEncoder().encode(`${h}.${c}`));
	const now = Math.floor(Date.now() / 1000);
	return {
		ok: header.alg === "ES256" && signed && key === AMP_VAPID_KEY && claims.aud === audience && (claims.exp ?? 0) > now,
		alg: header.alg,
		signatureValid: signed,
		keyIsAmps: key === AMP_VAPID_KEY,
		aud: claims.aud,
		audMatches: claims.aud === audience,
		sub: claims.sub,
		expiresInSeconds: (claims.exp ?? 0) - now,
	};
}

// Same rules as amp-android spikes/protocol/lib.ts redact().
function redact(value: unknown, env: Env): unknown {
	const secretKeys = new Set(["wsToken", "apiKey", "orbToken", "token", "ingressToken", "authorization", "access_token", "refresh_token"]);
	let text = JSON.stringify(value, (k, v) => (secretKeys.has(k) && typeof v === "string" ? "<redacted>" : v));
	for (const s of [env.AMP_PAT, env.RIVET_PK, env.SPIKE_TOKEN]) if (s) text = text.split(s).join("<redacted>");
	text = text.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<redacted-jwt>").replace(/sgamp_[\w-]+/g, "<redacted-pat>");
	return JSON.parse(text);
}
