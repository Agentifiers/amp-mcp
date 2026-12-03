import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { parseExecOutput, type ThreadSession } from "../src/sessions/thread-session";
import { callTool } from "./helpers";
import { APPROVAL_OPTIONS, burst, fakeGateway, NO_RESPONSE, rejection, threadActor, uiRequest, type FakeGateway, type FakeSocket } from "./fake-gateway";

let gw: FakeGateway | undefined;
afterEach(() => {
	gw?.restore();
	gw = undefined;
});

let seq = 0;
function session() {
	const threadId = `T-test-${Date.now()}-${seq++}`;
	// RPC return types of the DO collapse to never for `unknown` fields, so call through the class type as index.ts does.
	return { threadId, stub: env.THREAD_SESSION.get(env.THREAD_SESSION.idFromName(threadId)) as unknown as ThreadSession };
}

const notifications = (s: FakeSocket, method: string) => s.clientFrames().filter((f) => f.method === method && f.id === undefined);

describe("state", () => {
	it("resumes at the grant version first, folds a mixed bare and JSON-RPC burst, and closes the socket", async () => {
		const pending = uiRequest({ requestId: "p-1-7", options: APPROVAL_OPTIONS, message: "Bash: rm -rf build", toolUseId: "TU-7" });
		const responded = uiRequest({ requestId: "p-1-6", options: APPROVAL_OPTIONS, status: "responded" });
		const question = uiRequest({ requestId: "server-tool-ui-TU-9-ab", requester: "server-tool", title: "Pick a fruit", options: ["Apple", "Allow All bananas"], toolUseId: "TU-9" });
		gw = fakeGateway({
			thread: threadActor({
				observers: { count: 1, observers: [], hasExecutor: false },
				burst: [
					burst.title("Old title"),
					{ type: "executor_status", status: "failed", details: { reasonCode: "executor_disconnected" } },
					{ type: "queued_messages", messages: [{ id: "q1" }] },
					{ type: "thread_settings", settings: { a: 1 } },
					{ type: "error_set", seq: 3, error: { code: "MODEL_PROVIDER_ERROR" } },
					burst.agentState("tool_use", false),
					burst.snapshot([responded, pending, question]),
					{ jsonrpc: "2.0", method: "thread_title", params: { title: "New title" } },
					{ jsonrpc: "2.0", method: "discussion_typing", params: {} },
				],
			}),
		});
		const { threadId, stub } = session();
		const s = await stub.state(threadId);

		expect(s.version).toBe(7);
		expect(s.title).toBe("New title");
		expect(s.agentState).toBe("tool_use");
		expect(s.observers).toEqual({ count: 1, observers: [], hasExecutor: false });
		expect(s.executorStatus?.status).toBe("failed");
		expect(s.queuedMessages).toEqual([{ id: "q1" }]);
		expect(s.settings).toEqual({ a: 1 });
		expect(s.activeError).toEqual({ code: "MODEL_PROVIDER_ERROR" });
		expect(s.gates.map((g) => [g.gateId, g.kind])).toEqual([
			["p-1-7", "approval"],
			["server-tool-ui-TU-9-ab", "question"],
		]);
		const approval = s.gates[0]!;
		expect(approval.options).toEqual(["Allow Once", "Reject with feedback"]);
		expect(approval.toolUseId).toBe("TU-7");
		expect(approval.message).toBe("Bash: rm -rf build");
		// Only approvals drop "Allow All…" options; a question's options are passed through.
		expect(s.gates[1]!.options).toEqual(["Apple", "Allow All bananas"]);

		const sock = gw.threadSockets(threadId)[0]!;
		expect(sock.frames[0]!.json).toMatchObject({ jsonrpc: "2.0", method: "client_resume", params: { version: 7 } });
		expect(sock.frames[0]!.json.id).toMatch(/^thread-client-\d+-\d+$/);
		expect(sock.connParams).toEqual({ wsToken: "ws-test", clientApplication: { type: "cli", name: "amp-mcp", version: "0.1.0" }, interactiveClient: true, transport: "json-rpc" });
		expect(sock.protocols.slice(0, 3)).toEqual(["rivet", "rivet_encoding.bare", "rivet_skip_ready_wait"]);
		await gw.expectAllClosed();
		expect(sock.closedBy?.code).toBe(1000);
	});

	it("closes the socket when the method fails", async () => {
		gw = fakeGateway({ thread: threadActor({ onRequest: { client_resume: () => { throw { code: -32000, message: "ACTOR_STOPPING" }; } } }) });
		const { threadId, stub } = session();
		expect((await rejection(stub, (s) => s.state(threadId))).message).toMatch(/ACTOR_STOPPING/);
		await gw.expectAllClosed();
	});

	it("records frames with tokens redacted", async () => {
		gw = fakeGateway({ thread: threadActor({ burst: [{ type: "tunnel_credentials", token: "secret-tunnel", gatewayURL: "x" }] }) });
		const { threadId, stub } = session();
		await stub.state(threadId);
		const frames = await stub.frames(threadId);
		expect(frames.length).toBeGreaterThan(3);
		expect(JSON.stringify(frames)).not.toContain("secret-tunnel");
		expect(JSON.stringify(frames)).not.toContain("ws-test");
		const later = await stub.frames(threadId, frames[2]!.n);
		expect(later[0]!.n).toBe(frames[3]!.n);
	});
});

