import { env } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { deriveEvents, type Account } from "../src/sessions/account";
import { fakeGateway, inDurableObject, rejection, userActor, type FakeGateway } from "./fake-gateway";

let gw: FakeGateway | undefined;
afterEach(() => {
	gw?.restore();
	gw = undefined;
});

let seq = 0;
const account = () => env.ACCOUNT.get(env.ACCOUNT.idFromName(`acct-${Date.now()}-${seq++}`)) as unknown as Account & DurableObjectStub;

const SINCE = Date.parse("2026-12-01T10:00:00Z");
const summary = (o: Record<string, unknown>) => ({ title: "T", executorConnected: true, indicator: null, updatedAt: "2026-12-01T09:00:00Z", ...o });

describe("wait", () => {
	it("an idle thread whose turn ended before sinceMs does not match; a later idle event does", async () => {
		gw = fakeGateway({ user: userActor({ recent: [summary({ threadId: "T-a", state: "idle", lastTurnEndedAt: "2026-12-01T09:59:59Z" })] }) });
		const stub = account();
		const waiting = stub.wait({ threadIds: ["T-a"], until: "idle", timeoutSeconds: 5, sinceMs: SINCE });
		await gw.until(() => gw!.userSockets()[0]?.frames.length! >= 3, "user socket setup");
		const sock = gw.userSockets()[0]!;
		sock.event("threadStatusUpdated", { threadId: "T-a", state: "working", currentTurnStartedAt: "2026-12-01T10:00:01Z" });
		sock.later(20, () => sock.event("threadStatusUpdated", { threadId: "T-a", state: "idle", lastTurnEndedAt: "2026-12-01T10:00:05Z" }));
		const out = await waiting;
		expect(out.timedOut).toBe(false);
		expect(out.matched.map((s) => s.threadId)).toEqual(["T-a"]);
		// Merge keeps fields the event left out.
		expect(out.matched[0]).toMatchObject({ title: "T", executorConnected: true, state: "idle", lastTurnEndedAt: "2026-12-01T10:00:05Z" });

		const frames = sock.clientFrames();
		expect(frames.slice(0, 2).map((f) => f.body.val.eventName)).toEqual(["threadStatusUpdated", "feedItemUpdated"]);
		expect(frames[2].body).toEqual({ tag: "ActionRequest", val: { id: 1, name: "getRecentThreads", args: [{ limit: 50 }] } });
		expect(sock.connParams).toEqual({ type: "user", wsToken: "ws-user" });
		expect(sock.protocols[1]).toBe("rivet_encoding.json");
		expect(sock.key).toBe("user_test");
		expect(sock.frames.some((f) => f.text === "ping")).toBe(false);
	});

	it("returns at once when a watched thread already matches", async () => {
		gw = fakeGateway({ user: userActor({ recent: [summary({ threadId: "T-b", state: "idle", lastTurnEndedAt: "2026-12-01T10:00:05Z" })] }) });
		const t0 = Date.now();
		const out = await account().wait({ threadIds: ["T-b"], until: "any", timeoutSeconds: 5, sinceMs: SINCE });
		expect(out.timedOut).toBe(false);
		expect(Date.now() - t0).toBeLessThan(1000);
	});

	it("times out with the current statuses", async () => {
		gw = fakeGateway({ user: userActor({ recent: [summary({ threadId: "T-c", state: "working" })] }) });
		const out = await account().wait({ threadIds: ["T-c"], until: "idle", timeoutSeconds: 0.2 });
		expect(out).toMatchObject({ timedOut: true, matched: [], statuses: [{ threadId: "T-c", state: "working" }] });
	});

	it("until gate matches an action-required indicator on any thread", async () => {
		gw = fakeGateway({ user: userActor({ recent: [summary({ threadId: "T-d", state: "tool_use" }), summary({ threadId: "T-e", state: "idle" })] }) });
		const stub = account();
		const waiting = stub.wait({ until: "gate", timeoutSeconds: 5 });
		await gw.until(() => gw!.userSockets()[0]?.frames.length! >= 3, "user socket setup");
		gw.userSockets()[0]!.event("threadStatusUpdated", { threadId: "T-d", indicator: { kind: "action-required", description: "Approval Required", observedAt: "Tue, 01 Dec 2026 10:00:00 GMT" } });
		const out = await waiting;
		expect(out.matched.map((s) => s.threadId)).toEqual(["T-d"]);
	});
});

