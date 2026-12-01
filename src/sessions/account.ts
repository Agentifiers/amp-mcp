// Account: the single user-level Durable Object. It holds the user actor socket only while something needs it
// (a wait, a recent events call, a statuses read), keeps the last known status of every thread, derives events
// from status changes, and stores the audit log, drift counters, and the cached M2M token.
import { DurableObject } from "cloudflare:workers";
import { AmpError, userGrant } from "../amp";
import { gatewayURL, isRecord, openActorSocket, rivetInt, rivetJson, rivetProtocols } from "../rivet";
import type { AccountApi, AccountEvent, AuditEntry, ThreadStatus, WaitInput, WaitOutput } from "./types";

const KEEPALIVE_MS = 45_000;
const IDLE_CLOSE_MS = 120_000;
const EVENTS_LINGER_MS = 10 * 60_000;
const ACTION_TIMEOUT_MS = 20_000;
const WAIT_MAX_S = 50;
const EVENTS_KEEP = 2000;
const AUDIT_KEEP = 5000;
const RECONCILE_LIMIT = 50;
const M2M_URL = "https://auth.ampcode.com/oauth2/token";
const M2M_RESOURCE = "https://ampcode.com/api/v2";

type Waiter = { check: () => void };

function boundary(e: unknown): Error {
	if (e instanceof AmpError) return new Error(`${e.code}: ${e.message}`);
	return e instanceof Error ? e : new Error(String(e));
}

/** ISO or HTTP date → epoch ms, or undefined. */
function ms(v: unknown): number | undefined {
	if (typeof v !== "string" && typeof v !== "number") return undefined;
	const t = typeof v === "number" ? v : Date.parse(v);
	return Number.isFinite(t) ? t : undefined;
}

const needsYou = (s: ThreadStatus | undefined) => isRecord(s?.indicator) && s.indicator.kind === "action-required";

/** Match rules for wait(): idle = idle and (no sinceMs or the turn ended at or after it); gate = action-required. */
export function matches(s: ThreadStatus, until: WaitInput["until"], sinceMs?: number): boolean {
	const idle = s.state === "idle" && (sinceMs === undefined || (ms(s.lastTurnEndedAt) ?? -Infinity) >= sinceMs);
	if (until === "idle") return idle;
	if (until === "gate") return needsYou(s);
	return idle || needsYou(s);
}

/** Events implied by a status change from `prev` (undefined when first seen) to `next`. */
export function deriveEvents(prev: ThreadStatus | undefined, next: ThreadStatus): Omit<AccountEvent, "cursor" | "at">[] {
	const out: Omit<AccountEvent, "cursor" | "at">[] = [];
	const base = { threadId: next.threadId, title: next.title };
	const ended = ms(next.lastTurnEndedAt);
	const prevEnded = ms(prev?.lastTurnEndedAt);
	const becameIdle = prev !== undefined && prev.state !== undefined && prev.state !== "idle" && next.state === "idle";
	const endAdvanced = ended !== undefined && prevEnded !== undefined && ended > prevEnded;
	if (prev && (becameIdle || (endAdvanced && next.state === "idle"))) out.push({ ...base, kind: "turn_ended", detail: { lastTurnEndedAt: next.lastTurnEndedAt } });
	if (needsYou(next) && !needsYou(prev)) out.push({ ...base, kind: "needs_you", detail: next.indicator });
	if (prev && next.state === "error" && prev.state !== "error") out.push({ ...base, kind: "error", detail: { state: next.state } });
	if (prev && prev.executorConnected !== undefined && next.executorConnected !== undefined && prev.executorConnected !== next.executorConnected) {
		out.push({ ...base, kind: "executor", detail: { executorConnected: next.executorConnected } });
	}
	if (prev && prev.state === "idle" && next.state !== undefined && next.state !== "idle" && next.state !== "error") out.push({ ...base, kind: "working", detail: { state: next.state } });
	return out;
}

class UserConn {
	closed = false;
	private n = 0;
	private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
	private readonly keepalive: ReturnType<typeof setInterval>;

	constructor(
		readonly ws: WebSocket,
		private readonly onStatus: (summary: Record<string, unknown>) => void,
		private readonly onClose: () => void,
	) {
		ws.addEventListener("message", (e) => this.onMessage(e.data as string | ArrayBuffer));
		ws.addEventListener("close", () => this.closedNow());
		ws.addEventListener("error", () => this.closedNow());
		for (const eventName of ["threadStatusUpdated", "feedItemUpdated"]) this.send({ body: { tag: "SubscriptionRequest", val: { eventName, subscribe: true } } });
		// json encoding: a text "ping" is not a valid frame here, so a tiny action keeps the socket warm.
		this.keepalive = setInterval(() => this.action("getRecentThreads", [{ limit: 1 }]).catch(() => {}), KEEPALIVE_MS);
	}