describe("rpc", () => {
	it("awaitResult ignores a result for another requestId and returns the matching notification", async () => {
		gw = fakeGateway({
			thread: threadActor({
				onRequest: {
					client_git_command: (p, sock, id) => {
						sock.respond(id, { ok: true });
						sock.notify("client_git_command_result", { requestId: "someone-else", ok: true, stdout: "WRONG" });
						sock.later(20, () => sock.notify("client_git_command_result", { requestId: p.requestId, ok: true, exitCode: 0, stdout: "M calc.py" }));
						return NO_RESPONSE;
					},
				},
			}),
		});
		const { threadId, stub } = session();
		const out = await stub.rpc({ threadId, method: "client_git_command", params: { operation: { type: "status" } }, awaitResult: true, timeoutMs: 2000 });
		expect(out.receipt).toEqual({ ok: true });
		expect(out.result).toMatchObject({ ok: true, stdout: "M calc.py" });
		expect(out.hasExecutor).toBe(true);
		const req = gw.threadSockets(threadId)[0]!.clientFrames().find((f) => f.method === "client_git_command");
		expect(typeof req.params.requestId).toBe("string");
		expect(req.params.operation).toEqual({ type: "status" });
		await gw.expectAllClosed();
	});

	it("maps a _v2 method to its _result notification name", async () => {
		gw = fakeGateway({
			thread: threadActor({
				onRequest: {
					client_filesystem_read_file_v2: (p, sock) => {
						sock.later(5, () => sock.notify("client_filesystem_read_file_result", { requestId: p.requestId, ok: true, contentBase64: "aGk=" }));
					},
				},
			}),
		});
		const { threadId, stub } = session();
		const out = await stub.rpc({ threadId, method: "client_filesystem_read_file_v2", params: { path: "a", requestId: "mine" }, awaitResult: true, timeoutMs: 2000 });
		expect(out.result).toEqual({ requestId: "mine", ok: true, contentBase64: "aGk=" });
	});

	it("a JSON-RPC error response throws with the actor's code", async () => {
		gw = fakeGateway({ thread: threadActor({ onRequest: { client_git_command: () => { throw { code: -32602, message: "Invalid method params" }; } } }) });
		const { threadId, stub } = session();
		expect((await rejection(stub, (s) => s.rpc({ threadId, method: "client_git_command", params: {}, awaitResult: true, timeoutMs: 2000 }))).message).toMatch("-32602: Invalid method params");
		await gw.expectAllClosed();
	});

	it("returns timedOut when the result never comes", async () => {
		gw = fakeGateway();
		const { threadId, stub } = session();
		const out = await stub.rpc({ threadId, method: "client_git_command", params: {}, awaitResult: true, timeoutMs: 100 });
		expect(out).toMatchObject({ receipt: { ok: true }, timedOut: true });
		await gw.expectAllClosed();
	});

	it("without an executor and wake false, fails fast and says to pass wake:true", async () => {
		gw = fakeGateway({ thread: threadActor({ observers: { count: 1, observers: [], hasExecutor: false } }) });
		const { threadId, stub } = session();
		const t0 = Date.now();
		expect((await rejection(stub, (s) => s.rpc({ threadId, method: "client_filesystem_read_directory_v2", params: { path: "." }, awaitResult: true }))).message).toMatch(/wake:true/);
		expect(Date.now() - t0).toBeLessThan(2000);
		expect(gw.threadSockets(threadId)[0]!.clientFrames().map((f) => f.method)).toEqual(["client_resume"]);
		await gw.expectAllClosed();
	});

	it("with wake true, spawns with executorDemand optional, waits for hasExecutor, then proceeds", async () => {
		gw = fakeGateway({
			thread: threadActor({
				observers: { count: 1, observers: [], hasExecutor: false },
				burst: [{ type: "executor_status", status: "failed", message: "Executor disconnected", details: { reasonCode: "executor_disconnected" } }],
				onRequest: {
					client_spawn_executor: (_p, sock) => {
						sock.later(10, () => sock.notify("executor_status", { status: "starting" }));
						sock.later(30, () => sock.notify("observers", { count: 1, observers: [], hasExecutor: true, executorType: "sandbox" }));
					},
					client_git_command: (p, sock) => {
						sock.later(5, () => sock.notify("client_git_command_result", { requestId: p.requestId, ok: true }));
					},
				},
			}),
		});
		const { threadId, stub } = session();
		const out = await stub.rpc({ threadId, method: "client_git_command", params: {}, awaitResult: true, wake: true, timeoutMs: 2000 });
		expect(out.result).toMatchObject({ ok: true });
		expect(out.hasExecutor).toBe(true);
		const methods = gw.threadSockets(threadId)[0]!.clientFrames().map((f) => f.method);
		expect(methods).toEqual(["client_resume", "client_spawn_executor", "client_git_command"]);
		const spawn = gw.threadSockets(threadId)[0]!.clientFrames()[1];
		expect(spawn.params.executorDemand).toBe("optional");
		expect(spawn.params.executor).toBeUndefined();
		expect(typeof spawn.params.requestId).toBe("string");
		await gw.expectAllClosed();
	});
});