describe("events", () => {
	it("records turn_ended and needs_you with increasing cursors, and filters by cursor", async () => {
		gw = fakeGateway({ user: userActor({ recent: [summary({ threadId: "T-f", state: "working" })] }) });
		const stub = account();
		const first = await stub.events();
		expect(first.events).toEqual([]);
		const sock = gw.userSockets()[0]!;
		sock.event("threadStatusUpdated", { threadId: "T-f", state: "tool_use", indicator: { kind: "action-required", description: "Pick" } });
		sock.event("threadStatusUpdated", { threadId: "T-f", state: "idle", indicator: null, lastTurnEndedAt: "2026-12-01T10:00:05Z" });
		await gw.until(() => sock.frames.length >= 3, "events");
		await new Promise((r) => setTimeout(r, 50));
		const second = await stub.events(first.cursor);
		expect(second.events.map((e) => [e.kind, e.threadId])).toEqual([
			["needs_you", "T-f"],
			["turn_ended", "T-f"],
		]);
		expect(second.events[1]!.cursor).toBeGreaterThan(second.events[0]!.cursor);
		expect(second.cursor).toBe(second.events[1]!.cursor);
		expect((await stub.events(second.cursor)).events).toEqual([]);
		// One socket served every call.
		expect(gw.userSockets()).toHaveLength(1);
	});

	it("reconcile after a reconnect synthesizes turn_ended from an advanced lastTurnEndedAt", async () => {
		let recent = [summary({ threadId: "T-g", state: "working", lastTurnEndedAt: "2026-12-01T09:00:00Z" })];
		gw = fakeGateway({ user: userActor({ recent: () => recent }) });
		const stub = account();
		await stub.statuses();
		gw.userSockets()[0]!.close(1011, "server went away");
		await gw.until(() => gw!.userSockets()[0]!.closedBy !== null, "close");
		recent = [summary({ threadId: "T-g", state: "idle", lastTurnEndedAt: "2026-12-01T10:30:00Z" })];
		const statuses = await stub.statuses(["T-g"]);
		expect(statuses[0]).toMatchObject({ state: "idle" });
		expect(gw.userSockets()).toHaveLength(2);
		const ev = await stub.events(0);
		expect(ev.events.map((e) => e.kind)).toEqual(["turn_ended"]);
	});

	it("posts turn_ended and needs_you alerts to ALERT_WEBHOOK_URL", async () => {
		const posted: any[] = [];
		gw = fakeGateway({
			user: userActor({ recent: [summary({ threadId: "T-h", state: "working" })] }),
			routes: [(req, body) => (req.url === "https://hook.test/x" ? (posted.push(body), new Response("ok")) : undefined)],
		});
		const prev = env.ALERT_WEBHOOK_URL;
		(env as any).ALERT_WEBHOOK_URL = "https://hook.test/x";
		try {
			const stub = account();
			await stub.events();
			gw.userSockets()[0]!.event("threadStatusUpdated", { threadId: "T-h", state: "idle", title: "Fix CI" });
			await gw.until(() => posted.length === 1, "webhook post");
			expect(posted[0]).toEqual({ kind: "turn_ended", threadId: "T-h", title: "Fix CI", url: `${env.AMP_URL}/threads/T-h`, detail: {} });
		} finally {
			(env as any).ALERT_WEBHOOK_URL = prev;
		}
	});
});

