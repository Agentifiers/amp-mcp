// Thread tools: list, read, create, send, and the thread operations (queue, edit, rename, pin, archive, share…).
import { z } from "zod";
import { appendUserMessage, type ContentBlock, internal, messageIdFor, newMessageId, threadGrant, userAction } from "../amp";
import { isRecord } from "../rivet";
import type { ThreadStatus } from "../sessions/types";
import { DESTRUCTIVE, IDEMPOTENT_WRITE, json, READ, run, text, type ToolContext, type ToolGroup, toolError, WRITE, webThreadURL } from "./context";

const threadId = z.string().describe("Thread id, such as T-01a1…");

type Msg = Record<string, unknown>;

/** Live summaries from the user actor (`getRecentThreads`), keyed by threadId. */
async function recentThreads(ctx: ToolContext, limit = 50): Promise<Map<string, ThreadStatus>> {
	const out = await userAction<unknown>(ctx.amp, "getRecentThreads", [{ limit }], "read");
	const rows = Array.isArray(out) ? out : isRecord(out) && Array.isArray(out.threads) ? out.threads : [];
	const map = new Map<string, ThreadStatus>();
	for (const r of rows) if (isRecord(r) && typeof r.threadId === "string") map.set(r.threadId, r as ThreadStatus);
	return map;
}

function needsYou(s: ThreadStatus | undefined): string | false {
	return s?.indicator?.kind === "action-required" ? (s.indicator.description ?? "action required") : false;
}

function labelNames(labels: unknown): string[] {
	if (!Array.isArray(labels)) return [];
	return labels.map((l) => (isRecord(l) ? String(l.name ?? l.id) : String(l)));
}

function truncate(s: string, n: number): string {
	const one = s.replace(/\s+/g, " ").trim();
	return one.length > n ? `${one.slice(0, n)}…` : one;
}

/** Transcript messages, wherever the page put them. */
function messagesOf(result: unknown): Msg[] {
	if (!isRecord(result)) return [];
	if (Array.isArray(result.messages)) return result.messages.filter(isRecord);
	const thread = isRecord(result.thread) ? result.thread : undefined;
	const data = thread && isRecord(thread.data) ? thread.data : thread;
	return data && Array.isArray(data.messages) ? data.messages.filter(isRecord) : [];
}

function renderBlock(b: unknown): string | undefined {
	if (!isRecord(b)) return undefined;
	switch (b.type) {
		case "text":
			return String(b.text ?? "");
		case "thinking":
		case "redacted_thinking":
			return undefined;
		case "tool_use":
			return `→ tool ${String(b.name)}(${truncate(JSON.stringify(b.input ?? {}), 200)})`;
		case "tool_result": {
			const runInfo = isRecord(b.run) ? b.run : {};
			const status = String(runInfo.status ?? "unknown");
			const res = runInfo.result;
			let out: string;
			if (typeof res === "string") out = res;
			else if (isRecord(res) && typeof res.output === "string") out = `${res.exitCode !== undefined ? `exit ${String(res.exitCode)}: ` : ""}${res.output}`;
			else if (res !== undefined) out = JSON.stringify(res);
			else out = typeof runInfo.reason === "string" ? runInfo.reason : typeof runInfo.error === "string" ? runInfo.error : JSON.stringify(runInfo.error ?? "");
			return `← result [${status}] ${truncate(out, 300)}`;
		}
		case "image":
			return "[image]";
		default:
			return `[${String(b.type)}]`;
	}
}

/** Compact Markdown: a header per message, text verbatim, tools on one line each, thinking omitted. */
export function renderTranscript(messages: Msg[]): string {
	return messages
		.map((m) => {
			const header = `### [${String(m.messageId ?? "?")}] ${String(m.role)} · ${String(m.protocolMessageID ?? m.id ?? "")}`.trimEnd();
			const body = (Array.isArray(m.content) ? m.content : []).map(renderBlock).filter((s): s is string => s !== undefined && s !== "");
			return [header, ...body].join("\n");
		})
		.join("\n\n");
}

