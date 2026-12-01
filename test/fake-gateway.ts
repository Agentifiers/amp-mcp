// A programmable fake of Amp's HTTP API and Rivet gateway for tests.
//
// It replaces global fetch (vi.spyOn), which also covers Durable Objects of the main worker because the vitest
// pool runs them in the test isolate. It answers:
//   POST <AMP_URL>/api/thread-actors              → {threadId, wsToken:"ws-test", threadVersion}
//   POST <AMP_URL>/api/user-actor-credentials     → {userId:"user_test", wsToken:"ws-user"}
//   POST <AMP_URL>/api/internal?<method>          → {ok:true, result} from `internal[method](params)`
//   GET  <AMP_URL>/actors/gateway/threadActor/websocket/?rvt-key=<threadId>  (Upgrade) → a fake thread socket
//   GET  <AMP_URL>/actors/gateway/userActor/connect?rvt-key=<userId>        (Upgrade) → a fake user socket
//   anything matched by `routes` (helpers.ts AmpRoute), else the test fails with "unmocked fetch".
//
// I/O rule: the server end of each socket belongs to the Durable Object that opened it. Script handlers run
// inside that DO (they are called from the socket's message events), so they can send directly. Calls from
// the test body (e.g. `gw.userSockets()[0].event(...)` while a wait() is in flight) are queued and flushed by
// a timer running in the DO's context, so they are safe too.
//
// Usage:
//   const gw = fakeGateway({ thread: threadActor({ burst: [...], onRequest: { client_git_command: (p, s) => {...} } }) });
//   try { await stub.state(id); expect(gw.threadSockets()[0].clientFrames()[0].method).toBe("client_resume"); await gw.expectAllClosed(); }
//   finally { gw.restore(); }
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { decodeRelayFrame, encodeRelayFrame, type RelayFrame } from "../src/rivet";
import type { AmpRoute } from "./helpers";

/** One frame the client sent. Text frames are parsed when they are JSON. */
export type ClientFrame = { text?: string; json?: any; relay?: RelayFrame; bytes?: Uint8Array };

export type FakeSocket = {
	readonly actor: "thread" | "user";
	/** `rvt-key`: the threadId or userId. */
	readonly key: string;
	readonly url: URL;
	readonly protocols: string[];
	/** Decoded `rivet_conn_params.*` subprotocol. */
	readonly connParams: any;
	/** Every client frame, in order. */
	readonly frames: ClientFrame[];
	/** Parsed JSON client frames only. */
	clientFrames(): any[];
	/** Close code/reason the client used, or null while open. */
	closedBy: { code: number; reason: string } | null;
	/** Sends a raw frame (string as is, object as JSON, Uint8Array as binary). Safe from any context. */
	send(frame: string | object | Uint8Array): void;
	/** Runs `fn` in the socket's context after `ms`. */
	later(ms: number, fn: () => void): void;
	/** Closes from the server side. */
	close(code?: number, reason?: string): void;
	// Thread actor helpers.
	/** A JSON-RPC response. */
	respond(id: string | number, result: unknown): void;
	/** A JSON-RPC error response. */
	error(id: string | number, code: number, message: string): void;
	/** An event as a JSON-RPC notification, or as a bare `{type,...}` frame with `{bare:true}`. */
	notify(type: string, body: Record<string, unknown>, opts?: { bare?: boolean }): void;
	/** `plugin_message{message{type:"event", event, data}}`. */
	plugin(event: string, data: unknown, opts?: { bare?: boolean }): void;
	/** A relay frame from the executor (kind 2). `payload` string is UTF-8 encoded. */
	relay(channelId: string, payload: Uint8Array | string, binary: boolean): void;
	// User actor helpers.
	/** `{body:{tag:"Event", val:{name, args:[arg]}}}`. */
	event(name: string, arg: unknown): void;
	/** `{body:{tag:"ActionResponse", val:{id:["$BigInt", id], output}}}`. */
	actionResponse(id: number, output: unknown): void;
};

export type SocketHandler = (sock: FakeSocket, frame: ClientFrame) => void;

export type GatewayOptions = {
	/** `threadVersion` in every thread grant. Default 7. */
	threadVersion?: number;
	/** Called for every frame a thread socket client sends. Default: `threadActor({})`. */
	thread?: SocketHandler;
	/** Called for every frame a user socket client sends. Default: `userActor({})`. */
	user?: SocketHandler;
	/** Internal RPC handlers by method. */
	internal?: Record<string, (params: any) => unknown>;
	/** Extra routes, tried before the built-in ones. */
	routes?: AmpRoute[];
};

