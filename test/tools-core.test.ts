// Core tools that need no Durable Object: list, read, send, update (pin), raw HTTP, gate refusal, error mapping.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { ampInternal, ampPath, callTool, mockFetch } from "./helpers";

const A = "T-01a16702-3202-73fb-8f52-e4498ccd3721";
const B = "T-01a166e9-3fa0-77ca-b925-383e88ba52ac";
const C = "T-01a166e8-b09e-76ba-96d1-b0e3ec3d1640";
const USER = "user_01EXAMPLE00000000000000000";

let restore: (() => void) | undefined;
afterEach(() => {
	restore?.();
	restore = undefined;
});
function mock(...routes: Parameters<typeof mockFetch>) {
	const m = mockFetch(...routes);
	restore = m.restore;
	return m;
}

const credentials = ampPath("POST", "/api/user-actor-credentials", (_req, body) => ({ poolName: "k8s", userId: USER, wsToken: `ua-${body.capability}` }));
const userActorAction = (name: string, output: (body: any) => unknown) =>
	ampPath("POST", `/actors/gateway/userActor/action/${name}`, (_req, body) => ({ output: output(body) }));

// listThreads rows in the S2 shape; getRecentThreads statuses in the S2/W5 shape.
const listThreads = () => ({
	threads: [
		{ id: A, v: 106, title: "Rename add to add_numbers", userLastInteractedAt: 1792730224730, archived: true, pinned: false, labels: ["android-spike"] },
		{ id: B, v: 29, title: "android-design-probe", userLastInteractedAt: 1792727926622, archived: false, pinned: false },
		{ id: C, v: 3, title: "Deploy notes", userLastInteractedAt: 1792727000000, archived: false, pinned: false, labels: [{ id: "x", name: "ops" }] },
	],
});
const recent = [
	{ threadId: B, state: "tool_use", executorConnected: true, hasUnreadMessages: false, indicator: { kind: "action-required", description: "Approval Required", observedAt: "Tue, 01 Dec 2026 05:54:52 GMT" }, updatedAt: "2026-10-23T04:03:20.517Z" },
	{ threadId: A, state: "idle", executorConnected: false, hasUnreadMessages: true, indicator: null, updatedAt: "2026-10-23T04:38:18.989Z" },
];

describe("amp_list_threads", () => {
	it("merges live status by threadId and maps needsYou", async () => {
		const m = mock(ampInternal({ listThreads }), credentials, userActorAction("getRecentThreads", () => recent));
		const r = await callTool("amp_list_threads", {});
		expect(r.isError).toBe(false);
		const byId = Object.fromEntries(r.json.threads.map((t: any) => [t.id, t]));
		expect(byId[A]).toMatchObject({ state: "idle", unread: true, needsYou: false, archived: true, labels: ["android-spike"], url: `${env.AMP_URL}/threads/${A}` });
		expect(byId[B]).toMatchObject({ state: "tool_use", unread: false, needsYou: "Approval Required", archived: false });
		expect(byId[C]).toMatchObject({ state: null, needsYou: false, labels: ["ops"] });
		const actorCall = m.calls.find((c) => c.url.includes("/userActor/action/getRecentThreads"))!;
		expect(actorCall.body).toEqual({ args: [{ limit: 50 }] });
		expect(new URL(actorCall.url).searchParams.get("rvt-key")).toBe(USER);
		const listCall = m.calls.find((c) => c.url.includes("/api/internal"))!;
		expect(listCall.body.params).toMatchObject({ limit: 25, includeArchived: true });
	});

	it("filters by case-insensitive title query, labels, and archived", async () => {
		mock(ampInternal({ listThreads: () => listThreads().threads }), credentials, userActorAction("getRecentThreads", () => recent));
		const q = await callTool("amp_list_threads", { query: "DESIGN" });
		expect(q.json.threads.map((t: any) => t.id)).toEqual([B]);
		const l = await callTool("amp_list_threads", { labels: ["ops"] });
		expect(l.json.threads.map((t: any) => t.id)).toEqual([C]);
		const a = await callTool("amp_list_threads", { archived: false });
		expect(a.json.threads.map((t: any) => t.id)).toEqual([B, C]);
	});
});