const sendHint = (id: string, sentAt: number) => `Call amp_wait{threadIds:["${id}"], until:"idle", sinceMs:${sentAt}} to wait for the reply.`;

/** Finds a thread id in a result of unknown shape. */
function findThreadId(v: unknown, depth = 0): string | undefined {
	if (typeof v === "string") return /^T-[0-9a-f-]{8,}$/i.test(v) ? v : undefined;
	if (depth > 4) return undefined;
	if (isRecord(v)) {
		for (const k of ["threadID", "threadId", "id", "thread"]) {
			const hit = findThreadId(v[k], depth + 1);
			if (hit) return hit;
		}
		for (const val of Object.values(v)) {
			const hit = findThreadId(val, depth + 1);
			if (hit) return hit;
		}
	}
	if (Array.isArray(v)) for (const val of v) {
		const hit = findThreadId(val, depth + 1);
		if (hit) return hit;
	}
	return undefined;
}

export const threadTools: ToolGroup = (server, ctx) => {
	const rpc = (id: string, method: string, params: Record<string, unknown> = {}) => ctx.thread(id).rpc({ threadId: id, method, params });

	server.registerTool(
		"amp_list_threads",
		{
			title: "List threads",
			description:
				"Lists Ben's Amp threads, newest first, with live state from the user actor: state, needsYou (a pending approval or question; see amp_list_gates), unread. Filter by title substring or labels. Read one with amp_read_thread.",
			inputSchema: z.object({
				query: z.string().optional().describe("Case-insensitive substring of the title"),
				limit: z.number().int().min(1).max(100).default(25),
				offset: z.number().int().min(0).optional(),
				archived: z.boolean().optional().describe("true: only archived; false: only unarchived; omit: both"),
				labels: z.array(z.string()).optional().describe("Keep threads that carry every one of these labels"),
			}),
			annotations: READ,
		},
		async (args) =>
			run(ctx, "amp_list_threads", undefined, async () => {
				const filtering = args.query !== undefined || args.labels !== undefined || args.archived !== undefined;
				const [result, live] = await Promise.all([
					internal(ctx.amp, "listThreads", { limit: filtering ? 100 : args.limit, offset: args.offset ?? 0, includeArchived: args.archived !== false }),
					recentThreads(ctx, 50).catch(() => new Map<string, ThreadStatus>()),
				]);
				const rows = (Array.isArray(result) ? result : isRecord(result) && Array.isArray(result.threads) ? result.threads : []).filter(isRecord);
				const q = args.query?.toLowerCase();
				const threads = rows
					.map((t) => {
						const id = String(t.id);
						const s = live.get(id);
						const meta = isRecord(t.meta) ? t.meta : {};
						return {
							id,
							title: (t.title as string | null | undefined) ?? s?.title ?? null,
							updatedAt: s?.updatedAt ?? (typeof t.userLastInteractedAt === "number" ? new Date(t.userLastInteractedAt).toISOString() : (t.updatedAt ?? null)),
							archived: t.archived === true,
							labels: labelNames(t.labels ?? meta.labels),
							state: s?.state ?? null,
							needsYou: needsYou(s),
							unread: s?.hasUnreadMessages === true,
							url: webThreadURL(ctx.env, id),
						};
					})
					.filter((t) => (args.archived === undefined ? true : t.archived === args.archived))
					.filter((t) => (q ? (t.title ?? "").toLowerCase().includes(q) : true))
					.filter((t) => (args.labels ? args.labels.every((l) => t.labels.includes(l)) : true))
					.slice(0, args.limit);
				return json({ threads, count: threads.length, liveStatus: live.size > 0 });
			}),
	);

	server.registerTool(
		"amp_get_thread",
		{
			title: "Get thread",
			description:
				"One thread's metadata, live status, labels, next scheduled automation, and its pending gates when it needs Ben. Use amp_read_thread for messages.",
			inputSchema: z.object({ threadId }),
			annotations: READ,
		},
		async ({ threadId: id }) =>
			run(ctx, "amp_get_thread", id, async () => {
				const thread = await internal<unknown>(ctx.amp, "getThread", { thread: id }).catch(() => internal<unknown>(ctx.amp, "getThreadMeta", { thread: id }));
				const [live, labels, automations] = await Promise.all([
					recentThreads(ctx, 50).then((m) => m.get(id)).catch(() => undefined),
					internal(ctx.amp, "getThreadLabels", { thread: id }).then(labelNames).catch(() => undefined),
					internal(ctx.amp, "listAutomations")
						.then((r) => (isRecord(r) && Array.isArray(r.automations) ? r.automations : []).filter((a) => isRecord(a) && a.targetThreadID === id))
						.catch(() => undefined),
				]);
				// Drop the transcript from the metadata; amp_read_thread renders it.
				const meta = isRecord(thread) ? structuredClone(thread) : thread;
				if (isRecord(meta)) {
					delete meta.messages;
					if (isRecord(meta.data)) delete meta.data.messages;
				}
				let gates: unknown;
				if (needsYou(live)) gates = await ctx.thread(id).listGates(id).catch((e: Error) => `unavailable: ${e.message}`);
				return json({
					threadId: id,
					url: webThreadURL(ctx.env, id),
					status: live ?? "not in recent threads",
					needsYou: needsYou(live),
					labels,
					automations,
					...(gates !== undefined ? { gates } : {}),
					thread: meta,
				});
			}),
	);

	server.registerTool(
		"amp_read_thread",
		{
			title: "Read thread",
			description:
				"Reads a thread's transcript as compact Markdown: text verbatim, one line per tool call and result, thinking omitted. Without fromIndex it returns the last `limit` messages; page back with fromIndex.",
			inputSchema: z.object({
				threadId,
				fromIndex: z.number().int().min(0).optional().describe("Message index to read forward from"),
				limit: z.number().int().min(1).max(100).default(30),
				tail: z.boolean().optional().describe("Read the last messages (the default when fromIndex is omitted)"),
			}),
			annotations: READ,
		},
		async (args) =>
			run(ctx, "amp_read_thread", args.threadId, async () => {
				const useTail = args.tail === true || args.fromIndex === undefined;
				const result = useTail
					? await internal(ctx.amp, "getThreadTail", { thread: args.threadId, limit: args.limit })
					: await internal(ctx.amp, "getThreadMessagesPage", { thread: args.threadId, fromIndex: args.fromIndex, limit: args.limit });
				const messages = messagesOf(result).slice(-args.limit);
				const r = isRecord(result) ? result : {};
				const hints: string[] = [];
				const first = typeof r.firstMessageIndex === "number" ? r.firstMessageIndex : typeof messages[0]?.messageId === "number" ? (messages[0].messageId as number) : undefined;
				if (first !== undefined) hints.push(`firstMessageIndex: ${first}`);
				if (r.hasMoreBefore !== undefined) hints.push(`hasMoreBefore: ${String(r.hasMoreBefore)}`);
				if (r.nextMessageIndex !== undefined) hints.push(`nextMessageIndex: ${String(r.nextMessageIndex)}`);
				if (r.hasMoreBefore === true && first !== undefined) hints.push(`older: amp_read_thread{fromIndex:${Math.max(0, first - args.limit)}, limit:${Math.min(args.limit, first)}}`);
				const body = messages.length ? renderTranscript(messages) : "(no messages)";
				return text(`${body}\n\n---\n${[`${messages.length} messages`, ...hints].join(" · ")}`);
			}),
	);

	server.registerTool(
		"amp_create_thread",
		{
			title: "Create thread",
			description:
				'Creates a thread and sends the first prompt. executor "runner" starts it on one of Ben\'s runners (amp_list_runners), "orb" starts a cloud orb (bills), "none" leaves it without an executor. Then call amp_wait with the returned sentAt.',
			inputSchema: z.object({
				prompt: z.string().min(1),
				executor: z.enum(["runner", "orb", "none"]).default("none"),
				runnerId: z.string().optional().describe("Required for executor runner"),
				workingDirectory: z.string().optional().describe("Runner directory, such as /Users/ben/src/app"),
				projectID: z.string().optional().describe("Orb project (amp_list_projects)"),
				orbProvider: z.string().optional(),
				agentMode: z.string().optional().describe("Mode key from amp_list_agent_modes"),
				labels: z.array(z.string()).optional(),
				title: z.string().optional(),
				idempotencyKey: z.string().optional().describe("Makes the prompt message id stable (a retry does not resend the prompt); it does not dedupe thread creation"),
			}),
			annotations: WRITE,
		},
		async (args) =>
			run(ctx, "amp_create_thread", undefined, async () => {
				const messageId = args.idempotencyKey ? await messageIdFor(args.idempotencyKey) : newMessageId();
				if (args.executor === "orb") {
					const sentAt = Date.now();
					const result = await internal(ctx.amp, "createRemoteExecutorThread", {
						content: [{ type: "text", text: args.prompt }],
						...(args.agentMode ? { agentMode: args.agentMode } : {}),
						...(args.projectID ? { projectID: args.projectID } : {}),
						...(args.orbProvider ? { orbProvider: args.orbProvider } : {}),
						...(args.labels ? { labels: args.labels } : {}),
						...(args.title ? { title: args.title } : {}),
					});
					const id = findThreadId(result);
					if (!id) return toolError("createRemoteExecutorThread returned no thread id", result);
					return json({ threadId: id, url: webThreadURL(ctx.env, id), sentAt, hint: sendHint(id, sentAt), result });
				}
				if (args.executor === "runner" && !args.runnerId) return toolError("executor runner needs runnerId (see amp_list_runners)");
				const grant = await threadGrant(ctx.amp, args.agentMode ? { agentMode: args.agentMode } : {});
				const id = grant.threadId;
				const steps: Record<string, unknown> = {};
				if (args.labels?.length) {
					steps.labels = await internal(ctx.amp, "addThreadLabels", { thread: id, labels: args.labels }).then(
						() => "ok",
						(e: Error) => `failed: ${e.message}`,
					);
				}
				if (args.executor === "runner") {
					steps.executor = await ctx
						.thread(id)
						.spawn(id, { type: "runner", runnerId: args.runnerId, ...(args.workingDirectory ? { workingDirectory: args.workingDirectory } : {}) })
						.catch((e: Error) => ({ connected: false, error: e.message }));
				}
				if (args.title) {
					steps.title = await rpc(id, "client_set_thread_title", { title: args.title }).then(
						() => "ok",
						(e: Error) => `failed: ${e.message}`,
					);
				}
				const sentAt = Date.now();
				await appendUserMessage(ctx.amp, id, { content: [{ type: "text", text: args.prompt }], messageId, ...(args.agentMode ? { agentMode: args.agentMode } : {}) });
				return json({ threadId: id, url: webThreadURL(ctx.env, id), messageId, sentAt, ...steps, hint: sendHint(id, sentAt) });
			}),
	);

	server.registerTool(
		"amp_send",
		{
			title: "Send message",
			description:
				"Sends a user message to a thread over one HTTP request; it opens no socket, so Ben's phone still gets the turn-end alert. Retries with the same idempotencyKey are deduped by Amp. Then call amp_wait{threadIds:[id], until:\"idle\", sinceMs:sentAt}.",
			inputSchema: z.object({
				threadId,
				text: z.string().min(1),
				steer: z.boolean().optional().describe("Steer the running turn instead of queueing after it"),
				attachments: z.array(z.string().url()).optional().describe("Image attachment URLs from amp_upload"),
				agentMode: z.string().optional(),
				idempotencyKey: z.string().optional(),
			}),
			annotations: WRITE,
		},
		async (args) =>
			run(ctx, "amp_send", args.threadId, async () => {
				const content: ContentBlock[] = [{ type: "text", text: args.text }, ...(args.attachments ?? []).map((url): ContentBlock => ({ type: "image", source: { type: "url", url } }))];
				const messageId = args.idempotencyKey ? await messageIdFor(args.idempotencyKey) : newMessageId();
				const sentAt = Date.now();
				await appendUserMessage(ctx.amp, args.threadId, {
					content,
					messageId,
					...(args.agentMode ? { agentMode: args.agentMode } : {}),
					...(args.steer !== undefined ? { steer: args.steer } : {}),
				});
				return json({ ok: true, messageId, sentAt, hint: sendHint(args.threadId, sentAt) });
			}),
	);

	const simple: [string, string, string, string][] = [
		["amp_cancel", "Cancel turn", "client_cancel", "Stops the thread's running turn (client_cancel). Opens the thread socket briefly."],
		["amp_retry", "Retry turn", "client_retry", "Retries the thread's last failed turn (client_retry). Then amp_wait."],
		["amp_dismiss_error", "Dismiss error", "client_dismiss_active_error", "Dismisses the thread's active error banner (client_dismiss_active_error)."],
	];
	for (const [name, title, method, description] of simple) {
		server.registerTool(name, { title, description, inputSchema: z.object({ threadId }), annotations: WRITE }, async ({ threadId: id }) =>
			run(ctx, name, id, async () => json(await rpc(id, method))),
		);
	}

	server.registerTool(
		"amp_queue",
		{
			title: "Queued messages",
			description:
				"Manages messages queued behind the running turn: list them, remove one, reorder them (all ids in the new order), or steer one into the current turn. Ids come from action list.",
			inputSchema: z.object({
				threadId,
				action: z.enum(["list", "remove", "reorder", "steer"]),
				queuedMessageId: z.string().optional().describe("For remove and steer"),
				queuedMessageIds: z.array(z.string()).optional().describe("For reorder: every queued id in the new order"),
			}),
			annotations: WRITE,
		},
		async (args) =>
			run(ctx, "amp_queue", args.threadId, async () => {
				const id = args.threadId;
				if (args.action === "list") return json({ queuedMessages: (await ctx.thread(id).state(id)).queuedMessages ?? [] });
				if (args.action === "reorder") {
					if (!args.queuedMessageIds?.length) return toolError("reorder needs queuedMessageIds");
					return json(await rpc(id, "client_reorder_queued_msgs", { queuedMessageIds: args.queuedMessageIds }));
				}
				if (!args.queuedMessageId) return toolError(`${args.action} needs queuedMessageId`);
				const method = args.action === "remove" ? "client_remove_queued_msg" : "client_steer_queued_msg";
				return json(await rpc(id, method, { queuedMessageId: args.queuedMessageId }));
			}),
	);

	server.registerTool(
		"amp_edit_message",
		{
			title: "Edit message",
			description:
				"Replaces one of Ben's earlier messages with new text and reruns from there. Destructive: every message after it is dropped. messageId is the M-… id from amp_read_thread.",
			inputSchema: z.object({ threadId, messageId: z.string(), text: z.string().min(1) }),
			annotations: DESTRUCTIVE,
		},
		async (args) =>
			run(ctx, "amp_edit_message", args.threadId, async () =>
				json(
					await rpc(args.threadId, "client_edit_message", {
						messageId: args.messageId,
						editId: crypto.randomUUID(),
						replacementMessageId: newMessageId(),
						content: [{ type: "text", text: args.text }],
					}),
				),
			),
	);

	server.registerTool(
		"amp_truncate_thread",
		{
			title: "Truncate thread",
			description: "Deletes every message after messageId (an M-… id from amp_read_thread). Destructive and not undoable.",
			inputSchema: z.object({ threadId, messageId: z.string() }),
			annotations: DESTRUCTIVE,
		},
		async (args) => run(ctx, "amp_truncate_thread", args.threadId, async () => json(await rpc(args.threadId, "client_truncate_thread", { messageId: args.messageId }))),
	);

	server.registerTool(
		"amp_update_thread",
		{
			title: "Update thread",
			description:
				'Renames, pins or unpins, sets labels (replacing them), snoozes, archives, or changes visibility or color of a thread. Only fields you pass change; each reports its own outcome. Snooze values verified: "one_hour", "off".',
			inputSchema: z.object({
				threadId,
				title: z.string().optional(),
				pinned: z.boolean().optional(),
				labels: z.array(z.string()).optional().describe("The full new label set"),
				snooze: z.string().optional().describe('"one_hour" or "off" (verified); other values are unverified'),
				archived: z.boolean().optional(),
				visibility: z.string().optional().describe("Unverified values, such as workspace or private"),
				color: z.string().optional().describe("Unverified"),
			}),
			annotations: IDEMPOTENT_WRITE,
		},
		async (args) =>
			run(ctx, "amp_update_thread", args.threadId, async () => {
				const id = args.threadId;
				const outcome: Record<string, unknown> = {};
				const step = async (name: string, p: () => Promise<unknown>) => {
					outcome[name] = await p().then(
						(r) => ({ ok: true, ...(r !== undefined && r !== null ? { result: r } : {}) }),
						(e: Error & { code?: string }) => ({ ok: false, error: e.code ? `${e.code}: ${e.message}` : e.message }),
					);
				};
				if (args.title !== undefined) await step("title", () => rpc(id, "client_set_thread_title", { title: args.title }));
				if (args.pinned === true) await step("pinned", () => internal(ctx.amp, "updateThread", { thread: id, pinned: true }));
				if (args.pinned === false) await step("pinned", () => userAction(ctx.amp, "setThreadPinned", [{ threadId: id, pinned: false }], "write"));
				if (args.labels !== undefined) await step("labels", () => internal(ctx.amp, "setThreadLabels", { thread: id, labels: args.labels }));
				if (args.archived !== undefined) await step("archived", () => internal(ctx.amp, "archiveThread", { thread: id, archived: args.archived }));
				const rest = Object.fromEntries((["snooze", "visibility", "color"] as const).filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
				if (Object.keys(rest).length) await step(Object.keys(rest).join(","), () => internal(ctx.amp, "updateThread", { thread: id, ...rest }));
				if (!Object.keys(outcome).length) return toolError("Pass at least one field to change");
				const failed = Object.values(outcome).some((o) => isRecord(o) && o.ok === false);
				return { ...json(outcome), ...(failed ? { isError: true } : {}) };
			}),
	);

	server.registerTool(
		"amp_mark_read",
		{
			title: "Mark read or unread",
			description: "Marks a thread read (up to its last assistant message) or, with unread:true, unread.",
			inputSchema: z.object({ threadId, unread: z.boolean().optional() }),
			annotations: IDEMPOTENT_WRITE,
		},
		async (args) =>
			run(ctx, "amp_mark_read", args.threadId, async () => {
				if (args.unread) return json(await rpc(args.threadId, "client_mark_thread_unread"));
				const tail = messagesOf(await internal(ctx.amp, "getThreadTail", { thread: args.threadId, limit: 10 }));
				const last = tail.filter((m) => m.role === "assistant").at(-1);
				const messageId = last?.protocolMessageID ?? last?.id;
				if (typeof messageId !== "string") return text("No assistant message in the last 10 messages; nothing to mark read.");
				return json({ messageId, ...(await rpc(args.threadId, "client_mark_message_read", { messageId })) });
			}),
	);

	server.registerTool(
		"amp_delete_thread",
		{
			title: "Delete thread",
			description: "Deletes a thread permanently (deleteThread). Not undoable; prefer amp_update_thread{archived:true}.",
			inputSchema: z.object({ threadId }),
			annotations: DESTRUCTIVE,
		},
		async ({ threadId: id }) => run(ctx, "amp_delete_thread", id, async () => json({ deleted: true, result: (await internal(ctx.amp, "deleteThread", { thread: id })) ?? null })),
	);

	server.registerTool(
		"amp_share_thread",
		{
			title: "Open or close thread link",
			description: "Opens the thread to anyone with the link for ttlSeconds (300 to 604800), or closes it with ttlSeconds null (client_set_thread_open, unverified).",
			inputSchema: z.object({ threadId, ttlSeconds: z.number().int().min(300).max(604800).nullable() }),
			annotations: IDEMPOTENT_WRITE,
		},
		async (args) =>
			run(ctx, "amp_share_thread", args.threadId, async () =>
				json({ url: webThreadURL(ctx.env, args.threadId), ...(await rpc(args.threadId, "client_set_thread_open", { ttlSeconds: args.ttlSeconds })) }),
			),
	);

	server.registerTool(
		"amp_comment",
		{
			title: "Comment on a message",
			description: "Adds a comment anchored to one message (client_add_thread_comment). Unverified against live Amp: check the thread on the web after the first use.",
			inputSchema: z.object({ threadId, anchorMessageId: z.string().describe("M-… id from amp_read_thread"), text: z.string().min(1).max(10000) }),
			annotations: WRITE,
		},
		async (args) =>
			run(ctx, "amp_comment", args.threadId, async () =>
				json(await rpc(args.threadId, "client_add_thread_comment", { commentId: crypto.randomUUID(), anchorMessageId: args.anchorMessageId, content: args.text, selection: null })),
			),
	);

	server.registerTool(
		"amp_executor",
		{
			title: "Thread executor",
			description:
				'status: whether an executor is connected and its state. start: spawns a runner executor (runnerId, workingDirectory). wake: wakes the thread\'s own executor; for an orb thread this starts and bills the orb.',
			inputSchema: z.object({
				threadId,
				action: z.enum(["status", "start", "wake"]),
				runnerId: z.string().optional(),
				workingDirectory: z.string().optional(),
			}),
			annotations: WRITE,
		},
		async (args) =>
			run(ctx, "amp_executor", args.threadId, async () => {
				const id = args.threadId;
				if (args.action === "status") {
					const s = await ctx.thread(id).state(id);
					const obs = s.observers ?? {};
					const es = s.executorStatus ?? {};
					const details = isRecord(es.details) ? es.details : {};
					const actions = Array.isArray(details.actions) ? details.actions.filter((a) => isRecord(a) && a.type === "billing") : [];
					return json({
						hasExecutor: obs.hasExecutor === true,
						executorType: obs.executorType ?? null,
						status: es.status ?? null,
						message: es.message ?? null,
						reasonCode: details.reasonCode ?? null,
						// While an orb starts, `message` can show a transient host error; stage and operation show real progress.
						...(isRecord(details.executionEnvironment)
							? {
									stage: details.executionEnvironment.stage ?? null,
									operation: details.executionEnvironment.operation ?? null,
									provider: details.executionEnvironment.provider ?? null,
								}
							: {}),
						billingActions: actions,
						agentState: s.agentState ?? null,
					});
				}
				if (args.action === "start") {
					if (!args.runnerId) return toolError("start needs runnerId (see amp_list_runners)");
					return json(await ctx.thread(id).spawn(id, { type: "runner", runnerId: args.runnerId, ...(args.workingDirectory ? { workingDirectory: args.workingDirectory } : {}) }));
				}
				return json({ warning: "wake starts the thread's executor; an orb bills while awake", ...(await ctx.thread(id).spawn(id, undefined, { executorDemand: "optional" })) });
			}),
	);
};
