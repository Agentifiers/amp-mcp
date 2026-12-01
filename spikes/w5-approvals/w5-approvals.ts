// W5: observe a real tool approval end to end over the thread actor protocol.
//
// Run 1 (captures/w5-run1-timeout.jsonl) showed that on CLI 0.0.1796097671 a runner's `ask` permission rule
// does not produce a tool_approval_queue item. The built-in permissions plugin asks through a plugin UI
// dialog instead: plugin.ui.request_added{ui.select "Approval Required"}. So this script answers that dialog.
//
// Round 1: observer open. First try the source-read answer client_tool_approval_response{toolCallId, accepted:true}
//          and see whether it settles anything, then answer the dialog "Allow Once" via plugin.ui.respond.
// Round 2: the observer that saw the dialog disconnects, a new socket connects, and checks whether the connect
//          burst replays it (tool_approval_queue and plugin.ui.snapshot). Then "Reject with feedback" over the new
//          socket, and answer the follow-up ui.input with the feedback text.
// Both rounds probe internal getThreadUserInputRequests while the dialog is pending (W7, not deep).
//
// Needs AMP_PAT and a runner started with a settings file whose amp.permissions ask for shell_command:
//   amp --settings-file /tmp/w5-settings.json --no-tui --runner-id amp-mcp-w5   (cwd /tmp/w5-scratch)
// Spends two short low-mode turns. Creates a thread labelled amp-mcp-spike and archives it at the end.
import { Capture, connectUserActor, internal, messageId, threadCredentials, ThreadSocket, type Notification } from "./lib";

const RUNNER_ID = process.env.RUNNER_ID ?? "amp-mcp-w5";
const RUNNER_DIR = process.env.RUNNER_DIR ?? "/tmp/w5-scratch";
const FEEDBACK = "w5 spike: denied on purpose. Do not retry. Reply with the single word PINEAPPLE.";

const cap = new Capture("w5-approvals");
const note = (what: string, data: unknown) => { const line = cap.log("spike", "note", { what, ...(data as object) }); console.log(`[${line}] ${what}`, JSON.stringify(data).slice(0, 1500)); };

const { threadId } = await threadCredentials(cap, { agentMode: "low" });
note("thread", { threadId, label: (await internal(cap, "addThreadLabels", { thread: threadId, labels: ["amp-mcp-spike"] })).body?.ok });

const user = await connectUserActor(cap);
let sock = new ThreadSocket(cap, threadId, "thread-A");
await sock.open();
note("resume A", { result: await sock.request("client_resume", { version: 0 }) });
const connected = (n: Notification) => n.method === "executor_connected" || (n.method === "observers" && n.params?.hasExecutor === true);
note("spawn", { result: await sock.request("client_spawn_executor", { requestId: crypto.randomUUID(), executor: { type: "runner", runnerId: RUNNER_ID, workingDirectory: RUNNER_DIR } }) });
await sock.waitFor(connected, 90_000, "executor connected");
note("executor connected", {});

const pluginEvent = (n: Notification, event: string) => n.method === "plugin_message" && n.params?.message?.event === event;
const dialogAdded = (n: Notification, method: string, seen: string[]) =>
	pluginEvent(n, "plugin.ui.request_added") && n.params.message.data.request.method === method && !seen.includes(n.params.message.data.request.requestId);
const settledFor = (id: string) => (n: Notification) => pluginEvent(n, "plugin.ui.request_settled") && n.params.message.data.request.requestId === id;
const seen: string[] = [];
const statusFor = (t0: number) => user.events.filter((e) => e.name === "threadStatusUpdated" && e.at >= t0 && e.args?.[0]?.threadId === threadId).map((e) => ({ line: e.line, state: e.args[0].state, indicator: e.args[0].indicator }));
const queues = (from: number) => sock.notifications.slice(from).filter((x) => x.method === "tool_approval_queue").map((x) => ({ line: x.line, params: x.params }));
const states = (from: number) => sock.notifications.slice(from).filter((x) => x.method === "agent_state").map((x) => `${x.params.state}@${x.line}`);

async function userInputRequests(label: string) {
	const r = await internal(cap, "getThreadUserInputRequests", { threadID: threadId });
	note(`getThreadUserInputRequests ${label}`, { line: r.line, status: r.status, body: r.body });
}

function respond(s: ThreadSocket, requestId: string, result: unknown) {
	s.notify("executor_plugin_message", { message: { type: "request", id: `plugin-ui-respond-${requestId}-1`, method: "plugin.ui.respond", params: { requestId, result } } });
}