describe("amp_edit_message", () => {
	it("sends an E- editId and a fresh M- replacementMessageId, which Amp's schema requires", async () => {
		const id22 = /^[0-9A-Za-z]{22}$/;
		gw = fakeGateway({
			thread: threadActor({
				onRequest: {
					client_edit_message: (p) => {
						if (!(p.editId.startsWith("E-") && id22.test(p.editId.slice(2)))) throw { code: -32602, message: "Invalid method params" };
						return { ok: true };
					},
				},
			}),
		});
		const threadId = `T-test-edit-${Date.now()}`;
		const r = await callTool("amp_edit_message", { threadId, messageId: "M-cmjUIuE9u1Kp9OBsZihVUW", text: "Reply with exactly: EDITED" });
		expect(r.isError).toBe(false);
		const sent = gw.threadSockets(threadId)[0]!.clientFrames().find((f) => f.method === "client_edit_message")!.params;
		expect(sent.messageId).toBe("M-cmjUIuE9u1Kp9OBsZihVUW");
		expect(sent.replacementMessageId).toMatch(/^M-[0-9A-Za-z]{22}$/);
		expect(sent.content).toEqual([{ type: "text", text: "Reply with exactly: EDITED" }]);
		await gw.expectAllClosed();
	});
});

describe("spawn", () => {
	it("reports a failed executor_status as not connected", async () => {
		gw = fakeGateway({
			thread: threadActor({
				observers: { count: 1, observers: [], hasExecutor: false },
				onRequest: { client_spawn_executor: (_p, sock) => sock.later(5, () => sock.notify("executor_status", { status: "failed", message: "runner offline" })) },
			}),
		});
		const { threadId, stub } = session();
		const out = await stub.spawn(threadId, { type: "runner", runnerId: "r1", workingDirectory: "/w" }, undefined, 2000);
		expect(out).toEqual({ connected: false, status: { status: "failed", message: "runner offline" } });
		expect(gw.threadSockets(threadId)[0]!.clientFrames()[1].params.executor).toEqual({ type: "runner", runnerId: "r1", workingDirectory: "/w" });
		await gw.expectAllClosed();
	});
});

