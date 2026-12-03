// ThreadSession: one Durable Object per thread. Each public method opens the thread actor socket, resumes at the
// current version, does its work, and closes the socket before returning, so no client is connected when a turn
// ends and Ben's phone still gets its alert. The only socket that outlives a call is an interactive terminal.
import { DurableObject } from "cloudflare:workers";
import { AmpError, threadGrant } from "../amp";
import { decodeRelayFrame, encodeRelayFrame, gatewayURL, isRecord, openActorSocket, parseTextFrame, rivetJson, rivetProtocols, stripAnsi, type RelayFrame } from "../rivet";
import type { ExecOutput, FrameLogEntry, Gate, GateAnswer, RpcInput, RpcOutput, TerminalInput, TerminalOutput, ThreadSessionApi, ThreadState } from "./types";

const PING_MS = 30_000;
const RESUME_TIMEOUT_MS = 20_000;
const RPC_DEFAULT_MS = 45_000;
const RPC_MAX_MS = 120_000;
const SPAWN_DEFAULT_MS = 90_000;
const SPAWN_MAX_MS = 110_000;
const GATE_SETTLE_MS = 15_000;
const RELAY_READY_MS = 10_000;
const EXEC_MAX_MS = 300_000;
const EXEC_OUTPUT_CAP = 100_000;
const TERMINAL_IDLE_MS = 60_000;
const TERMINAL_BUFFER = 256 * 1024;
const TERMINAL_READ_MAX_MS = 20_000;
const FRAME_LOG_KEEP = 1000;
const FRAME_DATA_CAP = 16_384;

/** Event types from amp-android transport.md (event classes) and private-protocol.md (Actor to observers). */
const KNOWN_EVENTS = new Set([
	// Sequenced
	"message_added", "message_updated", "error_set", "error_cleared", "queued_message_added", "queued_message_removed", "queued_message_dequeued", "cancelled", "thread_truncated",
	// Snapshot
	"observers", "thread_title", "thread_open_state", "thread_settings", "thread_features", "queued_messages", "tool_approval_queue", "background_work", "background_subagents",
	"compacting_subagents", "environment_update", "executor_status", "executor_health", "plugin_message", "thread_recap",
	// Volatile
	"agent_state", "delta", "tool_progress", "inference_tools", "executor_workspace_maybe_changed", "retry_cancelled", "retry_scheduled", "retry_started", "prompt_drafts",
	"comment_typing", "discussion_typing", "compaction_started", "compaction_complete", "compaction_records", "edit_rejected", "error",
	// Catalogue
	"thread_status", "thread_comments", "discussion_comments", "mention_seen_receipts", "executor_connected", "tunnel_credentials", "client_terminal_output", "client_terminal_exit",
	"client_executor_relay_output", "client_executor_relay_exit", "puck_voice_state", "puck_voice_audio", "puck_voice_transcript", "puck_platform_navigation", "puck_media_presentation",
]);
const KNOWN_PLUGIN_EVENTS = new Set(["plugin.ui.snapshot", "plugin.ui.request_added", "plugin.ui.request_settled", "plugin.ui.request_removed", "command.list", "link-pattern.list", "ui.notify"]);
const KNOWN_GATE_METHODS = new Set(["ui.select", "ui.confirm", "ui.input"]);
/** Requests that the executor serves; without one they hang, so fail fast instead. */
const NEEDS_EXECUTOR = /^client_(filesystem_|git_|changes_file_order|request_capture|orb_services|executor_relay_|explain_diff|terminal_)/;

const SECRET_KEYS = new Set(["wsToken", "apiKey", "orbToken", "token", "ingressToken", "authorization", "access_token", "refresh_token", "password"]);

type Ev = { type: string; body: Record<string, unknown> };
type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
type LogFn = (dir: FrameLogEntry["dir"], type: string, data: unknown) => void;

/** Turns any thrown value into an Error that survives DO RPC with Amp's code in the message. */
function boundary(e: unknown): Error {
	if (e instanceof AmpError) return new Error(`${e.code}: ${e.message}`);
	return e instanceof Error ? e : new Error(String(e));
}

