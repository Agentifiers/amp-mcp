// W7: how does an agent's ask_user_choice question reach a client, and how is it answered?
//
// ask_user_choice runs on Amp's servers and sits in tool status "blocked-on-user" until a userInputAnswer
// arrives (CLI source). Amp's internal user-input model lists ui.select / ui.confirm / ui.input requests with
// a toolUseID, the same family as the plugin UI dialogs W5 answered. This run checks that end to end:
//
// 1. Fresh labelled thread on a runner; one low-mode turn that must call ask_user_choice.
// 2. Record every new frame type, the user actor status, and internal getThreadUserInputRequests.
// 3. Close the observer, open a second socket, and check whether the connect burst replays the question.
// 4. Answer: internal answerThreadUserInputRequest first; if that is refused, plugin.ui.respond on the socket.
// 5. Confirm the agent's reply names the chosen option.
//
// Needs AMP_PAT and a runner: amp --no-tui --runner-id amp-mcp-w7 (cwd RUNNER_DIR). Spends one short turn.
import { join } from "node:path";
import { Capture, connectUserActor, internal, messageId, threadCredentials, ThreadSocket, type Notification } from "../w5-approvals/lib";

const RUNNER_ID = process.env.RUNNER_ID ?? "amp-mcp-w7";
const RUNNER_DIR = process.env.RUNNER_DIR ?? "/tmp/amp-mcp-scratch";
const CHOICE = "Banana";

const cap = new Capture("w7-ask-user-choice", join(import.meta.dir, "captures"));
const note = (what: string, data: unknown) => { const line = cap.log("spike", "note", { what, ...(data as object) }); console.log(`[${line}] ${what}`, JSON.stringify(data).slice(0, 2000)); };

const { threadId } = await threadCredentials(cap, { agentMode: "low" });
note("thread", { threadId, label: (await internal(cap, "addThreadLabels", { thread: threadId, labels: ["amp-mcp-spike"] })).body?.ok });

const user = await connectUserActor(cap);
let sock = new ThreadSocket(cap, threadId, "thread-A");
await sock.open();
note("resume A", { result: await sock.request("client_resume", { version: 0 }) });
const connected = (n: Notification) => n.method === "executor_connected" || (n.method === "observers" && n.params?.hasExecutor === true);
note("spawn", { result: await sock.request("client_spawn_executor", { requestId: crypto.randomUUID(), executor: { type: "runner", runnerId: RUNNER_ID, workingDirectory: RUNNER_DIR } }) });
await sock.waitFor(connected, 90_000, "executor connected");

const pluginEvent = (n: Notification, event: string) => n.method === "plugin_message" && n.params?.message?.event === event;
const mentionsTool = (n: Notification) => JSON.stringify(n.params).includes("ask_user_choice");
const statusFor = (t0: number) => user.events.filter((e) => e.name === "threadStatusUpdated" && e.at >= t0 && e.args?.[0]?.threadId === threadId).map((e) => ({ line: e.line, state: e.args[0].state, indicator: e.args[0].indicator }));
const methods = (s: ThreadSocket, from: number) => [...new Set(s.notifications.slice(from).map((x) => (x.method === "plugin_message" ? `plugin_message:${x.params?.message?.event}` : x.method)))];
const userInputRequests = async (label: string) => { const r = await internal(cap, "getThreadUserInputRequests", { threadID: threadId }); note(`getThreadUserInputRequests ${label}`, { line: r.line, status: r.status, body: r.body }); return r.body; };

