// Workspace tools: files, git, diffs, exec and terminal through the thread's executor, plus orb and portal control.
// Executor requests go through the ThreadSession DO (`rpc` with awaitResult); shapes from amp-android S7, S19, S20.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { AmpError, ampHttp, appendUserMessage, internal, newMessageId } from "../amp";
import { isRecord } from "../rivet";
import { DESTRUCTIVE, IDEMPOTENT_WRITE, READ, WRITE, json, run, text, toolError, type ToolContext, type ToolGroup } from "./context";
import { base64ToBytes, bytesToBase64, imageTypeFor } from "./media";

const TEXT_CAP = 200_000;
const IMAGE_CAP = 1_000_000;
/** The actor rejects a file order section whose diffs exceed this (S20b), so diffs are cut to it everywhere. */
const DIFF_CAP = 20_000;

const wake = z
	.boolean()
	.default(false)
	.describe("Spawn the thread's executor first if none is connected. A wake starts (and bills) an orb, so pass true only when Ben asked for it.");
const threadId = z.string().describe("Thread ID, T-…");

/** Sends one executor request and returns its `*_result` notification body. Throws when there is no executor or no answer. */
async function executor(ctx: ToolContext, id: string, method: string, params: Record<string, unknown>, wakeIt: boolean, timeoutMs?: number): Promise<Record<string, unknown>> {
	const out = await ctx.thread(id).rpc({ threadId: id, method, params, awaitResult: true, wake: wakeIt, timeoutMs });
	if (out.timedOut) throw new AmpError("EXECUTOR_TIMEOUT", `${method}: no result from the executor in time`);
	if (!isRecord(out.result)) {
		if (!out.hasExecutor) throw new AmpError("NO_EXECUTOR", "No executor is connected to this thread. Pass wake:true to start one (this bills an orb).");
		throw new AmpError("NO_RESULT", `${method}: the executor sent no result`, undefined, out.receipt);
	}
	return out.result;
}

/** Fails on `{ok:false, error}` results, keeping Amp's error code. */
function okOrThrow(method: string, r: Record<string, unknown>): Record<string, unknown> {
	if (r.ok === false) {
		const err = isRecord(r.error) ? r.error : {};
		throw new AmpError(String(err.code ?? "EXECUTOR_ERROR"), String(err.message ?? `${method} failed`), undefined, r.error);
	}
	return r;
}

async function git(ctx: ToolContext, id: string, operation: Record<string, unknown>, wakeIt: boolean) {
	const r = await executor(ctx, id, "client_git_command", { operation }, wakeIt);
	return r as { ok?: boolean; exitCode?: number; stdout?: string; stderr?: string; error?: unknown };
}

/** Porcelain status letters (NUL-separated, as the executor sends them) to the protocol's `changeType` values. */
export function parseStatus(stdout: string): { path: string; changeType: string }[] {
	const out: { path: string; changeType: string }[] = [];
	const parts = stdout.split("\0");
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i]!;
		if (entry.length < 4) continue;
		const xy = entry.slice(0, 2);
		const path = entry.slice(3);
		const code = xy === "??" ? "?" : xy.replace(/[ .]/g, "")[0] ?? "M";
		const changeType =
			{ "?": "untracked", A: "added", D: "deleted", R: "renamed", C: "copied", T: "type_changed", U: "unmerged" }[code] ?? "modified";
		// In -z output a rename or copy is followed by its original path as its own entry.
		if (code === "R" || code === "C") i++;
		out.push({ path, changeType });
	}
	return out;
}

function cut(s: unknown, max: number): string | undefined {
	if (typeof s !== "string") return undefined;
	return s.length > max ? `${s.slice(0, max)}\n… [truncated: ${s.length} chars, showing ${max}]` : s;
}