describe("socket lifetime", () => {
	it("the idle alarm keeps the user socket until 120 s after last use, then closes it", async () => {
		gw = fakeGateway({ user: userActor({ recent: [] }) });
		const stub = account();
		await stub.statuses();
		expect(gw.userSockets()[0]!.closedBy).toBeNull();
		// The alarm is set 2 min ahead; running it early keeps the socket until the deadline.
		await runDurableObjectAlarm(stub);
		expect(gw.userSockets()[0]!.closedBy).toBeNull();
		await inDurableObject(stub, (a) => {
			a.lastUse = 0;
		});
		await runDurableObjectAlarm(stub);
		await gw.expectAllClosed();
	});
});

describe("deriveEvents", () => {
	it("derives each kind from one transition", () => {
		const base = { threadId: "T", title: "x" };
		expect(deriveEvents({ ...base, state: "idle" }, { ...base, state: "working" }).map((e) => e.kind)).toEqual(["working"]);
		expect(deriveEvents({ ...base, state: "working" }, { ...base, state: "error" }).map((e) => e.kind)).toEqual(["error"]);
		expect(deriveEvents({ ...base, state: "idle", executorConnected: true }, { ...base, state: "idle", executorConnected: false }).map((e) => e.kind)).toEqual(["executor"]);
		// First sight of a thread is not a change, except a pending gate.
		expect(deriveEvents(undefined, { ...base, state: "idle" })).toEqual([]);
		expect(deriveEvents(undefined, { ...base, state: "tool_use", indicator: { kind: "action-required" } }).map((e) => e.kind)).toEqual(["needs_you"]);
	});
});

describe("audit, drift, m2m", () => {
	it("keeps audit rows newest first and counts drift keys", async () => {
		const stub = account();
		await stub.audit({ tool: "amp_send", threadId: "T-1", ok: true, via: "static", ms: 12 });
		await stub.audit({ tool: "amp_wait", ok: false, via: "oauth", ms: 3 });
		const log = await stub.auditLog(10);
		expect(log.map((r) => [r.tool, r.ok, r.threadId])).toEqual([
			["amp_wait", false, undefined],
			["amp_send", true, "T-1"],
		]);
		await stub.noteDrift("event:new_thing");
		await stub.noteDrift("event:new_thing");
		await stub.noteDrift("gate:ui.color");
		expect(await stub.drift()).toEqual({ "event:new_thing": 2, "gate:ui.color": 1 });
	});

	it("m2mToken without credentials throws a clear error", async () => {
		expect((await rejection(account(), (s) => s.m2mToken())).message).toMatch(/AMP_M2M_CLIENT_ID/);
	});

	it("m2mToken posts client credentials once and caches the token", async () => {
		const seen: { auth: string | null; body: unknown }[] = [];
		gw = fakeGateway({
			routes: [
				(req, body) => {
					if (req.url !== "https://auth.ampcode.com/oauth2/token") return undefined;
					seen.push({ auth: req.headers.get("authorization"), body });
					return Response.json({ access_token: "m2m-1", token_type: "bearer", expires_in: 3600 });
				},
			],
		});
		(env as any).AMP_M2M_CLIENT_ID = "cid";
		(env as any).AMP_M2M_CLIENT_SECRET = "sec";
		try {
			const stub = account();
			expect(await stub.m2mToken()).toBe("m2m-1");
			expect(await stub.m2mToken()).toBe("m2m-1");
			expect(seen).toHaveLength(1);
			expect(seen[0]!.auth).toBe(`Basic ${btoa("cid:sec")}`);
			expect(seen[0]!.body).toBe("grant_type=client_credentials&resource=https%3A%2F%2Fampcode.com%2Fapi%2Fv2");
		} finally {
			delete (env as any).AMP_M2M_CLIENT_ID;
			delete (env as any).AMP_M2M_CLIENT_SECRET;
		}
	});
});