// Messages 11-13 and 15 copied from captures/s09-transcript.jsonl and s06-rpc.jsonl (getThreadTail).
const transcript = [
	{ role: "user", readAt: null, content: [{ run: { result: { output: "first-done\n", exitCode: 0 }, status: "done" }, type: "tool_result", toolUseID: "TU-034kiA66DU3PEgdnjCtjD7" }], createdAt: "2026-10-23T04:26:59.951Z", messageId: 11, protocolMessageID: "M-034kiAVKrtwrJS0aOwqyGR", protocolMessageVersion: 0 },
	{ meta: { steer: true, sentAt: 1792729620065 }, role: "user", readAt: null, content: [{ text: "Also, after that, run `python3 --version` and include the result.", type: "text" }], createdAt: "2026-10-23T04:27:00.065Z", messageId: 12, protocolMessageID: "M-0o1C7SNoog8K2WNwCtkLQ8", protocolMessageVersion: 0 },
	{ role: "assistant", state: { type: "complete", stopReason: "tool_use" }, readAt: null, content: [{ id: "TU-034kiAZ1qf1zOMhDRiKuq7", name: "shell_command", type: "tool_use", input: { command: "python3 --version", workdir: "/private/tmp/amp-scratch" }, complete: true, blockState: "complete" }], createdAt: "2026-10-23T04:27:02.431Z", messageId: 13, protocolMessageID: "M-034kiAVwIlsDeq5Uwv1znE", protocolMessageVersion: 1 },
	{ role: "assistant", state: { type: "complete", stopReason: "end_turn" }, readAt: null, content: [{ type: "thinking", provider: "fireworks", thinking: "Report both results.", signature: "", blockState: "complete" }, { text: "Both commands completed:\n\n- `sleep 15 && echo first-done` → output: `first-done`\n- `python3 --version` → `Python 3.12.0`", type: "text", blockState: "complete" }], createdAt: "2026-10-23T04:27:05.942Z", messageId: 15, protocolMessageID: "M-034kiAak6S0JQZzZ1yZHxo", protocolMessageVersion: 1 },
];

describe("amp_read_thread", () => {
	it("renders the tail as compact Markdown and omits thinking", async () => {
		const m = mock(ampInternal({ getThreadTail: () => ({ thread: { id: A, title: "Rename", data: { messages: [] } }, messages: transcript, hasMoreBefore: true }) }));
		const r = await callTool("amp_read_thread", { threadId: A, limit: 4 });
		expect(r.isError).toBe(false);
		expect(m.calls[0]!.body).toEqual({ method: "getThreadTail", params: { thread: A, limit: 4 } });
		expect(r.text).toContain("### [12] user · M-0o1C7SNoog8K2WNwCtkLQ8\nAlso, after that, run `python3 --version` and include the result.");
		expect(r.text).toContain('### [13] assistant · M-034kiAVwIlsDeq5Uwv1znE\n→ tool shell_command({"command":"python3 --version","workdir":"/private/tmp/amp-scratch"})');
		expect(r.text).toContain("← result [done] exit 0: first-done");
		expect(r.text).toContain("- `python3 --version` → `Python 3.12.0`");
		expect(r.text).not.toContain("Report both results.");
		expect(r.text).toContain("hasMoreBefore: true");
		expect(r.text).toContain("firstMessageIndex: 11");
	});

	it("pages forward with getThreadMessagesPage", async () => {
		const m = mock(ampInternal({ getThreadMessagesPage: () => ({ messages: transcript.slice(0, 2), nextMessageIndex: 13 }) }));
		const r = await callTool("amp_read_thread", { threadId: A, fromIndex: 11, limit: 2 });
		expect(m.calls[0]!.body).toEqual({ method: "getThreadMessagesPage", params: { thread: A, fromIndex: 11, limit: 2 } });
		expect(r.text).toContain("nextMessageIndex: 13");
	});
});