	private send(frame: unknown) {
		this.ws.send(rivetJson(frame));
	}

	action(name: string, args: unknown[]): Promise<unknown> {
		if (this.closed) return Promise.reject(new Error("user actor socket is closed"));
		const id = ++this.n;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`userActor.${name}: no response within ${ACTION_TIMEOUT_MS} ms`));
			}, ACTION_TIMEOUT_MS);
			this.pending.set(id, { resolve, reject, timer });
			this.send({ body: { tag: "ActionRequest", val: { id, name, args } } });
		});
	}

	close() {
		if (this.closed) return;
		try {
			this.ws.close(1000, "done");
		} catch {}
		this.closedNow();
	}

	private closedNow() {
		if (this.closed) return;
		this.closed = true;
		try {
			this.ws.close(1000, "done"); // completes a close the server started
		} catch {}
		clearInterval(this.keepalive);
		for (const p of this.pending.values()) {
			clearTimeout(p.timer);
			p.reject(new Error("user actor socket closed"));
		}
		this.pending.clear();
		this.onClose();
	}

	private onMessage(data: string | ArrayBuffer) {
		let msg: unknown;
		try {
			msg = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
		} catch {
			return;
		}
		if (!isRecord(msg) || !isRecord(msg.body)) return;
		const { tag, val } = msg.body;
		if (!isRecord(val)) return;
		if (tag === "ActionResponse") {
			const id = rivetInt(val.id);
			const p = id === undefined ? undefined : this.pending.get(id);
			if (!p || id === undefined) return;
			this.pending.delete(id);
			clearTimeout(p.timer);
			p.resolve(val.output);
		} else if (tag === "Error" || tag === "ActionError") {
			const id = rivetInt(val.actionId ?? val.id);
			const p = id === undefined ? undefined : this.pending.get(id);
			if (!p || id === undefined) return;
			this.pending.delete(id);
			clearTimeout(p.timer);
			p.reject(new Error(`${String(val.code ?? "USER_ACTOR_ERROR")}: ${String(val.message ?? "action failed")}`));
		} else if (tag === "Event" && val.name === "threadStatusUpdated" && Array.isArray(val.args)) {
			for (const a of val.args) if (isRecord(a) && typeof a.threadId === "string") this.onStatus(a);
		}
	}
}