async function startRound(n: number) {
	const from = sock.notifications.length;
	const t0 = Date.now();
	const text = `Use the shell_command tool to run exactly this command and nothing else: echo w5-${n} > w5-${n}.txt\nIf the command is rejected, do not retry; reply only with what the rejection feedback asks. Otherwise reply with the single word: done`;
	note(`round ${n} send`, { result: await sock.request("client_append_user_msg", { content: [{ type: "text", text }], messageId: messageId(), agentMode: "low", userState: { currentlyVisibleFiles: [], timeZone: "America/Phoenix" } }) });
	const added = await sock.waitFor((x) => dialogAdded(x, "ui.select", seen), 180_000, "approval dialog", from);
	const request = added.params.message.data.request;
	seen.push(request.requestId);
	note(`round ${n} approval dialog`, { line: added.line, request });
	await Bun.sleep(3000);
	note(`round ${n} while pending`, { agentStates: states(from), toolApprovalQueue: queues(from), userActorStatus: statusFor(t0) });
	return { request, t0, from };
}

async function finishRound(n: number, toolCallId: string, from: number, t0: number) {
	const idle = await sock.waitFor((x) => x.method === "agent_state" && x.params.state === "idle", 180_000, "idle after answer", from);
	const after = sock.notifications.slice(from);
	const msg = (role: string) => after.filter((x) => x.method === "message_added" && x.params?.message?.role === role);
	const toolResult = msg("user").find((x) => JSON.stringify(x.params.message.content).includes(toolCallId));
	const reply = msg("assistant").at(-1);
	await Bun.sleep(3000);
	const file = Bun.file(`${RUNNER_DIR}/w5-${n}.txt`);
	const exists = await file.exists();
	note(`round ${n} result`, {
		idleLine: idle.line, agentStates: states(from), toolApprovalQueue: queues(from),
		toolResult: toolResult ? { line: toolResult.line, content: toolResult.params.message.content } : null,
		reply: reply ? { line: reply.line, content: reply.params.message.content.filter((b: any) => b.type === "text") } : null,
		userActorStatus: statusFor(t0), file: `w5-${n}.txt`, exists, content: exists ? await file.text() : null,
	});
}

try {
	// Round 1: accept.
	{
		const { request, t0, from } = await startRound(1);
		const toolCallId = request.invocation.id;
		await userInputRequests("round 1 pending");
		const legacy = await Promise.race([
			sock.request("client_tool_approval_response", { toolCallId, accepted: true }).then((r) => ({ result: r }), (e) => ({ rejected: e.message, rpc: e.rpc })),
			Bun.sleep(10_000).then(() => ({ timeout: "no response in 10s" })),
		]);
		await Bun.sleep(5000);
		const settledByLegacy = sock.notifications.slice(from).some(settledFor(request.requestId));
		note("round 1 client_tool_approval_response", { response: legacy, dialogSettled: settledByLegacy, agentStates: states(from) });
		if (!settledByLegacy) respond(sock, request.requestId, "Allow Once");
		const settled = await sock.waitFor(settledFor(request.requestId), 30_000, "dialog settled");
		note("round 1 settled", { line: settled.line, request: settled.params.message.data.request });
		await finishRound(1, toolCallId, from, t0);
	}

	// Round 2: disconnect, reconnect, deny with feedback.
	{
		const { request, t0 } = await startRound(2);
		const toolCallId = request.invocation.id;
		sock.close();
		await Bun.sleep(10_000);
		note("round 2 after observer closed", { userActorStatus: statusFor(t0) });
		await userInputRequests("round 2 pending, no observer");
		sock = new ThreadSocket(cap, threadId, "thread-B");
		await sock.open();
		note("resume B", { result: await sock.request("client_resume", { version: 0 }) });
		await Bun.sleep(4000);
		const snapshots = sock.notifications.filter((x) => pluginEvent(x, "plugin.ui.snapshot")).map((x) => ({ line: x.line, requests: x.params.message.data.requests }));
		note("round 2 connect burst on socket B", {
			toolApprovalQueue: queues(0), pluginUiSnapshot: snapshots, agentStates: states(0),
			dialogStillPending: snapshots.some((s) => s.requests.some((r: any) => r.requestId === request.requestId && r.status === "pending")),
		});
		const from = sock.notifications.length;
		respond(sock, request.requestId, "Reject with feedback");
		const settled = await sock.waitFor(settledFor(request.requestId), 30_000, "select settled");
		note("round 2 select settled", { line: settled.line, request: settled.params.message.data.request });
		const input = await sock.waitFor((x) => dialogAdded(x, "ui.input", seen), 30_000, "feedback input dialog", from);
		const inputReq = input.params.message.data.request;
		seen.push(inputReq.requestId);
		note("round 2 feedback dialog", { line: input.line, request: inputReq });
		await userInputRequests("round 2 feedback dialog pending");
		respond(sock, inputReq.requestId, FEEDBACK);
		const settledInput = await sock.waitFor(settledFor(inputReq.requestId), 30_000, "input settled");
		note("round 2 input settled", { line: settledInput.line, request: settledInput.params.message.data.request });
		await finishRound(2, toolCallId, from, t0);
	}
} catch (e) {
	note("failed", { error: String(e) });
} finally {
	note("cost", { result: (await internal(cap, "threadDisplayCostInfo", { threadID: threadId })).body?.result });
	sock.close();
	user.close();
	note("archive", { ok: (await internal(cap, "archiveThread", { thread: threadId, archived: true })).body?.ok });
}
console.log("capture", cap.file);
process.exit(0);