const t0 = Date.now();
let from = sock.notifications.length;
try {
	const text = `Call the ask_user_choice tool exactly once, with question "W7 spike: pick a fruit", options ["Apple", "${CHOICE}", "Cherry"], and allowOther false. Use no other tool. After you get the answer, reply with only the chosen option.`;
	note("send", { result: await sock.request("client_append_user_msg", { content: [{ type: "text", text }], messageId: messageId(), agentMode: "low", userState: { currentlyVisibleFiles: [], timeZone: "America/Phoenix" } }) });

	// What shows up first: a plugin UI request, an approval queue item, or only the tool_use in the transcript?
	const added = await sock.waitFor((x) => pluginEvent(x, "plugin.ui.request_added"), 180_000, "plugin.ui.request_added", from).catch(() => null);
	await Bun.sleep(3000);
	note("while pending", {
		frameTypes: methods(sock, from),
		request: added?.params.message.data.request ?? null,
		requestLine: added?.line,
		framesMentioningTool: sock.notifications.slice(from).filter(mentionsTool).map((x) => ({ line: x.line, method: x.method })),
		agentStates: sock.notifications.slice(from).filter((x) => x.method === "agent_state").map((x) => `${x.params.state}@${x.line}`),
		userActorStatus: statusFor(t0),
	});
	await userInputRequests("pending");
	if (!added) throw new Error("no plugin.ui.request_added; see frameTypes");
	const request = added.params.message.data.request;

	// Reconnect: is the question in the new socket's connect burst?
	sock.close();
	await Bun.sleep(5000);
	note("after observer closed", { userActorStatus: statusFor(t0) });
	sock = new ThreadSocket(cap, threadId, "thread-B");
	await sock.open();
	note("resume B", { result: await sock.request("client_resume", { version: 0 }) });
	await Bun.sleep(4000);
	const snapshots = sock.notifications.filter((x) => pluginEvent(x, "plugin.ui.snapshot")).map((x) => ({ line: x.line, requests: x.params.message.data.requests }));
	note("connect burst on socket B", { frameTypes: methods(sock, 0), pluginUiSnapshot: snapshots, stillPending: snapshots.some((s) => s.requests.some((r: any) => r.requestId === request.requestId && r.status === "pending")) });
	from = sock.notifications.length;

	// Answer: internal RPC first, then the socket.
	const viaRpc = await internal(cap, "answerThreadUserInputRequest", { threadID: threadId, requestID: request.requestId, result: CHOICE });
	note("answerThreadUserInputRequest", { line: viaRpc.line, status: viaRpc.status, body: viaRpc.body });
	const settled = (x: Notification) => pluginEvent(x, "plugin.ui.request_settled") && x.params.message.data.request.requestId === request.requestId;
	let hit = await sock.waitFor(settled, 8000, "settled by rpc", from).catch(() => null);
	note("settled by internal rpc", { settled: !!hit, line: hit?.line });
	if (!hit) {
		sock.notify("executor_plugin_message", { message: { type: "request", id: `plugin-ui-respond-${request.requestId}-1`, method: "plugin.ui.respond", params: { requestId: request.requestId, result: CHOICE } } });
		hit = await sock.waitFor(settled, 30_000, "settled by plugin.ui.respond", from);
	}
	note("settled", { line: hit.line, request: hit.params.message.data.request });

	const idle = await sock.waitFor((x) => x.method === "agent_state" && x.params.state === "idle", 120_000, "idle", from);
	const after = sock.notifications.slice(from);
	const toolResult = after.filter((x) => x.method === "message_added" && x.params?.message?.role === "user").at(-1);
	const reply = after.filter((x) => x.method === "message_added" && x.params?.message?.role === "assistant").at(-1);
	note("result", {
		idleLine: idle.line,
		toolResult: toolResult ? { line: toolResult.line, content: toolResult.params.message.content } : null,
		reply: reply ? { line: reply.line, text: reply.params.message.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("") } : null,
		userActorStatus: statusFor(t0),
	});
} catch (e) {
	note("failed", { error: String(e), frameTypes: methods(sock, 0) });
} finally {
	note("cost", { result: (await internal(cap, "threadDisplayCostInfo", { threadID: threadId })).body?.result });
	sock.close();
	user.close();
	note("archive", { ok: (await internal(cap, "archiveThread", { thread: threadId, archived: true })).body?.ok });
}
console.log("capture", cap.file);
process.exit(0);