export type FakeGateway = {
	/** Every HTTP request (sockets included), with parsed JSON bodies. */
	calls: { url: string; method: string; headers: Headers; body: any }[];
	sockets: FakeSocket[];
	threadSockets(threadId?: string): FakeSocket[];
	userSockets(): FakeSocket[];
	/** Waits (≤ ms) until every socket was closed by the client, then throws listing the ones still open. */
	expectAllClosed(ms?: number): Promise<void>;
	/** Waits (≤ ms) until `pred()` holds; throws `what` on timeout. */
	until(pred: () => boolean, what: string, ms?: number): Promise<void>;
	restore(): void;
};

const enc = new TextEncoder();

export function fakeGateway(opts: GatewayOptions = {}): FakeGateway {
	const version = opts.threadVersion ?? 7;
	const threadHandler = opts.thread ?? threadActor({});
	const userHandler = opts.user ?? userActor({});
	const calls: FakeGateway["calls"] = [];
	const sockets: FakeSocket[] = [];

	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
		const req = new Request(input, init);
		const raw = req.headers.get("upgrade") ? "" : await req.clone().text();
		let body: any = raw;
		try {
			body = JSON.parse(raw);
		} catch {}
		calls.push({ url: req.url, method: req.method, headers: req.headers, body });
		for (const r of opts.routes ?? []) {
			const res = await r(req, body);
			if (res) return res;
		}
		const url = new URL(req.url);
		if (req.url.startsWith(env.AMP_URL)) {
			if (url.pathname === "/api/thread-actors") return Response.json({ threadId: body.threadId ?? "T-new", wsToken: "ws-test", threadVersion: version, capability: "write" }, { status: 201 });
			if (url.pathname === "/api/user-actor-credentials") return Response.json({ userId: "user_test", wsToken: "ws-user", poolName: "test" }, { status: 201 });
			if (url.pathname === "/api/internal") {
				const h = opts.internal?.[body.method];
				if (!h) return Response.json({ ok: false, error: { code: "not-mocked", message: body.method } }, { status: 400 });
				return Response.json({ ok: true, result: h(body.params) });
			}
			const actor = url.pathname.startsWith("/actors/gateway/threadActor/websocket/") ? "thread" : url.pathname.startsWith("/actors/gateway/userActor/connect") ? "user" : undefined;
			if (actor && req.headers.get("upgrade") === "websocket") return openFake(actor, url, req.headers.get("sec-websocket-protocol") ?? "", actor === "thread" ? threadHandler : userHandler, sockets);
		}
		throw new Error(`unmocked fetch ${req.method} ${req.url}`);
	});

	const until = async (pred: () => boolean, what: string, ms = 2000) => {
		for (const end = Date.now() + ms; !pred(); await new Promise((r) => setTimeout(r, 5))) {
			if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		}
	};

	return {
		calls,
		sockets,
		threadSockets: (threadId) => sockets.filter((s) => s.actor === "thread" && (threadId === undefined || s.key === threadId)),
		userSockets: () => sockets.filter((s) => s.actor === "user"),
		until,
		async expectAllClosed(ms = 1000) {
			await until(() => sockets.every((s) => s.closedBy), "sockets to close", ms).catch(() => {
				throw new Error(`sockets still open: ${sockets.filter((s) => !s.closedBy).map((s) => `${s.actor}:${s.key}`).join(", ")}`);
			});
		},
		restore() {
			for (const s of sockets) if (!s.closedBy) s.close(1001, "test over");
			spy.mockRestore();
		},
	};
}