describe("answerGate", () => {
	const approval = uiRequest({ requestId: "p-9-6", options: APPROVAL_OPTIONS, toolUseId: "TU-abc" });

	function gateActor(onAnswer: (params: any, sock: FakeSocket) => void) {
		return threadActor({ burst: [burst.snapshot([approval], false)], onNotify: { executor_plugin_message: (p, sock) => onAnswer(p, sock) } });
	}

	it("approve sends exactly the plugin.ui.respond notification with Allow Once and resolves on settled", async () => {
		gw = fakeGateway({
			thread: gateActor((p, sock) => sock.later(10, () => sock.plugin("plugin.ui.request_settled", { request: { ...approval, status: "responded", response: p.message.params.result } }))),
		});
		const { threadId, stub } = session();
		const out = await stub.answerGate(threadId, "p-9-6", { kind: "approve" });
		expect(out).toEqual({ settled: true });
		const sent = notifications(gw.threadSockets(threadId)[0]!, "executor_plugin_message");
		expect(sent).toEqual([
			{ jsonrpc: "2.0", method: "executor_plugin_message", params: { message: { type: "request", id: "plugin-ui-respond-p-9-6-1", method: "plugin.ui.respond", params: { requestId: "p-9-6", result: "Allow Once" } } } },
		]);
		await gw.expectAllClosed();
	});

	it("answers a plugin's ui.confirm approval with true to approve and false to reject", async () => {
		// Shape seen live from a tool.call plugin calling ctx.ui.confirm({title:"Approval Required"}).
		const confirm = uiRequest({ requestId: "p-c-2", method: "ui.confirm", message: "Run: echo hi", toolUseId: "TU-c" });
		for (const [answer, expected] of [[{ kind: "approve" }, true], [{ kind: "reject", feedback: "no" }, false]] as const) {
			gw = fakeGateway({
				thread: threadActor({
					burst: [burst.snapshot([confirm], false)],
					onNotify: { executor_plugin_message: (p, sock) => sock.later(5, () => sock.plugin("plugin.ui.request_settled", { request: { ...confirm, status: "responded", response: p.message.params.result } })) },
				}),
			});
			const { threadId, stub } = session();
			expect(await stub.answerGate(threadId, "p-c-2", answer)).toEqual({ settled: true });
			const sent = notifications(gw.threadSockets(threadId)[0]!, "executor_plugin_message");
			expect(sent.map((f: any) => f.params.message.params.result)).toEqual([expected]);
			await gw.expectAllClosed();
			gw.restore();
		}
	});

	it("reject answers Reject with feedback, then the follow-up ui.input for the same invocation with the feedback", async () => {
		const other = uiRequest({ requestId: "p-9-8", method: "ui.input", title: "Unrelated", toolUseId: "TU-other" });
		const follow = uiRequest({ requestId: "p-9-7", method: "ui.input", title: "Tell Amp what to do differently", toolUseId: "TU-abc" });
		gw = fakeGateway({
			thread: gateActor((p, sock) => {
				const { requestId, result } = p.message.params;
				if (requestId === "p-9-6") {
					sock.plugin("plugin.ui.request_settled", { request: { ...approval, status: "responded", response: result } });
					sock.later(5, () => sock.plugin("plugin.ui.request_added", { request: other }));
					sock.later(15, () => sock.plugin("plugin.ui.request_added", { request: follow }));
				} else if (requestId === "p-9-7") {
					sock.later(5, () => sock.plugin("plugin.ui.request_settled", { request: { ...follow, status: "responded", response: result } }));
				}
			}),
		});
		const { threadId, stub } = session();
		const out = await stub.answerGate(threadId, "p-9-6", { kind: "reject", feedback: "Use git mv instead." }, { timeoutMs: 2000 });
		expect(out.settled).toBe(true);
		expect(out.followUp?.gateId).toBe("p-9-7");
		const results = notifications(gw.threadSockets(threadId)[0]!, "executor_plugin_message").map((f) => [f.params.message.params.requestId, f.params.message.params.result]);
		expect(results).toEqual([
			["p-9-6", "Reject with feedback"],
			["p-9-7", "Use git mv instead."],
		]);
		await gw.expectAllClosed();
	});

	it("reject without a follow-up returns settled true and no followUp", async () => {
		gw = fakeGateway({ thread: gateActor((_p, sock) => sock.plugin("plugin.ui.request_settled", { request: { ...approval, status: "responded" } })) });
		const { threadId, stub } = session();
		expect(await stub.answerGate(threadId, "p-9-6", { kind: "reject", feedback: "no" }, { timeoutMs: 100 })).toEqual({ settled: true });
	});

	it("refuses an Allow All result without opening a socket", async () => {
		gw = fakeGateway({ thread: gateActor(() => {}) });
		const { threadId, stub } = session();
		expect((await rejection(stub, (s) => s.answerGate(threadId, "p-9-6", { kind: "result", value: "Allow All for Every Session" }))).message).toMatch(/dangerouslyAllowAll/);
		expect(gw.sockets).toHaveLength(0);
	});

	it("an unknown gate id throws gate not pending", async () => {
		gw = fakeGateway({ thread: gateActor(() => {}) });
		const { threadId, stub } = session();
		expect((await rejection(stub, (s) => s.answerGate(threadId, "p-nope", { kind: "approve" }))).message).toMatch(/gate not pending.*p-9-6/);
		expect(notifications(gw.threadSockets(threadId)[0]!, "executor_plugin_message")).toHaveLength(0);
		await gw.expectAllClosed();
	});

	it("a gate that a later request_settled removed is not pending", async () => {
		gw = fakeGateway({ thread: threadActor({ burst: [burst.snapshot([approval]), { type: "plugin_message", message: { type: "event", event: "plugin.ui.request_removed", data: { requestId: "p-9-6" } } }] }) });
		const { threadId, stub } = session();
		expect(await stub.listGates(threadId)).toEqual([]);
	});
});

