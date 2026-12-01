// Escape hatches Ben asked for: raw internal RPC, user actor actions, Amp HTTP paths, thread socket messages.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ampHttp, internal, userAction } from "../amp";
import { json, READ, run, type ToolGroup, toolError, WRITE } from "./context";

const IMAGE_MAX = 1024 * 1024;

function base64(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

export const escapeTools: ToolGroup = (server, ctx) => {
	server.registerTool(
		"amp_internal_call",
		{
			title: "Raw internal RPC",
			description:
				"Calls any Amp internal RPC method (POST /api/internal?<method>) with params and returns its result; Amp errors come back as is. Use when no dedicated tool exists; method names and params are in Amp's private protocol notes.",
			inputSchema: z.object({ method: z.string().min(1), params: z.record(z.string(), z.unknown()).optional() }),
			annotations: WRITE,
		},
		async (args) => run(ctx, "amp_internal_call", undefined, async () => json((await internal(ctx.amp, args.method, args.params ?? {})) ?? null)),
	);

	server.registerTool(
		"amp_user_action",
		{
			title: "Raw user actor action",
			description: "Calls a stateless user actor action, such as getRecentThreads or setThreadPinned, with positional args. capability write mints a write token.",
			inputSchema: z.object({
				name: z.string().min(1),
				args: z.array(z.unknown()).optional(),
				capability: z.enum(["read", "write"]).optional(),
			}),
			annotations: WRITE,
		},
		async (a) => run(ctx, "amp_user_action", undefined, async () => json((await userAction(ctx.amp, a.name, a.args ?? [], a.capability ?? "read")) ?? null)),
	);

	server.registerTool(
		"amp_http",
		{
			title: "Raw Amp HTTP",
			description:
				"Sends an HTTP request to an Amp path with Ben's access key. path must start with /api/ or /user-content/. Returns status and body; images up to 1 MB come back as images, other binaries as size and type.",
			inputSchema: z.object({
				method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
				path: z.string().describe("Such as /api/threads/T-…/usage"),
				body: z.unknown().optional(),
			}),
			annotations: WRITE,
		},
		async (args) =>
			run(ctx, "amp_http", undefined, async (): Promise<CallToolResult> => {
				const res = await ampHttp(ctx.amp, args.method, args.path, args.body);
				if (res.bytes) {
					const meta = { status: res.status, contentType: res.contentType, sizeBytes: res.bytes.length };
					if (res.contentType.startsWith("image/") && res.bytes.length <= IMAGE_MAX) {
						return { content: [{ type: "text", text: JSON.stringify(meta) }, { type: "image", data: base64(res.bytes), mimeType: res.contentType.split(";")[0]!.trim() }] };
					}
					return json(meta);
				}
				const out = json({ status: res.status, contentType: res.contentType, body: res.body });
				return res.status >= 400 ? { ...out, isError: true } : out;
			}),
	);

	server.registerTool(
		"amp_thread_rpc",
		{
			title: "Raw thread socket message",
			description:
				"Sends one client_* message on the thread socket (opened for this call, then closed). awaitResult waits for its *_result notification; wake spawns the executor first (bills an orb).",
			inputSchema: z.object({
				threadId: z.string(),
				type: z.string().describe("A client_* message type, such as client_git_command"),
				params: z.record(z.string(), z.unknown()).optional(),
				awaitResult: z.boolean().optional(),
				wake: z.boolean().optional(),
				timeoutSeconds: z.number().min(1).max(120).optional(),
			}),
			annotations: WRITE,
		},
		async (args) =>
			run(ctx, "amp_thread_rpc", args.threadId, async () => {
				if (!args.type.startsWith("client_")) return toolError("type must start with client_");
				return json(
					await ctx.thread(args.threadId).rpc({
						threadId: args.threadId,
						method: args.type,
						...(args.params ? { params: args.params } : {}),
						...(args.awaitResult !== undefined ? { awaitResult: args.awaitResult } : {}),
						...(args.wake !== undefined ? { wake: args.wake } : {}),
						...(args.timeoutSeconds !== undefined ? { timeoutMs: args.timeoutSeconds * 1000 } : {}),
					}),
				);
			}),
	);

	server.registerTool(
		"amp_thread_events",
		{
			title: "Thread frame log",
			description: "Returns the frames this server's thread session sent and received, after frame number since. For debugging the thread socket.",
			inputSchema: z.object({ threadId: z.string(), since: z.number().int().min(0).optional() }),
			annotations: READ,
		},
		async (args) => run(ctx, "amp_thread_events", args.threadId, async () => json(await ctx.thread(args.threadId).frames(args.threadId, args.since))),
	);
};