/** Summary of `GET /api/threads/<id>/diff-captures/latest`: the last diff Amp recorded for the thread. */
export async function diffCaptureSummary(ctx: Pick<ToolContext, "amp">, id: string): Promise<{ capture: boolean; files: unknown[]; note: string }> {
	const res = await ampHttp(ctx.amp, "GET", `/api/threads/${encodeURIComponent(id)}/diff-captures/latest`);
	if (res.status === 204) return { capture: false, files: [], note: "Amp has no recorded diff capture for this thread." };
	if (res.status >= 400) throw new AmpError(`HTTP_${res.status}`, `diff-captures/latest answered ${res.status}`, res.status, res.body);
	const files: unknown[] = [];
	const ranges = isRecord(res.body) && Array.isArray(res.body.ranges) ? res.body.ranges : [];
	for (const range of ranges) {
		for (const section of isRecord(range) && Array.isArray(range.sections) ? range.sections : []) {
			for (const f of isRecord(section) && Array.isArray(section.files) ? section.files : []) {
				if (!isRecord(f)) continue;
				files.push({ range: range.id, section: section.id, path: f.path, previousPath: f.previousPath, diffStat: f.diffStat, isBinary: f.isBinary });
			}
		}
	}
	return { capture: true, files, note: "This is the last diff capture Amp recorded, not the live workspace." };
}

async function headSha(ctx: ToolContext, id: string, wakeIt: boolean): Promise<string> {
	const r = await git(ctx, id, { type: "head" }, wakeIt);
	const sha = (r.stdout ?? "").trim();
	if (!r.ok || !/^[0-9a-f]{7,64}$/.test(sha)) throw new AmpError("GIT_HEAD", `could not read HEAD: ${r.stderr ?? JSON.stringify(r.error)}`);
	return sha;
}

type SnapshotFile = { path: string; previousPath?: string; changeType: string; isBinary?: boolean; diffStat?: unknown; diff?: string };
type Snapshot = { diffHash: string; branch?: string; head?: string; baseRevision: string; headRevision: string; includeUntracked: boolean; files: SnapshotFile[] };

async function snapshot(ctx: ToolContext, id: string, base: string | undefined, head: string | undefined, includeUntracked: boolean, wakeIt: boolean): Promise<Snapshot> {
	const baseRevision = base ?? (await headSha(ctx, id, wakeIt));
	const params = { baseRevision, headRevision: head ?? "worktree", includeUntracked, content: "renderable" };
	const r = okOrThrow("client_git_diff_snapshot", await executor(ctx, id, "client_git_diff_snapshot", params, wakeIt));
	if (!isRecord(r.snapshot)) throw new AmpError("NO_SNAPSHOT", "client_git_diff_snapshot returned no snapshot", undefined, r);
	return r.snapshot as unknown as Snapshot;
}

const SIDE = { new: "additions", old: "deletions" } as const;