describe("exec", () => {
	/** A fake amp-terminal-v1: ready on open, echoes input, runs the command's markers with exit code 3. */
	function terminalActor(log: string[]) {
		const enc = new TextEncoder();
		return threadActor({
			onNotify: {
				client_executor_relay_data: (p, sock) => {
					const ctl = JSON.parse(atob(p.dataBase64));
					log.push(`json:${ctl.type}`);
					if (ctl.type === "open") sock.relay(p.channelId, JSON.stringify({ type: "ready" }), false);
				},
				client_executor_relay_close: (p) => log.push(`close:${p.channelId.slice(0, 6)}`),
			},
			onRelay: (f, sock) => {
				const text = new TextDecoder().decode(f.payload);
				log.push(f.binary ? `bin:${text.slice(0, 12)}` : `ctl:${text}`);
				if (text === "exit\r") {
					sock.relay(f.channelId, JSON.stringify({ type: "exit", error: "tmux client exited with status 1" }), false);
					sock.notify("client_executor_relay_exit", { channelId: f.channelId });
					return;
				}
				const m = /printf 'AMP-%s-%s-START\\n' (\w+) (\w+);/.exec(text);
				if (!m) return;
				const [, a, b] = m;
				sock.relay(f.channelId, text.replace(/\r$/, "") + "\r\n", true); // the shell echoes the typed line
				const out = enc.encode(`AMP-${a}-${b}-START\r\nh\x1b[32mé\x1b[0mllo 日本\r\nline2\r\n\r\nAMP-${a}-${b}-END-3\r\n$ `);
				const cut = out.indexOf(0xe6) + 1; // split inside 日
				sock.relay(f.channelId, out.subarray(0, 10), true);
				sock.later(5, () => sock.relay(f.channelId, out.subarray(10, cut), true));
				sock.later(10, () => sock.relay(f.channelId, out.subarray(cut), true));
			},
		});
	}

	it("runs a command through the relay and returns only its output and exit code", async () => {
		const log: string[] = [];
		gw = fakeGateway({ thread: terminalActor(log) });
		const { threadId, stub } = session();
		const out = await stub.exec(threadId, "make test", 3000);
		expect(out).toEqual({ output: "héllo 日本\nline2\n", exitCode: 3, timedOut: false, truncated: false });

		const sock = gw.threadSockets(threadId)[0]!;
		const open = sock.clientFrames().find((f) => f.method === "client_executor_relay_open");
		expect(open.id).toBeUndefined();
		expect(open.params).toMatchObject({ service: "amp-terminal-v1", binaryFrames: true });
		expect(open.params.channelId).toMatch(/^relay-[0-9a-f-]{36}$/);
		// The open control goes as JSON; after the actor's first binary frame everything goes binary.
		expect(log[0]).toBe("json:open");
		expect(log.slice(1)).toEqual(["bin:export PAGER", "bin:exit\r", "close:relay-"]);
		const typed = new TextDecoder().decode(sock.frames.find((f) => f.relay?.binary)!.relay!.payload);
		expect(typed).toMatch(/^export PAGER=cat GIT_PAGER=cat; printf/);
		expect(typed).toMatch(/; make test; printf '\\nAMP-%s-%s-END-%d\\n' \w+ \w+ \$\?\r$/);
		await gw.expectAllClosed();
	});

	it("parseExecOutput ignores the echoed command line", () => {
		const raw = "$ printf 'AMP-%s-%s-START\\n' aa bb; ls; printf '\\nAMP-%s-%s-END-%d\\n' aa bb $?\r\nAMP-aa-bb-START\r\nx\r\n\r\nAMP-aa-bb-END-0\r\n";
		expect(parseExecOutput(raw, "aa", "bb")).toEqual({ done: true, output: "x\n", exitCode: 0 });
	});

	it("fails fast without an executor", async () => {
		gw = fakeGateway({ thread: threadActor({ observers: { count: 1, observers: [], hasExecutor: false } }) });
		const { threadId, stub } = session();
		expect((await rejection(stub, (s) => s.exec(threadId, "ls", 1000))).message).toMatch(/wake:true/);
		await gw.expectAllClosed();
	});
});