function openFake(actor: "thread" | "user", url: URL, protocolHeader: string, handler: SocketHandler, all: FakeSocket[]): Response {
	const pair = new WebSocketPair();
	const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
	server.accept();
	server.binaryType = "arraybuffer";
	const protocols = protocolHeader.split(",").map((p) => p.trim()).filter(Boolean);
	const paramProto = protocols.find((p) => p.startsWith("rivet_conn_params."));
	const connParams = paramProto ? JSON.parse(decodeURIComponent(paramProto.slice("rivet_conn_params.".length))) : undefined;

	// Outbox drained in the socket's own I/O context (see the header comment).
	const outbox: (() => void)[] = [];
	let serverClosed = false;
	const flush = () => {
		while (outbox.length) {
			try {
				outbox[0]!();
			} catch (e) {
				if (String(e).includes("different")) return; // wrong context; the timer will retry
				// The socket is gone; drop the frame.
			}
			outbox.shift();
		}
	};
	const pump = setInterval(() => {
		flush();
		if (serverClosed && !outbox.length) clearInterval(pump);
	}, 5);
	const enqueue = (op: () => void) => {
		outbox.push(op);
		flush();
	};

	const sock: FakeSocket = {
		actor,
		key: url.searchParams.get("rvt-key") ?? "",
		url,
		protocols,
		connParams,
		frames: [],
		clientFrames: () => sock.frames.filter((f) => f.json !== undefined).map((f) => f.json),
		closedBy: null,
		send(frame) {
			const data = typeof frame === "string" || frame instanceof Uint8Array ? frame : JSON.stringify(frame);
			enqueue(() => {
				if (!serverClosed) server.send(data);
			});
		},
		later(ms, fn) {
			enqueue(() => {
				setTimeout(fn, ms);
			});
		},
		close(code = 1000, reason = "") {
			enqueue(() => {
				if (serverClosed) return;
				server.close(code, reason);
				serverClosed = true;
			});
		},
		respond: (id, result) => sock.send({ jsonrpc: "2.0", id, result }),
		error: (id, code, message) => sock.send({ jsonrpc: "2.0", id, error: { code, message } }),
		notify: (type, body, o) => sock.send(o?.bare ? { type, ...body } : { jsonrpc: "2.0", method: type, params: body }),
		plugin: (event, data, o) => sock.notify("plugin_message", { message: { type: "event", event, data } }, o),
		relay(channelId, payload, binary) {
			const bytes = typeof payload === "string" ? enc.encode(payload) : payload;
			const frame = encodeRelayFrame(channelId, bytes, binary);
			frame[2] = 2; // from the executor
			sock.send(frame);
		},
		event: (name, arg) => sock.send({ body: { tag: "Event", val: { name, args: [arg] } } }),
		actionResponse: (id, output) => sock.send({ body: { tag: "ActionResponse", val: { id: ["$BigInt", String(id)], output } } }),
	};
	all.push(sock);

	server.addEventListener("message", (e) => {
		let frame: ClientFrame;
		if (typeof e.data === "string") {
			frame = { text: e.data };
			try {
				frame.json = JSON.parse(e.data);
			} catch {}
		} else {
			const bytes = new Uint8Array(e.data as ArrayBuffer);
			frame = { bytes, relay: decodeRelayFrame(bytes) ?? undefined };
		}
		sock.frames.push(frame);
		handler(sock, frame);
	});
	server.addEventListener("close", (e) => {
		sock.closedBy = { code: e.code, reason: e.reason };
		if (!serverClosed) {
			serverClosed = true;
			try {
				server.close(e.code === 1005 ? 1000 : e.code, "bye");
			} catch {}
		}
	});
	return new Response(null, { status: 101, webSocket: client, headers: { "sec-websocket-protocol": "rivet" } });
}

// ---- Scripted actors ------------------------------------------------------------------------------------------

export type ThreadScript = {
	/** The first `observers` notification. Default `{count:1, observers:[], hasExecutor:true}`. */
	observers?: Record<string, unknown>;
	/** Sent after pong and observers, before the resume response. Objects go out as JSON as is. */
	burst?: (object | string)[];
	/**
	 * JSON-RPC request handlers. Return a value to answer `{result:value}`; return undefined to answer `{ok:true}`;
	 * return `NO_RESPONSE` to answer nothing (the handler may answer later with `sock.respond`); throw
	 * `{code, message}` to answer with a JSON-RPC error.
	 */
	onRequest?: Record<string, (params: any, sock: FakeSocket, id: string) => unknown>;
	/** Notification handlers (no id), such as `executor_plugin_message` or `client_executor_relay_data`. */
	onNotify?: Record<string, (params: any, sock: FakeSocket) => void>;
	/** Binary relay frames from the client. */
	onRelay?: (frame: RelayFrame, sock: FakeSocket) => void;
};

export const NO_RESPONSE = Symbol("no response");