describe("amp_send", () => {
	it("sends one socketless rpc POST with the minted wsToken and a stable messageId per idempotencyKey", async () => {
		let n = 0;
		const m = mock(
			ampPath("POST", "/api/thread-actors", (_req, body) => ({ threadId: body.threadId, userId: USER, threadVersion: 64, wsToken: `ws-${++n}`, capability: "write" })),
			ampPath("POST", "/actors/gateway/threadActor/request/rpc", () => ({ jsonrpc: "2.0", id: "x", result: { ok: true } })),
		);
		const args = { threadId: A, text: "hello", idempotencyKey: "k-1", attachments: ["https://ampcode.com/user-content/a.png"] };
		const r1 = await callTool("amp_send", args);
		const r2 = await callTool("amp_send", args);
		expect(r1.isError).toBe(false);
		const rpcs = m.calls.filter((c) => c.url.includes("/actors/gateway/threadActor/request/rpc"));
		expect(rpcs).toHaveLength(2);
		expect(rpcs.every((c) => c.method === "POST")).toBe(true);
		expect(new URL(rpcs[0]!.url).searchParams.get("rvt-key")).toBe(A);
		expect(JSON.parse(rpcs[0]!.headers.get("x-rivet-conn-params")!)).toEqual({ wsToken: "ws-1", transport: "json-rpc" });
		expect(JSON.parse(rpcs[1]!.headers.get("x-rivet-conn-params")!).wsToken).toBe("ws-2");
		expect(rpcs[0]!.body.method).toBe("client_append_user_msg");
		expect(rpcs[0]!.body.params.content).toEqual([
			{ type: "text", text: "hello" },
			{ type: "image", source: { type: "url", url: "https://ampcode.com/user-content/a.png" } },
		]);
		expect(rpcs[0]!.body.params.messageId).toMatch(/^M-/);
		expect(rpcs[1]!.body.params.messageId).toBe(rpcs[0]!.body.params.messageId);
		expect(r1.json.messageId).toBe(rpcs[0]!.body.params.messageId);
		expect(typeof r1.json.sentAt).toBe("number");
		expect(r1.json.hint).toContain("amp_wait");
		// Nothing else: no websocket, no other Amp call.
		expect(m.calls.filter((c) => !c.url.includes("/api/thread-actors") && !c.url.includes("/request/rpc"))).toHaveLength(0);
	});
});

describe("amp_update_thread", () => {
	it("unpins with the write-capability setThreadPinned user action", async () => {
		const m = mock(credentials, userActorAction("setThreadPinned", () => ({ threadId: A, pinned: false })));
		const r = await callTool("amp_update_thread", { threadId: A, pinned: false });
		expect(r.isError).toBe(false);
		expect(r.json.pinned.ok).toBe(true);
		expect(m.calls.find((c) => c.url.endsWith("/api/user-actor-credentials"))!.body).toEqual({ capability: "write" });
		const action = m.calls.find((c) => c.url.includes("/action/setThreadPinned"))!;
		expect(action.body).toEqual({ args: [{ threadId: A, pinned: false }] });
		expect(JSON.parse(action.headers.get("x-rivet-conn-params")!)).toEqual({ type: "user", wsToken: "ua-write" });
		expect(m.calls.some((c) => c.url.includes("/api/internal"))).toBe(false);
	});
});

describe("amp_mark_read", () => {
	it("marks read and unread with the internal markThreadRead/markThreadUnread methods, not the thread socket", async () => {
		const m = mock(ampInternal({ markThreadRead: () => ({}), markThreadUnread: () => ({}) }));
		expect((await callTool("amp_mark_read", { threadId: A, unread: true })).isError).toBe(false);
		expect((await callTool("amp_mark_read", { threadId: A })).isError).toBe(false);
		expect(m.calls.map((c) => c.body)).toEqual([
			{ method: "markThreadUnread", params: { threadID: A } },
			{ method: "markThreadRead", params: { threadID: A } },
		]);
	});
});

describe("amp_http", () => {
	it("refuses a path outside /api/ and /user-content/ without fetching", async () => {
		const m = mock();
		const r = await callTool("amp_http", { method: "GET", path: "/settings" });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("BAD_PATH");
		expect(m.calls).toHaveLength(0);
	});
});

describe("amp_answer_gate", () => {
	it("refuses an Allow All answer without any fetch", async () => {
		const m = mock();
		const r = await callTool("amp_answer_gate", { threadId: A, gateId: "p-1-6", result: "Allow All for Every Session" });
		expect(r.isError).toBe(true);
		expect(r.text).toMatch(/Allow All/);
		expect(m.calls).toHaveLength(0);
	});
});

describe("errors", () => {
	it("turns an Amp error envelope into a tool error naming the code", async () => {
		mock((req) => (new URL(req.url).pathname === "/api/internal" ? Response.json({ ok: false, error: { code: "THREAD_ARCHIVED", message: "Thread is archived" } }, { status: 400 }) : undefined));
		const r = await callTool("amp_delete_thread", { threadId: A });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("THREAD_ARCHIVED");
		expect(r.text).toContain("Thread is archived");
	});

	it("reports that AMP_PAT was rejected on a 401", async () => {
		mock((req) => (new URL(req.url).pathname === "/api/internal" ? Response.json({ error: "unauthorized" }, { status: 401 }) : undefined));
		const r = await callTool("amp_list_projects", {});
		expect(r.isError).toBe(true);
		expect(r.text).toContain("AMP_PAT");
		expect(r.text).toContain("401");
	});
});