describe("terminal", () => {
	it("keeps one socket open across calls, reuses it for state, and closes on close", async () => {
		gw = fakeGateway({
			thread: threadActor({
				onNotify: { client_executor_relay_data: (p, sock) => JSON.parse(atob(p.dataBase64)).type === "open" && sock.relay(p.channelId, JSON.stringify({ type: "ready" }), false) },
				onRelay: (f, sock) => {
					if (f.binary) sock.later(5, () => sock.relay(f.channelId, `echo:${new TextDecoder().decode(f.payload)}`, true));
				},
			}),
		});
		const { threadId, stub } = session();
		expect((await stub.terminal({ action: "open", threadId, sessionKey: "k1" })).open).toBe(true);
		const ctl = gw.threadSockets(threadId)[0]!.clientFrames().find((f) => f.method === "client_executor_relay_data");
		expect(JSON.parse(atob(ctl.params.dataBase64))).toEqual({ type: "open", cols: 200, rows: 50, sessionKey: "k1" });
		await stub.terminal({ action: "write", threadId, data: "ls\r" });
		expect(await stub.terminal({ action: "read", threadId, waitMs: 1000 })).toEqual({ open: true, output: "echo:ls" });
		await stub.state(threadId);
		expect(gw.threadSockets(threadId)).toHaveLength(1);
		expect(gw.threadSockets(threadId)[0]!.closedBy).toBeNull();
		expect((await stub.terminal({ action: "close", threadId })).open).toBe(false);
		await gw.expectAllClosed();
	});
});

describe("driftCheck", () => {
	it("resumes the newest thread read-only and posts an alert when the burst lacks observers", async () => {
		const { driftCheck } = await import("../src/sessions/drift");
		const posted: any[] = [];
		const threadId = `T-drift-${Date.now()}`;
		gw = fakeGateway({
			internal: { listThreads: () => ({ threads: [{ id: threadId }] }) },
			thread: threadActor({ onRequest: { client_resume: (p, sock, id) => { sock.respond(id, { replayMessageCount: 0 }); return NO_RESPONSE; } } }),
			routes: [(req, body) => (req.url === "https://hook.test/drift" ? (posted.push(body), new Response("ok")) : undefined)],
		});
		(env as any).ALERT_WEBHOOK_URL = "https://hook.test/drift";
		try {
			await driftCheck(env);
		} finally {
			delete (env as any).ALERT_WEBHOOK_URL;
		}
		expect(posted).toEqual([{ kind: "drift", threadId, error: "the connect burst had no observers object" }]);
		expect(gw.threadSockets(threadId)[0]!.clientFrames().map((f) => f.method)).toEqual(["client_resume"]);
		await gw.expectAllClosed();
	});
});