export class Account extends DurableObject<Env> implements AccountApi {
	private conn?: UserConn;
	private connecting?: Promise<UserConn>;
	private readonly waiters = new Set<Waiter>();
	private lingerUntil = 0;
	private lastUse = 0;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const sql = ctx.storage.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS statuses (thread_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_ms INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, thread_id TEXT NOT NULL, title TEXT, detail TEXT)");
		sql.exec("CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, tool TEXT NOT NULL, thread_id TEXT, ok INTEGER NOT NULL, via TEXT NOT NULL, ms INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS drift (key TEXT PRIMARY KEY, count INTEGER NOT NULL)");
	}

	// ---- public API -------------------------------------------------------------------------------------------

	async wait(input: WaitInput): Promise<WaitOutput> {
		try {
			const timeoutMs = Math.min(Math.max(input.timeoutSeconds, 0), WAIT_MAX_S) * 1000;
			const ids = input.threadIds?.length ? input.threadIds : undefined;
			await this.ensureConn();
			if (ids && ids.some((id) => !this.status(id))) await this.reconcile();
			const watched = () => (ids ? ids.map((id) => this.status(id)).filter((s): s is ThreadStatus => !!s) : this.allStatuses());
			const matchedNow = () => watched().filter((s) => matches(s, input.until, input.sinceMs));
			let matched = matchedNow();
			let timedOut = false;
			if (!matched.length) {
				matched = await new Promise<ThreadStatus[]>((resolve) => {
					const waiter: Waiter = {
						check: () => {
							const m = matchedNow();
							if (m.length) finish(m);
						},
					};
					const finish = (m: ThreadStatus[]) => {
						clearTimeout(timer);
						this.waiters.delete(waiter);
						resolve(m);
					};
					const timer = setTimeout(() => {
						timedOut = true;
						finish([]);
					}, timeoutMs);
					this.waiters.add(waiter);
				});
				if (!matched.length) timedOut = true;
			}
			await this.scheduleClose();
			const statuses = ids ? watched() : this.allStatuses().slice(0, 20);
			return { timedOut, matched, statuses };
		} catch (e) {
			throw boundary(e);
		}
	}

	async events(cursor?: number, limit?: number): Promise<{ cursor: number; events: AccountEvent[] }> {
		try {
			this.lingerUntil = Date.now() + EVENTS_LINGER_MS;
			await this.ensureConn();
			await this.scheduleClose();
			const lim = Math.min(Math.max(limit ?? 50, 1), 500);
			const sql = this.ctx.storage.sql;
			type Row = { cursor: number; at: string; kind: string; thread_id: string; title: string | null; detail: string | null };
			const rows =
				cursor === undefined
					? sql.exec<Row>("SELECT * FROM (SELECT * FROM events ORDER BY cursor DESC LIMIT ?) ORDER BY cursor", lim).toArray()
					: sql.exec<Row>("SELECT * FROM events WHERE cursor > ? ORDER BY cursor LIMIT ?", cursor, lim).toArray();
			const events = rows.map(
				(r): AccountEvent => ({ cursor: r.cursor, at: r.at, kind: r.kind as AccountEvent["kind"], threadId: r.thread_id, ...(r.title !== null ? { title: r.title } : {}), ...(r.detail !== null ? { detail: JSON.parse(r.detail) } : {}) }),
			);
			const max = sql.exec<{ m: number | null }>("SELECT MAX(cursor) AS m FROM events").one().m ?? 0;
			return { cursor: events.at(-1)?.cursor ?? cursor ?? max, events };
		} catch (e) {
			throw boundary(e);
		}
	}

	async statuses(threadIds?: string[]): Promise<ThreadStatus[]> {
		try {
			const fresh = !this.conn;
			await this.ensureConn();
			if (!fresh) await this.reconcile();
			await this.scheduleClose();
			if (threadIds?.length) return threadIds.map((id) => this.status(id)).filter((s): s is ThreadStatus => !!s);
			return this.allStatuses();
		} catch (e) {
			throw boundary(e);
		}
	}

	async audit(entry: AuditEntry): Promise<void> {
		const sql = this.ctx.storage.sql;
		sql.exec("INSERT INTO audit (at, tool, thread_id, ok, via, ms) VALUES (?, ?, ?, ?, ?, ?)", new Date().toISOString(), entry.tool, entry.threadId ?? null, entry.ok ? 1 : 0, entry.via, Math.round(entry.ms));
		sql.exec("DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - ?", AUDIT_KEEP);
	}

	async auditLog(limit?: number): Promise<(AuditEntry & { at: string })[]> {
		type Row = { at: string; tool: string; thread_id: string | null; ok: number; via: string; ms: number };
		const rows = this.ctx.storage.sql.exec<Row>("SELECT at, tool, thread_id, ok, via, ms FROM audit ORDER BY id DESC LIMIT ?", Math.min(Math.max(limit ?? 100, 1), AUDIT_KEEP)).toArray();
		return rows.map((r) => ({ at: r.at, tool: r.tool, ...(r.thread_id !== null ? { threadId: r.thread_id } : {}), ok: r.ok === 1, via: r.via as AuditEntry["via"], ms: r.ms }));
	}

	async m2mToken(): Promise<string> {
		const id = this.env.AMP_M2M_CLIENT_ID;
		const secret = this.env.AMP_M2M_CLIENT_SECRET;
		if (!id || !secret) throw new Error("M2M_NOT_CONFIGURED: set AMP_M2M_CLIENT_ID and AMP_M2M_CLIENT_SECRET (wrangler secret put) to use Amp's v2 API");
		const cached = this.ctx.storage.kv.get<{ token: string; refreshAt: number }>("m2m");
		if (cached && cached.refreshAt > Date.now()) return cached.token;
		const res = await fetch(M2M_URL, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${btoa(`${id}:${secret}`)}` },
			body: new URLSearchParams({ grant_type: "client_credentials", resource: M2M_RESOURCE }).toString(),
		});
		const body = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number; error?: string; error_description?: string } | null;
		if (!res.ok || !body?.access_token) throw new Error(`M2M_TOKEN_FAILED: HTTP ${res.status} ${body?.error ?? ""} ${body?.error_description ?? ""}`.trim());
		const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 3600;
		this.ctx.storage.kv.put("m2m", { token: body.access_token, refreshAt: Date.now() + (expiresIn - 300) * 1000 });
		return body.access_token;
	}

	async drift(): Promise<Record<string, number>> {
		const rows = this.ctx.storage.sql.exec<{ key: string; count: number }>("SELECT key, count FROM drift ORDER BY key").toArray();
		return Object.fromEntries(rows.map((r) => [r.key, r.count]));
	}

	async noteDrift(key: string): Promise<void> {
		this.ctx.storage.sql.exec("INSERT INTO drift (key, count) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET count = count + 1", key.slice(0, 200));
	}

	override async alarm(): Promise<void> {
		if (!this.conn) return;
		if (this.waiters.size > 0 || Date.now() < Math.max(this.lingerUntil, this.lastUse + IDLE_CLOSE_MS)) {
			await this.scheduleClose();
			return;
		}
		this.conn.close();
	}

	// ---- internals --------------------------------------------------------------------------------------------

	private async ensureConn(): Promise<UserConn> {
		if (this.conn && !this.conn.closed) return this.conn;
		this.connecting ??= this.openConn().finally(() => (this.connecting = undefined));
		return this.connecting;
	}

	private async openConn(): Promise<UserConn> {
		const g = await userGrant(this.env, "read");
		const url = gatewayURL(this.env.AMP_URL, this.env.RIVET_PK, "userActor", "/connect", g.userId);
		const ws = await openActorSocket(url, rivetProtocols("json", { type: "user", wsToken: g.wsToken }));
		const conn: UserConn = new UserConn(
			ws,
			(s) => this.applyStatus(s),
			() => {
				if (this.conn === conn) this.conn = undefined;
				// A wait in progress keeps listening: reconnect (which reconciles); if that fails it simply times out.
				if (this.waiters.size > 0) this.ensureConn().catch(() => {});
			},
		);
		this.conn = conn;
		try {
			// Events missed while no socket was open are not replayed, so reconcile after every connect.
			await this.reconcile();
		} catch (e) {
			conn.close();
			throw e;
		}
		await this.scheduleClose();
		return conn;
	}

	private async reconcile() {
		const conn = this.conn;
		if (!conn) return;
		const out = await conn.action("getRecentThreads", [{ limit: RECONCILE_LIMIT }]);
		const list = Array.isArray(out) ? out : isRecord(out) && Array.isArray(out.threads) ? out.threads : [];
		for (const s of list) if (isRecord(s) && typeof s.threadId === "string") this.applyStatus(s);
	}

	private async scheduleClose() {
		this.lastUse = Date.now();
		const at = Math.max(Date.now() + IDLE_CLOSE_MS, this.lingerUntil);
		const current = await this.ctx.storage.getAlarm();
		if (current === null || current < at) await this.ctx.storage.setAlarm(at);
	}

	private status(threadId: string): ThreadStatus | undefined {
		const row = this.ctx.storage.sql.exec<{ data: string }>("SELECT data FROM statuses WHERE thread_id = ?", threadId).toArray()[0];
		return row ? (JSON.parse(row.data) as ThreadStatus) : undefined;
	}

	private allStatuses(): ThreadStatus[] {
		return this.ctx.storage.sql
			.exec<{ data: string }>("SELECT data FROM statuses ORDER BY updated_ms DESC")
			.toArray()
			.map((r) => JSON.parse(r.data) as ThreadStatus);
	}

	/** Merges a summary over the last known one (absent fields keep their value), records derived events, wakes waiters. */
	private applyStatus(summary: Record<string, unknown>) {
		const threadId = summary.threadId as string;
		const prev = this.status(threadId);
		const defined = Object.fromEntries(Object.entries(summary).filter(([, v]) => v !== undefined));
		const next = { ...prev, ...defined, threadId } as ThreadStatus;
		const updated = ms(next.updatedAt) ?? Date.now();
		const sql = this.ctx.storage.sql;
		sql.exec("INSERT INTO statuses (thread_id, data, updated_ms) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET data = excluded.data, updated_ms = excluded.updated_ms", threadId, JSON.stringify(next), updated);
		const at = new Date().toISOString();
		for (const ev of deriveEvents(prev, next)) {
			sql.exec("INSERT INTO events (at, kind, thread_id, title, detail) VALUES (?, ?, ?, ?, ?)", at, ev.kind, ev.threadId, ev.title ?? null, ev.detail === undefined ? null : JSON.stringify(ev.detail));
			if (ev.kind === "turn_ended" || ev.kind === "needs_you") this.alert(ev);
		}
		sql.exec("DELETE FROM events WHERE cursor <= (SELECT MAX(cursor) FROM events) - ?", EVENTS_KEEP);
		for (const w of [...this.waiters]) w.check();
	}

	private alert(ev: Omit<AccountEvent, "cursor" | "at">) {
		const url = this.env.ALERT_WEBHOOK_URL;
		if (!url) return;
		const body = { kind: ev.kind, threadId: ev.threadId, title: ev.title, url: `${this.env.AMP_URL}/threads/${ev.threadId}`, detail: ev.detail };
		this.ctx.waitUntil(fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.body?.cancel(), () => {}));
	}
}