function base64(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

function unbase64(s: string): Uint8Array {
	return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const clamp = (v: number | undefined, dflt: number, max: number) => Math.min(Math.max(v ?? dflt, 0), max);

/** Plugin UI request → Gate. Approval options never include "Allow All…" (one writes dangerouslyAllowAll to the runner). */
export function toGate(threadId: string, req: Record<string, unknown>): Gate {
	const params = isRecord(req.params) ? req.params : {};
	const o = isRecord(params.options) ? params.options : {};
	const title = typeof o.title === "string" ? o.title : undefined;
	const requester = typeof req.requester === "string" ? req.requester : undefined;
	const kind: Gate["kind"] = requester === "executor-plugin" && title === "Approval Required" ? "approval" : requester === "server-tool" ? "question" : "dialog";
	let options = Array.isArray(o.options) ? o.options.filter((x): x is string => typeof x === "string") : undefined;
	if (options && kind === "approval") options = options.filter((x) => !x.startsWith("Allow All"));
	const invocation = isRecord(req.invocation) ? req.invocation : {};
	return {
		gateId: String(req.requestId),
		threadId,
		kind,
		method: String(req.method),
		title,
		message: typeof o.message === "string" ? o.message : undefined,
		options,
		requester,
		toolUseId: typeof invocation.id === "string" ? invocation.id : undefined,
		createdAt: typeof req.createdAt === "string" ? req.createdAt : undefined,
		raw: req,
	};
}

/** One open thread actor socket: request/response correlation, a fold of the connect burst, and gate tracking. */
class ThreadConn {
	title?: string;
	agentState?: string;
	observers?: Record<string, unknown>;
	executorStatus?: Record<string, unknown>;
	queuedMessages?: unknown[];
	settings?: unknown;
	features?: unknown;
	openState?: unknown;
	activeError?: unknown;
	executorConnectedSeen = false;
	readonly gates = new Map<string, Record<string, unknown>>();
	closed = false;
	private readonly eventListeners = new Set<(ev: Ev) => void>();
	private readonly relayListeners = new Set<(f: RelayFrame) => void>();
	private readonly tickListeners = new Set<() => void>();
	private readonly pending = new Map<string, Pending>();
	private readonly pinger: ReturnType<typeof setInterval>;
	private readonly drifted = new Set<string>();
	private n = 0;

	constructor(
		readonly ws: WebSocket,
		readonly threadId: string,
		readonly version: number,
		private readonly log: LogFn,
		private readonly drift: (key: string) => void,
	) {
		ws.addEventListener("message", (e) => this.onMessage(e.data as string | ArrayBuffer));
		ws.addEventListener("close", (e) => this.onClosed(`${e.code} ${e.reason}`));
		ws.addEventListener("error", () => this.onClosed("error"));
		// The actor closes a client that stays silent for ~150 s (4000 "Client liveness timeout", W5).
		this.pinger = setInterval(() => {
			if (!this.closed) this.sendText("ping", "ping", null);
		}, PING_MS);
	}

	get hasExecutor(): boolean {
		return this.observers?.hasExecutor === true || this.executorConnectedSeen;
	}

	snapshot(): ThreadState {
		return {
			threadId: this.threadId,
			version: this.version,
			title: this.title,
			agentState: this.agentState,
			observers: this.observers,
			executorStatus: this.executorStatus,
			queuedMessages: this.queuedMessages,
			settings: this.settings,
			features: this.features,
			openState: this.openState,
			activeError: this.activeError,
			gates: this.gateList(),
		};
	}

	gateList(): Gate[] {
		return [...this.gates.values()].map((r) => toGate(this.threadId, r));
	}

	private sendText(text: string, type: string, data: unknown) {
		this.log("send", type, data);
		this.ws.send(text);
	}

	request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
		if (this.closed) return Promise.reject(new Error("thread socket is closed"));
		const id = `thread-client-${Date.now()}-${this.n++}`;
		const frame = { jsonrpc: "2.0", id, method, params };
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${method}: no response within ${timeoutMs} ms`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.sendText(rivetJson(frame), method, frame);
		});
	}

	notify(method: string, params: unknown) {
		if (this.closed) throw new Error("thread socket is closed");
		const frame = { jsonrpc: "2.0", method, params };
		this.sendText(rivetJson(frame), method, frame);
	}

	sendRelay(channelId: string, payload: Uint8Array, binary: boolean) {
		if (this.closed) throw new Error("thread socket is closed");
		this.log("send", "relay", { relay: channelId, bytes: payload.length, binary });
		this.ws.send(encodeRelayFrame(channelId, payload, binary));
	}

	onEvent(fn: (ev: Ev) => void): () => void {
		this.eventListeners.add(fn);
		return () => this.eventListeners.delete(fn);
	}

	onRelay(fn: (f: RelayFrame) => void): () => void {
		this.relayListeners.add(fn);
		return () => this.relayListeners.delete(fn);
	}

	/** Resolves with the first non-undefined `pick(event)`, or undefined on timeout or close. */
	waitFor<T>(pick: (ev: Ev) => T | undefined, ms: number): Promise<T | undefined> {
		if (this.closed) return Promise.resolve(undefined);
		return new Promise((resolve) => {
			let off = () => {};
			const done = (v: T | undefined) => {
				clearTimeout(timer);
				off();
				this.tickListeners.delete(onTick);
				resolve(v);
			};
			const onTick = () => this.closed && done(undefined);
			const timer = setTimeout(() => done(undefined), ms);
			off = this.onEvent((ev) => {
				const v = pick(ev);
				if (v !== undefined) done(v);
			});
			this.tickListeners.add(onTick);
		});
	}

	/** Resolves true once `pred()` holds (checked after every inbound frame), false on timeout or close. */
	until(pred: () => boolean, ms: number): Promise<boolean> {
		if (pred()) return Promise.resolve(true);
		return new Promise((resolve) => {
			const done = (v: boolean) => {
				clearTimeout(timer);
				this.tickListeners.delete(onTick);
				resolve(v);
			};
			const onTick = () => {
				if (pred()) done(true);
				else if (this.closed) done(false);
			};
			const timer = setTimeout(() => done(pred()), ms);
			this.tickListeners.add(onTick);
		});
	}

	close() {
		this.onClosed("1000 closed by amp-mcp");
	}

	private onClosed(why: string) {
		if (this.closed) return;
		this.closed = true;
		clearInterval(this.pinger);
		try {
			this.ws.close(1000, "done"); // also completes a close the actor started
		} catch {}
		this.log("note", "closed", { why });
		for (const p of this.pending.values()) {
			clearTimeout(p.timer);
			p.reject(new Error(`thread socket closed (${why})`));
		}
		this.pending.clear();
		for (const t of [...this.tickListeners]) t();
	}

	private onMessage(data: string | ArrayBuffer) {
		if (typeof data !== "string") {
			const f = decodeRelayFrame(new Uint8Array(data));
			if (!f) {
				this.log("recv", "binary", { bytes: data.byteLength });
				return;
			}
			this.log("recv", "relay", { relay: f.channelId, bytes: f.payload.length, binary: f.binary });
			for (const l of [...this.relayListeners]) l(f);
		} else {
			for (const m of parseTextFrame(data)) {
				if (m.kind === "pong") {
					this.log("recv", "pong", null);
				} else if (m.kind === "unparseable") {
					this.log("recv", "unparseable", m.preview);
					this.noteDrift("event:unparseable");
				} else if (m.kind === "response") {
					this.log("recv", "response", { id: m.id, result: m.result, error: m.error });
					const p = this.pending.get(String(m.id));
					if (!p) continue;
					this.pending.delete(String(m.id));
					clearTimeout(p.timer);
					if (m.error) p.reject(new Error(`${m.error.code ?? "RPC_ERROR"}: ${m.error.message ?? "request failed"}`));
					else p.resolve(m.result);
				} else {
					this.log("recv", m.type, m.body);
					this.fold({ type: m.type, body: m.body });
					for (const l of [...this.eventListeners]) l({ type: m.type, body: m.body });
				}
			}
		}
		for (const t of [...this.tickListeners]) t();
	}

	private noteDrift(key: string) {
		if (this.drifted.has(key)) return;
		this.drifted.add(key);
		this.drift(key);
	}

	private fold({ type, body }: Ev) {
		if (!KNOWN_EVENTS.has(type) && !/^client_\w+_result$/.test(type)) this.noteDrift(`event:${type}`);
		switch (type) {
			case "thread_title":
				if (typeof body.title === "string") this.title = body.title;
				break;
			case "agent_state":
				if (typeof body.state === "string") this.agentState = body.state;
				break;
			case "observers":
				this.observers = body;
				break;
			case "executor_status":
				this.executorStatus = body;
				break;
			case "executor_connected":
				this.executorConnectedSeen = true;
				break;
			case "queued_messages":
				if (Array.isArray(body.messages)) this.queuedMessages = body.messages;
				break;
			case "thread_settings":
				this.settings = "settings" in body ? body.settings : body;
				break;
			case "thread_features":
				this.features = "features" in body ? body.features : body;
				break;
			case "thread_open_state":
				this.openState = body;
				break;
			case "error_set":
				this.activeError = body.error ?? body;
				break;
			case "error_cleared":
				this.activeError = undefined;
				break;
			case "plugin_message":
				this.foldPlugin(body);
				break;
		}
	}

	private foldPlugin(body: Record<string, unknown>) {
		const msg = isRecord(body.message) ? body.message : undefined;
		if (!msg || msg.type !== "event") return;
		const event = String(msg.event);
		const data = isRecord(msg.data) ? msg.data : {};
		if (!KNOWN_PLUGIN_EVENTS.has(event)) this.noteDrift(`event:plugin_message:${event}`);
		const upsert = (r: unknown) => {
			if (!isRecord(r) || typeof r.requestId !== "string") return;
			if (r.status !== undefined && r.status !== "pending") {
				this.gates.delete(r.requestId);
				return;
			}
			if (!KNOWN_GATE_METHODS.has(String(r.method))) this.noteDrift(`gate:${String(r.method)}`);
			this.gates.set(r.requestId, r);
		};
		switch (event) {
			case "plugin.ui.snapshot":
				this.gates.clear();
				if (Array.isArray(data.requests)) data.requests.forEach(upsert);
				break;
			case "plugin.ui.request_added":
				upsert(data.request);
				break;
			case "plugin.ui.request_settled":
				if (isRecord(data.request) && typeof data.request.requestId === "string") this.gates.delete(data.request.requestId);
				break;
			case "plugin.ui.request_removed":
				if (typeof data.requestId === "string") this.gates.delete(data.requestId);
				break;
		}
	}
}

/** amp-terminal-v1 over the thread socket's relay (W2). */
class RelayChannel {
	readonly channelId = `relay-${crypto.randomUUID()}`;
	ready = false;
	exited: unknown = undefined;
	private binaryMode = false;
	private readonly decoder = new TextDecoder();
	private readonly offs: (() => void)[] = [];

	constructor(
		private readonly conn: ThreadConn,
		private readonly onText: (s: string) => void,
	) {
		this.offs.push(
			conn.onRelay((f) => {
				if (f.channelId !== this.channelId) return;
				this.binaryMode = true;
				this.payload(f.payload, f.binary);
			}),
			conn.onEvent((ev) => {
				if (ev.body.channelId !== this.channelId) return;
				if (ev.type === "client_executor_relay_output" && typeof ev.body.dataBase64 === "string") this.payload(unbase64(ev.body.dataBase64), ev.body.binary === true);
				if (ev.type === "client_executor_relay_exit") this.exited ??= { relayExit: ev.body };
			}),
		);
	}

	private payload(bytes: Uint8Array, binary: boolean) {
		if (binary) {
			this.onText(this.decoder.decode(bytes, { stream: true }));
			return;
		}
		let msg: unknown;
		try {
			msg = JSON.parse(new TextDecoder().decode(bytes));
		} catch {
			return;
		}
		if (!isRecord(msg)) return;
		if (msg.type === "ready") this.ready = true;
		if (msg.type === "exit") this.exited ??= msg;
	}

	open(cols: number, rows: number, sessionKey?: string) {
		this.conn.notify("client_executor_relay_open", { channelId: this.channelId, service: "amp-terminal-v1", binaryFrames: true });
		this.send(new TextEncoder().encode(JSON.stringify({ type: "open", cols, rows, ...(sessionKey ? { sessionKey } : {}) })), false);
	}

	/** JSON `client_executor_relay_data` until the actor's first binary frame on this channel, then binary frames. */
	send(bytes: Uint8Array, binary: boolean) {
		if (this.binaryMode) this.conn.sendRelay(this.channelId, bytes, binary);
		else this.conn.notify("client_executor_relay_data", { channelId: this.channelId, dataBase64: base64(bytes), binary });
	}

	input(text: string) {
		this.send(new TextEncoder().encode(text), true);
	}

	close() {
		for (const off of this.offs) off();
		if (!this.conn.closed) this.conn.notify("client_executor_relay_close", { channelId: this.channelId });
	}
}

/** Finds the text between the exec markers. Markers are `AMP-<a>-<b>-START` and `AMP-<a>-<b>-END-<code>`. */
export function parseExecOutput(raw: string, a: string, b: string): { done: boolean; output: string; exitCode?: number } {
	const text = stripAnsi(raw).replace(/\r\n/g, "\n");
	const start = `AMP-${a}-${b}-START\n`;
	const si = text.indexOf(start);
	const body = si >= 0 ? text.slice(si + start.length) : text;
	const m = new RegExp(`\\n?AMP-${a}-${b}-END-(\\d+)\\n`).exec(body);
	if (!m) return { done: false, output: body };
	return { done: true, output: body.slice(0, m.index), exitCode: Number(m[1]) };
}

function capOutput(s: string): { output: string; truncated: boolean } {
	if (s.length <= EXEC_OUTPUT_CAP) return { output: s, truncated: false };
	const note = `\n…[${s.length - EXEC_OUTPUT_CAP} chars truncated]…\n`;
	const half = Math.floor((EXEC_OUTPUT_CAP - note.length) / 2);
	return { output: s.slice(0, half) + note + s.slice(-half), truncated: true };
}

type TerminalSession = { conn: ThreadConn; relay: RelayChannel; buffer: string; lastUse: number; ownsShell: boolean; sessionKey: string };

export class ThreadSession extends DurableObject<Env> implements ThreadSessionApi {
	private chain: Promise<unknown> = Promise.resolve();
	private term?: TerminalSession;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS frames (n INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, dir TEXT NOT NULL, type TEXT NOT NULL, data TEXT)");
	}

	// ---- public API -------------------------------------------------------------------------------------------

	async state(threadId: string): Promise<ThreadState> {
		return this.call(threadId, async (conn) => conn.snapshot());
	}

	async listGates(threadId: string): Promise<Gate[]> {
		return this.call(threadId, async (conn) => conn.gateList());
	}

	async rpc(input: RpcInput): Promise<RpcOutput> {
		const timeout = clamp(input.timeoutMs, RPC_DEFAULT_MS, RPC_MAX_MS);
		return this.call(input.threadId, async (conn) => {
			let hasExecutor = conn.hasExecutor;
			if (!hasExecutor && input.wake) {
				await this.ensureExecutor(conn, true, input.method);
				hasExecutor = true;
			} else if (!hasExecutor && NEEDS_EXECUTOR.test(input.method)) {
				await this.ensureExecutor(conn, false, input.method);
			}
			const params: Record<string, unknown> = { ...input.params };
			if (input.awaitResult && typeof params.requestId !== "string") params.requestId = crypto.randomUUID();
			const resultType = `${input.method.replace(/_v\d+$/, "")}_result`;
			const resultP = input.awaitResult ? conn.waitFor((ev) => (ev.type === resultType && ev.body.requestId === params.requestId ? ev.body : undefined), timeout) : undefined;
			const receiptP = conn.request(input.method, params, timeout);
			if (!resultP) return { receipt: await receiptP, hasExecutor };
			let receipt: unknown;
			const receiptOrError = receiptP.then((r) => {
				receipt = r;
				return new Promise<never>(() => {});
			});
			const result = await Promise.race([resultP, receiptOrError]);
			// The receipt usually comes first; for request_capture the result can win the race (transport.md).
			if (receipt === undefined) receipt = await Promise.race([receiptP.catch(() => undefined), sleep(1000).then(() => undefined)]);
			return result === undefined ? { receipt, hasExecutor, timedOut: true } : { receipt, result, hasExecutor };
		});
	}

	async spawn(threadId: string, executor: Record<string, unknown> | undefined, extra?: Record<string, unknown>, waitMs?: number): Promise<{ connected: boolean; status?: unknown }> {
		return this.call(threadId, (conn) => this.spawnOn(conn, executor, extra, waitMs));
	}

	/**
	 * `opts.timeoutMs` (default 15 s) bounds each wait for a settle or the reject follow-up. It is an addition to
	 * the ThreadSessionApi signature, optional, for tests and impatient callers.
	 */
	async answerGate(threadId: string, gateId: string, answer: GateAnswer, opts?: { timeoutMs?: number }): Promise<{ settled: boolean; followUp?: Gate }> {
		if (answer.kind === "result" && typeof answer.value === "string" && answer.value.startsWith("Allow All")) {
			throw new Error(`refusing to send "${answer.value}": the "Allow All" answers turn approvals off (one writes dangerouslyAllowAll:true to the runner's global settings). Answer on the web if you really mean it.`);
		}
		const wait = clamp(opts?.timeoutMs, GATE_SETTLE_MS, GATE_SETTLE_MS);
		return this.call(threadId, async (conn) => {
			const req = conn.gates.get(gateId);
			if (!req) throw new Error(`gate not pending: ${gateId} is not in the thread's pending plugin UI requests (already answered, removed, or a wrong id). Pending: ${[...conn.gates.keys()].join(", ") || "none"}`);
			const gate = toGate(threadId, req);
			const settled = (id: string) => conn.waitFor((ev) => (ev.type === "plugin_message" && pluginEvent(ev, "plugin.ui.request_settled")?.requestId === id ? true : undefined), wait);
			const respond = (id: string, result: unknown) =>
				conn.notify("executor_plugin_message", { message: { type: "request", id: `plugin-ui-respond-${id}-1`, method: "plugin.ui.respond", params: { requestId: id, result } } });

			if (answer.kind === "approve") {
				if (gate.kind !== "approval") throw new Error(`gate ${gateId} is a ${gate.kind} (${gate.method}), not a tool approval; answer it with kind "result"`);
				const s = settled(gateId);
				// The built-in permissions dialog is a ui.select ("Allow Once"); a plugin's approval can be a ui.confirm (true).
				respond(gateId, gate.method === "ui.confirm" ? true : "Allow Once");
				return { settled: (await s) === true };
			}
			if (answer.kind === "result") {
				const s = settled(gateId);
				respond(gateId, answer.value);
				return { settled: (await s) === true };
			}
			// reject: "Reject with feedback", then the follow-up ui.input with the same invocation id carries the feedback (W5).
			if (gate.kind !== "approval") throw new Error(`gate ${gateId} is a ${gate.kind}, not a tool approval; answer it with kind "result"`);
			if (gate.method === "ui.confirm") {
				// A confirm has no feedback field: decline it. The plugin decides what the agent sees.
				const s = settled(gateId);
				respond(gateId, false);
				return { settled: (await s) === true };
			}
			const s = settled(gateId);
			const follow = conn.waitFor((ev) => {
				const r = ev.type === "plugin_message" ? pluginEvent(ev, "plugin.ui.request_added") : undefined;
				return r && r.method === "ui.input" && isRecord(r.invocation) && r.invocation.id === gate.toolUseId ? r : undefined;
			}, wait * 2);
			respond(gateId, "Reject with feedback");
			if ((await s) !== true) return { settled: false };
			const followReq = await follow;
			// No follow-up: the rejection itself settled, so report settled with no followUp; the agent got no feedback text.
			if (!followReq) return { settled: true, followUp: undefined };
			const followGate = toGate(threadId, followReq);
			const s2 = settled(followGate.gateId);
			respond(followGate.gateId, answer.feedback);
			return { settled: (await s2) === true, followUp: followGate };
		});
	}

	async exec(threadId: string, command: string, timeoutMs: number, wake?: boolean): Promise<ExecOutput> {
		const timeout = clamp(timeoutMs, RPC_DEFAULT_MS, EXEC_MAX_MS);
		return this.call(threadId, async (conn) => {
			await this.ensureExecutor(conn, wake === true, "exec");
			let raw = "";
			const relay = new RelayChannel(conn, (s) => {
				raw += s;
				if (raw.length > 4_000_000) raw = raw.slice(0, 1_000_000) + raw.slice(-1_000_000);
			});
			try {
				relay.open(200, 50);
				if (!(await conn.until(() => relay.ready || relay.exited !== undefined, RELAY_READY_MS)) || !relay.ready) {
					throw new Error(`terminal relay did not become ready within ${RELAY_READY_MS} ms${relay.exited ? `: ${JSON.stringify(relay.exited)}` : ""}`);
				}
				const nonce = crypto.randomUUID().replace(/-/g, "");
				const a = nonce.slice(0, 8);
				const b = nonce.slice(8, 16);
				// The format strings hold %s, so the echoed input line never contains AMP-<a>-<b>-END.
				// No pager: a PTY makes git and friends open one, which hangs or errors in a non-interactive call.
				relay.input(`export PAGER=cat GIT_PAGER=cat; printf 'AMP-%s-%s-START\\n' ${a} ${b}; ${command}; printf '\\nAMP-%s-%s-END-%d\\n' ${a} ${b} $?\r`);
				const finished = await conn.until(() => raw.includes(`${b}-END-`) && parseExecOutput(raw, a, b).done, timeout);
				const parsed = parseExecOutput(raw, a, b);
				if (!finished || !parsed.done) {
					relay.send(new Uint8Array([3]), true);
					await sleep(300);
				}
				const capped = capOutput(parsed.output);
				const out: ExecOutput = { output: capped.output, exitCode: parsed.done ? parsed.exitCode : undefined, timedOut: !parsed.done, truncated: capped.truncated };
				if (!conn.closed) {
					relay.input("exit\r");
					await conn.until(() => relay.exited !== undefined, 2000);
				}
				return out;
			} finally {
				relay.close();
			}
		});
	}

	async terminal(input: TerminalInput): Promise<TerminalOutput> {
		return this.lock(async () => {
			try {
				if (input.action === "open") return await this.terminalOpen(input);
				const t = this.term;
				if (!t || t.conn.closed) {
					this.term = undefined;
					if (input.action === "close") return { open: false, output: "" };
					throw new Error(`no terminal is open on ${input.threadId}; call terminal with action "open" first`);
				}
				t.lastUse = Date.now();
				await this.ctx.storage.setAlarm(t.lastUse + TERMINAL_IDLE_MS);
				if (input.action === "write") {
					t.relay.input(input.data);
					return { open: true, output: "" };
				}
				if (input.action === "read") {
					if (!t.buffer && t.relay.exited === undefined) await t.conn.until(() => t.buffer.length > 0 || t.relay.exited !== undefined, clamp(input.waitMs, 2000, TERMINAL_READ_MAX_MS));
					const output = stripAnsi(t.buffer);
					t.buffer = "";
					if (t.relay.exited !== undefined || t.conn.closed) {
						const exited = t.relay.exited ?? { socketClosed: true };
						this.closeTerminal();
						return { open: false, output, exited };
					}
					return { open: true, output };
				}
				const output = stripAnsi(t.buffer);
				this.closeTerminal();
				return { open: false, output };
			} catch (e) {
				throw boundary(e);
			}
		});
	}

	async frames(_threadId: string, since?: number): Promise<FrameLogEntry[]> {
		const rows = this.ctx.storage.sql.exec<{ n: number; at: string; dir: string; type: string; data: string | null }>("SELECT n, at, dir, type, data FROM frames WHERE n > ? ORDER BY n", since ?? 0).toArray();
		return rows.map((r) => ({ n: r.n, at: r.at, dir: r.dir as FrameLogEntry["dir"], type: r.type, data: r.data === null ? null : JSON.parse(r.data) }));
	}

	override async alarm(): Promise<void> {
		await this.lock(async () => {
			const t = this.term;
			if (!t) return;
			if (t.conn.closed || Date.now() - t.lastUse >= TERMINAL_IDLE_MS) this.closeTerminal();
			else await this.ctx.storage.setAlarm(t.lastUse + TERMINAL_IDLE_MS);
		});
	}

	// ---- internals --------------------------------------------------------------------------------------------

	private lock<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.chain.then(fn, fn);
		this.chain = run.catch(() => {});
		return run;
	}

	/** Serialized; reuses an open terminal socket, otherwise connects and always closes before returning. */
	private call<T>(threadId: string, fn: (conn: ThreadConn) => Promise<T>): Promise<T> {
		return this.lock(async () => {
			try {
				const t = this.term;
				if (t && !t.conn.closed && t.conn.threadId === threadId) return await fn(t.conn);
				const conn = await this.openThread(threadId);
				try {
					return await fn(conn);
				} finally {
					conn.close();
				}
			} catch (e) {
				throw boundary(e);
			}
		});
	}

	private async openThread(threadId: string): Promise<ThreadConn> {
		const grant = await threadGrant(this.env, { threadId });
		const url = gatewayURL(this.env.AMP_URL, this.env.RIVET_PK, "threadActor", "/websocket/", threadId);
		const protocols = rivetProtocols("bare", { wsToken: grant.wsToken, clientApplication: { type: "cli", name: "amp-mcp", version: "0.1.0" }, interactiveClient: true, transport: "json-rpc" });
		this.note("connect", { threadId, version: grant.threadVersion });
		const ws = await openActorSocket(url, protocols);
		const conn = new ThreadConn(ws, threadId, grant.threadVersion, (dir, type, data) => this.logFrame(dir, type, data), (key) => this.noteDrift(key));
		try {
			// The actor sends pong, observers, the connect burst, and the resume response last (transport.md).
			await conn.request("client_resume", { version: grant.threadVersion }, RESUME_TIMEOUT_MS);
		} catch (e) {
			conn.close();
			throw new Error(`client_resume failed on ${threadId}: ${boundary(e).message}`);
		}
		return conn;
	}

	private async ensureExecutor(conn: ThreadConn, wake: boolean, what: string): Promise<void> {
		if (conn.hasExecutor) return;
		if (!wake) {
			throw new Error(
				`no executor is connected to ${conn.threadId} (the orb is asleep or no runner is attached), so ${what} cannot run. Pass wake:true to start it; waking an orb bills it.`,
			);
		}
		const r = await this.spawnOn(conn, undefined, { executorDemand: "optional" });
		if (!r.connected) throw new Error(`the executor did not connect: ${JSON.stringify(r.status ?? "timed out")}`);
	}

	private async spawnOn(conn: ThreadConn, executor: Record<string, unknown> | undefined, extra?: Record<string, unknown>, waitMs?: number): Promise<{ connected: boolean; status?: unknown }> {
		const wait = clamp(waitMs, SPAWN_DEFAULT_MS, SPAWN_MAX_MS);
		// A wake with an executor already there would only restart nothing; report it as connected.
		if (!executor && conn.hasExecutor) return { connected: true, status: conn.executorStatus };
		const outcome = conn.waitFor<{ connected: boolean; status?: unknown }>((ev) => {
			if (ev.type === "executor_connected") return { connected: true, status: conn.executorStatus };
			if (ev.type === "observers" && ev.body.hasExecutor === true) return { connected: true, status: conn.executorStatus };
			if (ev.type === "executor_status" && ev.body.status === "failed") return { connected: false, status: ev.body };
			return undefined;
		}, wait);
		await conn.request("client_spawn_executor", { requestId: crypto.randomUUID(), ...(executor ? { executor } : {}), ...extra }, Math.min(wait, RPC_MAX_MS));
		return (await outcome) ?? { connected: conn.hasExecutor, status: conn.executorStatus ?? "timed out waiting for the executor" };
	}

	private async terminalOpen(input: Extract<TerminalInput, { action: "open" }>): Promise<TerminalOutput & { sessionKey?: string }> {
		if (this.term && !this.term.conn.closed) {
			this.term.lastUse = Date.now();
			return { open: true, output: "", sessionKey: this.term.sessionKey };
		}
		const conn = await this.openThread(input.threadId);
		try {
			await this.ensureExecutor(conn, input.wake === true, "terminal");
			const sessionKey = input.sessionKey ?? `amp-mcp-${crypto.randomUUID().slice(0, 8)}`;
			const t: TerminalSession = { conn, relay: undefined as unknown as RelayChannel, buffer: "", lastUse: Date.now(), ownsShell: input.sessionKey === undefined, sessionKey };
			t.relay = new RelayChannel(conn, (s) => {
				t.buffer += s;
				if (t.buffer.length > TERMINAL_BUFFER) t.buffer = t.buffer.slice(-TERMINAL_BUFFER);
			});
			t.relay.open(input.cols ?? 200, input.rows ?? 50, sessionKey);
			if (!(await conn.until(() => t.relay.ready || t.relay.exited !== undefined, RELAY_READY_MS)) || !t.relay.ready) {
				throw new Error(`terminal relay did not become ready within ${RELAY_READY_MS} ms${t.relay.exited ? `: ${JSON.stringify(t.relay.exited)}` : ""}`);
			}
			this.term = t;
			await this.ctx.storage.setAlarm(t.lastUse + TERMINAL_IDLE_MS);
			const output = stripAnsi(t.buffer);
			t.buffer = "";
			return { open: true, output, sessionKey };
		} catch (e) {
			conn.close();
			throw e;
		}
	}

	private closeTerminal() {
		const t = this.term;
		this.term = undefined;
		if (!t) return;
		try {
			// A shell we created ends with the session; a caller's sessionKey stays attachable.
			if (t.ownsShell && !t.conn.closed && t.relay.exited === undefined) t.relay.input("exit\r");
			t.relay.close();
		} catch {}
		t.conn.close();
	}

	private noteDrift(key: string) {
		const account = this.env.ACCOUNT.get(this.env.ACCOUNT.idFromName("me"));
		this.ctx.waitUntil(account.noteDrift(key).catch(() => {}));
	}

	private note(type: string, data: unknown) {
		this.logFrame("note", type, data);
	}

	private logFrame(dir: FrameLogEntry["dir"], type: string, data: unknown) {
		let text = this.redact(data);
		if (text !== undefined && text.length > FRAME_DATA_CAP) text = JSON.stringify({ truncated: true, chars: text.length, preview: text.slice(0, 2000) });
		const sql = this.ctx.storage.sql;
		sql.exec("INSERT INTO frames (at, dir, type, data) VALUES (?, ?, ?, ?)", new Date().toISOString(), dir, type, text ?? null);
		sql.exec("DELETE FROM frames WHERE n <= (SELECT MAX(n) FROM frames) - ?", FRAME_LOG_KEEP);
	}

	private redact(data: unknown): string | undefined {
		let text = JSON.stringify(data, (k, v) => (SECRET_KEYS.has(k) && typeof v === "string" ? "<redacted>" : v));
		if (text === undefined) return undefined;
		for (const secret of [this.env.AMP_PAT, this.env.RIVET_PK]) if (secret) text = text.split(secret).join("<redacted>");
		return text.replace(/sgamp_[\w-]+/g, "<redacted>").replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<redacted-jwt>");
	}
}

function pluginEvent(ev: Ev, event: string): Record<string, unknown> | undefined {
	const msg = isRecord(ev.body.message) ? ev.body.message : undefined;
	if (!msg || msg.type !== "event" || msg.event !== event || !isRecord(msg.data)) return undefined;
	return isRecord(msg.data.request) ? msg.data.request : undefined;
}