/** A thread actor: answers client_resume with pong, observers, the burst, then the resume response (transport.md). */
export function threadActor(script: ThreadScript): SocketHandler {
	return (sock, frame) => {
		if (frame.relay) return script.onRelay?.(frame.relay, sock);
		const m = frame.json;
		if (!m || typeof m.method !== "string") return;
		if (m.id === undefined) return script.onNotify?.[m.method]?.(m.params, sock);
		if (m.method === "client_resume" && !script.onRequest?.client_resume) {
			sock.send("pong");
			sock.notify("observers", script.observers ?? { count: 1, observers: [], hasExecutor: true });
			for (const f of script.burst ?? []) sock.send(f);
			sock.respond(m.id, { replayMessageCount: 0, storedEventCount: 0, replayThroughSeq: m.params?.version ?? 0 });
			return;
		}
		const h = script.onRequest?.[m.method];
		try {
			const out = h ? h(m.params, sock, m.id) : undefined;
			if (out === NO_RESPONSE) return;
			sock.respond(m.id, out === undefined ? { ok: true } : out);
		} catch (e: any) {
			sock.error(m.id, e?.code ?? -32603, e?.message ?? String(e));
		}
	};
}

export type UserScript = {
	/** `getRecentThreads` output (a function sees the args, e.g. `{limit}`). Default []. */
	recent?: unknown[] | ((args: any) => unknown[]);
	/** Other actions by name. */
	actions?: Record<string, (args: any[], sock: FakeSocket) => unknown>;
};

/** A user actor: answers ActionRequests; subscriptions are recorded in `frames` only. */
export function userActor(script: UserScript): SocketHandler {
	return (sock, frame) => {
		const b = frame.json?.body;
		if (b?.tag !== "ActionRequest") return;
		const { id, name, args } = b.val;
		const out =
			name === "getRecentThreads" && !script.actions?.getRecentThreads
				? typeof script.recent === "function"
					? script.recent(args?.[0])
					: (script.recent ?? [])
				: script.actions?.[name]?.(args, sock);
		sock.actionResponse(id, out);
	};
}

/** Standard pieces of a connect burst, for building `burst` lists. */
export const burst = {
	title: (title: string, bare = true) => (bare ? { type: "thread_title", title, source: "generated" } : { jsonrpc: "2.0", method: "thread_title", params: { title, source: "generated" } }),
	agentState: (state: string, bare = true) => (bare ? { type: "agent_state", state } : { jsonrpc: "2.0", method: "agent_state", params: { state } }),
	snapshot: (requests: unknown[], bare = true) => {
		const message = { type: "event", event: "plugin.ui.snapshot", data: { requests } };
		return bare ? { type: "plugin_message", message } : { jsonrpc: "2.0", method: "plugin_message", params: { message } };
	},
};

/** A plugin UI request in the W5/W7 capture shape. */
export function uiRequest(o: { requestId: string; method?: string; title?: string; options?: string[]; message?: string; requester?: string; toolUseId?: string; status?: string }) {
	return {
		requestId: o.requestId,
		method: o.method ?? "ui.select",
		params: { options: { title: o.title ?? "Approval Required", ...(o.options ? { options: o.options } : {}), ...(o.message ? { message: o.message } : {}), requireHuman: true } },
		invocation: { kind: "tool", id: o.toolUseId ?? "TU-1" },
		target: { kind: "interactive" },
		requester: o.requester ?? "executor-plugin",
		status: o.status ?? "pending",
		createdAt: "Tue, 01 Dec 2026 05:54:52 GMT",
	};
}

/**
 * Calls a DO method expected to throw and returns the Error. A rejected `stub.method()` call is reported by the
 * vitest pool as an unhandled rejection even when awaited, so this runs the call inside the DO instead.
 */
/** `runInDurableObject` without its generic overloads, which exceed the checker's instantiation depth for these DOs. */
export const inDurableObject = runInDurableObject as unknown as <R>(stub: object, fn: (instance: any) => R | Promise<R>) => Promise<R>;

export async function rejection(stub: object, call: (instance: any) => Promise<unknown>): Promise<Error> {
	try {
		await inDurableObject(stub, call);
	} catch (e) {
		return e as Error;
	}
	throw new Error("expected the call to throw, but it resolved");
}

export const APPROVAL_OPTIONS = ["Allow Once", "Reject with feedback", "Allow All for This Session", "Allow All for Every Session"];