export const workspaceTools: ToolGroup = (server, ctx) => {
	server.registerTool(
		"amp_fs_list",
		{
			title: "List a directory",
			description: "Lists a directory in the thread's workspace through its executor. Needs a connected executor; wake:true starts one, which bills an orb.",
			inputSchema: z.object({ threadId, path: z.string().default(".").describe("Directory, relative to the workspace root or absolute"), wake }),
			annotations: READ,
		},
		async (a) =>
			run(ctx, "amp_fs_list", a.threadId, async () => {
				const r = okOrThrow("read_directory", await executor(ctx, a.threadId, "client_filesystem_read_directory_v2", { path: a.path }, a.wake));
				const entries = Array.isArray(r.entries) ? (r.entries as unknown[]) : [];
				const lines = entries.map((e) => {
					const [name, kind, meta] = Array.isArray(e) ? e : [String(e)];
					const mtime = isRecord(meta) && typeof meta.mtimeMs === "number" ? `  ${new Date(meta.mtimeMs).toISOString()}` : "";
					return `${kind === "directory" ? `${name}/` : name}${kind !== "file" && kind !== "directory" ? ` (${kind})` : ""}${mtime}`;
				});
				return text(`${a.path} (${entries.length} entries)\n${lines.join("\n")}`);
			}),
	);

	server.registerTool(
		"amp_fs_read",
		{
			title: "Read a file",
			description:
				"Reads a file from the thread's workspace through its executor. Text comes back as text (capped at 200 KB); startLine/endLine (1-based, inclusive) select lines. " +
				"Binary files return their size, and images up to 1 MB come back as an image. Needs a connected executor; wake:true starts one, which bills an orb.",
			inputSchema: z.object({
				threadId,
				path: z.string(),
				startLine: z.number().int().min(1).optional(),
				endLine: z.number().int().min(1).optional(),
				wake,
			}),
			annotations: READ,
		},
		async (a) =>
			run(ctx, "amp_fs_read", a.threadId, async () => {
				// The executor rejects a `range` param (S19: -32602), so the whole file is read and lines are cut here.
				const r = okOrThrow("read_file", await executor(ctx, a.threadId, "client_filesystem_read_file_v2", { path: a.path }, a.wake));
				const bytes = base64ToBytes(typeof r.contentBase64 === "string" ? r.contentBase64 : "");
				let content: string | undefined;
				try {
					content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
					if (content.includes("\0")) content = undefined;
				} catch {
					content = undefined;
				}
				if (content === undefined) {
					const image = imageTypeFor(a.path);
					if (image && bytes.length <= IMAGE_CAP) {
						return { content: [{ type: "text", text: `${a.path}: ${image}, ${bytes.length} bytes` }, { type: "image", data: bytesToBase64(bytes), mimeType: image }] } satisfies CallToolResult;
					}
					return text(`${a.path}: binary file, ${bytes.length} bytes${image ? ` (${image}; over 1 MB, not returned)` : ""}`);
				}
				if (a.startLine !== undefined || a.endLine !== undefined) {
					const lines = content.split("\n");
					const from = (a.startLine ?? 1) - 1;
					const to = Math.min(a.endLine ?? lines.length, lines.length);
					content = lines.slice(from, to).join("\n");
				}
				return text(cut(content, TEXT_CAP)!);
			}),
	);

	server.registerTool(
		"amp_fs_write",
		{
			title: "Write a file",
			description:
				"Writes a file in the thread's workspace through its executor. Refuses to replace an existing file unless overwrite is true. " +
				"Set base64:true when content is base64. Needs a connected executor; wake:true starts one, which bills an orb.",
			inputSchema: z.object({
				threadId,
				path: z.string(),
				content: z.string(),
				base64: z.boolean().default(false).describe("content is base64-encoded bytes"),
				overwrite: z.boolean().default(false),
				wake,
			}),
			annotations: WRITE,
		},
		async (a) =>
			run(ctx, "amp_fs_write", a.threadId, async () => {
				const contentBase64 = a.base64 ? a.content : bytesToBase64(new TextEncoder().encode(a.content));
				const r = await executor(ctx, a.threadId, "client_filesystem_write_file_v3", { path: a.path, contentBase64, overwrite: a.overwrite }, a.wake);
				if (r.ok === false) {
					const err = isRecord(r.error) ? r.error : {};
					if (err.code === "ALREADY_EXISTS") return toolError(`${a.path} already exists. Pass overwrite:true to replace it.`);
					return toolError(`write failed: ${String(err.code ?? "")} ${String(err.message ?? "")}`.trim(), r.error);
				}
				return text(`Wrote ${a.path} (${base64ToBytes(contentBase64).length} bytes).`);
			}),
	);

	server.registerTool(
		"amp_fs_delete",
		{
			title: "Delete a file or directory",
			description:
				"Deletes a path in the thread's workspace through its executor. Directories need recursive:true. DESTRUCTIVE: there is no undo. " +
				"UNVERIFIED: client_filesystem_delete_v2 has not been exercised against a live executor. Needs a connected executor; wake:true starts one, which bills an orb.",
			inputSchema: z.object({ threadId, path: z.string(), recursive: z.boolean().default(false), wake }),
			annotations: DESTRUCTIVE,
		},
		async (a) =>
			run(ctx, "amp_fs_delete", a.threadId, async () => {
				okOrThrow("delete", await executor(ctx, a.threadId, "client_filesystem_delete_v2", { path: a.path, recursive: a.recursive }, a.wake));
				return text(`Deleted ${a.path}.`);
			}),
	);

	const GIT_OPS = { status: "status", head: "head", branch: "branch", ahead: "ahead_count", behind: "behind_count", log: "ahead_commits", remote_branches: "remote_branches", stage: "stage_file", unstage: "unstage_file" } as const;
	server.registerTool(
		"amp_git",
		{
			title: "Git command",
			description:
				"Runs one of Amp's fixed git operations in the thread's workspace: status, head, branch, ahead/behind counts, log (commits ahead of the base), remote_branches, stage/unstage a path. " +
				"Needs a connected executor; wake:true starts one, which bills an orb.",
			inputSchema: z.object({
				threadId,
				op: z.enum(["status", "head", "branch", "ahead", "behind", "log", "remote_branches", "stage", "unstage"]),
				path: z.string().optional().describe("Required for stage and unstage"),
				wake,
			}),
			annotations: WRITE,
		},
		async (a) =>
			run(ctx, "amp_git", a.threadId, async () => {
				const type = GIT_OPS[a.op];
				if ((a.op === "stage" || a.op === "unstage") && !a.path) return toolError(`${a.op} needs a path`);
				const r = await git(ctx, a.threadId, a.path && (a.op === "stage" || a.op === "unstage") ? { type, path: a.path } : { type }, a.wake);
				const stdout = r.stdout ?? "";
				const out: Record<string, unknown> = { ok: r.ok, exitCode: r.exitCode, stdout: cut(a.op === "status" ? stdout.replace(/\0/g, "\n") : stdout, TEXT_CAP), stderr: r.stderr };
				if (a.op === "status") out.files = parseStatus(stdout);
				if (r.error !== undefined) out.error = r.error;
				return r.ok === false ? toolError(`git ${a.op} failed`, out) : json(out);
			}),
	);

	server.registerTool(
		"amp_diff",
		{
			title: "Workspace diff",
			description:
				"Shows uncommitted changes in the thread's workspace. With path: that file's full diff. Without: every changed file with its diff (each cut to 20,000 chars), " +
				"comparing base (default HEAD) to head (default the working tree); revisions are a hex SHA, \"index\", or \"worktree\". " +
				"With no connected executor and wake false, it falls back to the last diff capture Amp recorded (file list only). wake:true starts an executor, which bills an orb.",
			inputSchema: z.object({
				threadId,
				path: z.string().optional(),
				base: z.string().optional().describe("Hex SHA, index, or worktree. Default: HEAD"),
				head: z.string().optional().describe("Hex SHA, index, or worktree. Default: worktree"),
				includeUntracked: z.boolean().default(true),
				wake,
			}),
			annotations: READ,
		},
		async (a) =>
			run(ctx, "amp_diff", a.threadId, async () => {
				try {
					if (a.path) {
						const status = await git(ctx, a.threadId, { type: "status" }, a.wake);
						const changeType = parseStatus(status.stdout ?? "").find((f) => f.path === a.path)?.changeType;
						if (!changeType) return text(`${a.path} has no uncommitted changes.`);
						const r = await git(ctx, a.threadId, { type: "file_diff", path: a.path, changeType, full: true }, a.wake);
						if (r.ok === false) return toolError("file_diff failed", r);
						return text(`${a.path} (${changeType})\n${cut(r.stdout ?? "", TEXT_CAP)}`);
					}
					const snap = await snapshot(ctx, a.threadId, a.base, a.head, a.includeUntracked, a.wake);
					let budget = TEXT_CAP;
					const files = snap.files.map((f) => {
						const diff = budget > 0 ? cut(f.diff, Math.min(DIFF_CAP, budget)) : undefined;
						budget -= diff?.length ?? 0;
						return { path: f.path, previousPath: f.previousPath, changeType: f.changeType, isBinary: f.isBinary, diffStat: f.diffStat, diff: diff ?? (f.diff ? "[omitted: output budget spent]" : undefined) };
					});
					return json({ branch: snap.branch, head: snap.head, baseRevision: snap.baseRevision, headRevision: snap.headRevision, diffHash: snap.diffHash, files });
				} catch (e) {
					// The DO may throw its own no-executor error, which crosses RPC as a plain Error.
					const noExecutor = e instanceof AmpError ? e.code === "NO_EXECUTOR" : /no executor|NO_EXECUTOR/i.test(String((e as Error)?.message));
					if (a.wake || !noExecutor) throw e;
					return json(await diffCaptureSummary(ctx, a.threadId));
				}
			}),
	);

	server.registerTool(
		"amp_order_changes",
		{
			title: "Order changed files",
			description:
				"Asks Amp to order the workspace's changed files (HEAD to working tree) so the ones that best explain the change come first, as the Changes pane does. " +
				"Needs a connected executor; wake:true starts one, which bills an orb.",
			inputSchema: z.object({ threadId, wake }),
			annotations: READ,
		},
		async (a) =>
			run(ctx, "amp_order_changes", a.threadId, async () => {
				const snap = await snapshot(ctx, a.threadId, undefined, undefined, true, a.wake);
				if (snap.files.length === 0) return text("No changes to order.");
				const section = {
					sectionID: "changes",
					diffHash: snap.diffHash,
					baseRevision: snap.baseRevision,
					headRevision: snap.headRevision,
					includeUntracked: snap.includeUntracked,
					files: snap.files.slice(0, 500).map((f) => ({ path: f.path, changeType: f.changeType, diff: (f.diff ?? "").slice(0, DIFF_CAP) })),
				};
				const r = await executor(ctx, a.threadId, "client_changes_file_order", { sections: [section] }, a.wake, 120_000);
				const result = isRecord(r.result) ? r.result : r;
				if (result.status === "failure") return toolError("Amp could not order the changes", result.error);
				return json(result.sections ?? result);
			}),
	);

	server.registerTool(
		"amp_explain_diff",
		{
			title: "Explain a diff selection",
			description:
				"Asks Amp to explain selected lines of a changed file, like the Changes pane's Explain button. The explanation does not enter the transcript. " +
				"side is the diff side the line numbers refer to. UNVERIFIED: client_explain_diff_selection params come from Amp's web bundle and have not been tested live. " +
				"Needs a connected executor; wake:true starts one, which bills an orb.",
			inputSchema: z.object({
				threadId,
				path: z.string(),
				startLine: z.number().int().min(1),
				endLine: z.number().int().min(1),
				side: z.enum(["new", "old"]).default("new"),
				selectedCode: z.string().max(20_000),
				wake,
			}),
			annotations: READ,
		},
		async (a) =>
			run(ctx, "amp_explain_diff", a.threadId, async () => {
				const status = await git(ctx, a.threadId, { type: "status" }, a.wake);
				const fileStatus = parseStatus(status.stdout ?? "").find((f) => f.path === a.path)?.changeType ?? "modified";
				const params = {
					path: a.path,
					side: SIDE[a.side],
					startLine: a.startLine,
					endLine: a.endLine,
					fileStatus,
					selectedCode: a.selectedCode,
					contextScope: "selection",
					fileHead: "",
					contextBefore: "",
					contextAfter: "",
				};
				const r = okOrThrow("explain", await executor(ctx, a.threadId, "client_explain_diff_selection", params, a.wake, 120_000));
				const result = isRecord(r.result) ? r.result : r;
				return typeof result.explanation === "string" ? text(result.explanation) : json(result);
			}),
	);

	server.registerTool(
		"amp_ship",
		{
			title: "Ship the thread's changes",
			description:
				"Sends the project's ship prompt (commit, push, open or update the PR) to the thread as a user message, like the web's Ship button. " +
				"The prompt comes from Amp's ship workflow, else the project's custom ship prompt, else a plain default. UNVERIFIED: resolveShipWorkflowPrompt is not called by the CLI.",
			inputSchema: z.object({ threadId }),
			annotations: WRITE,
		},
		async (a) =>
			run(ctx, "amp_ship", a.threadId, async () => {
				let prompt: string | undefined;
				let source = "workflow";
				try {
					const r = await internal<unknown>(ctx.amp, "resolveShipWorkflowPrompt", { thread: a.threadId });
					prompt = typeof r === "string" ? r : isRecord(r) && typeof r.prompt === "string" ? r.prompt : undefined;
				} catch {}
				if (!prompt) {
					source = "project";
					try {
						const r = await internal<unknown>(ctx.amp, "getThreadProject", { thread: a.threadId });
						const project = isRecord(r) && isRecord(r.project) ? r.project : r;
						if (isRecord(project) && typeof project.customShipPrompt === "string" && project.customShipPrompt.trim()) prompt = project.customShipPrompt;
					} catch {}
				}
				if (!prompt) {
					source = "default";
					prompt = "Ship it: commit, push, and open or update the PR per the project's workflow.";
				}
				const sent = await appendUserMessage(ctx.amp, a.threadId, { content: [{ type: "text", text: prompt }], messageId: newMessageId() });
				return json({ sent: true, messageId: sent.messageId, promptSource: source, prompt, sentAt: Date.now() });
			}),
	);

	server.registerTool(
		"amp_exec",
		{
			title: "Run a shell command",
			description:
				"Runs a command in a fresh shell in the thread's workspace through the executor terminal, and returns its output and exit code. " +
				"It does not appear in the thread's transcript and the agent does not see it. Output is ANSI-stripped and may be truncated. " +
				"Needs a connected executor; wake:true starts one, which bills an orb.",
			inputSchema: z.object({ threadId, command: z.string(), timeoutSeconds: z.number().int().min(1).max(50).default(30), wake }),
			annotations: WRITE,
		},
		async (a) =>
			run(ctx, "amp_exec", a.threadId, async () => {
				const r = await ctx.thread(a.threadId).exec(a.threadId, a.command, a.timeoutSeconds * 1000, a.wake);
				return json({ exitCode: r.exitCode, timedOut: r.timedOut, truncated: r.truncated, output: r.output });
			}),
	);

	server.registerTool(
		"amp_terminal",
		{
			title: "Interactive terminal",
			description:
				"An interactive PTY in the thread's workspace: open (optionally reattaching with sessionKey), write input (use \\r for Enter), read output (waitMs to wait for more), close. " +
				"WARNING: an open terminal keeps the thread socket open, which silences Ben's phone turn-end alert for that thread until you close it or it sits idle for 60 s. Close it when done. " +
				"Needs a connected executor; wake:true on open starts one, which bills an orb.",
			inputSchema: z.object({
				threadId,
				action: z.enum(["open", "write", "read", "close"]),
				data: z.string().optional().describe("Input for write"),
				sessionKey: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional().describe("Reattach to a persistent PTY on open"),
				waitMs: z.number().int().min(0).max(30_000).optional(),
				wake,
			}),
			annotations: WRITE,
		},
		async (a) =>
			run(ctx, "amp_terminal", a.threadId, async () => {
				const stub = ctx.thread(a.threadId);
				switch (a.action) {
					case "open":
						return json(await stub.terminal({ action: "open", threadId: a.threadId, sessionKey: a.sessionKey, wake: a.wake }));
					case "write":
						if (a.data === undefined) return toolError("write needs data");
						return json(await stub.terminal({ action: "write", threadId: a.threadId, data: a.data }));
					case "read":
						return json(await stub.terminal({ action: "read", threadId: a.threadId, waitMs: a.waitMs }));
					case "close":
						return json(await stub.terminal({ action: "close", threadId: a.threadId }));
				}
			}),
	);

	server.registerTool(
		"amp_orb",
		{
			title: "Orb control",
			description:
				"Orb actions for a thread: metrics (CPU, memory, disk), restart_processes (refreshes env and secrets, restarts orb processes and managed services), " +
				"services_ensure (starts the services in .amp/services.yaml; needs a connected executor, wake:true starts one, which bills an orb).",
			inputSchema: z.object({ threadId, action: z.enum(["metrics", "restart_processes", "services_ensure"]), wake }),
			annotations: WRITE,
		},
		async (a) =>
			run(ctx, "amp_orb", a.threadId, async () => {
				if (a.action === "metrics") return json(await internal(ctx.amp, "getOrbSystemMetrics", { threadID: a.threadId }));
				if (a.action === "restart_processes") return json(await internal(ctx.amp, "restartOrbProcesses", { threadID: a.threadId }) ?? { ok: true });
				return json(okOrThrow("services_ensure", await executor(ctx, a.threadId, "client_orb_services_ensure", {}, a.wake, 120_000)));
			}),
	);

	server.registerTool(
		"amp_portal",
		{
			title: "Thread portal",
			description:
				"A thread's portal for a port: url (the public portal URL), login_url (a one-time signed-in URL, valid about 60 s, that sets the portal cookie), " +
				"set_hostname (a custom portal hostname; takeOver moves it from another thread).",
			inputSchema: z.object({
				threadId,
				port: z.number().int().min(1).max(65535),
				action: z.enum(["url", "login_url", "set_hostname"]),
				hostname: z.string().optional(),
				takeOver: z.boolean().optional(),
			}),
			annotations: IDEMPOTENT_WRITE,
		},
		async (a) =>
			run(ctx, "amp_portal", a.threadId, async () => {
				if (a.action === "set_hostname") {
					if (!a.hostname) return toolError("set_hostname needs hostname");
					return json(await internal(ctx.amp, "setThreadPortalHostname", { threadID: a.threadId, port: a.port, hostname: a.hostname, ...(a.takeOver === undefined ? {} : { takeOver: a.takeOver }) }));
				}
				const resolved = await internal<{ url: string }>(ctx.amp, "resolveThreadPortalURL", { threadID: a.threadId, port: a.port });
				if (a.action === "url") return json(resolved);
				const login = await internal<{ url: string; expiresAt?: string; oneTime?: boolean }>(ctx.amp, "mintPortalLoginURL", { url: resolved.url });
				return json({ portalURL: resolved.url, ...login });
			}),
	);
};
