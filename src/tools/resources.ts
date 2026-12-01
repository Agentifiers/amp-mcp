// MCP resources (thread metadata, transcript tail, last diff capture) and prompts (ship, review, update-base, refactor-commits).
import { ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import { internal } from "../amp";
import { isRecord } from "../rivet";
import type { ToolGroup } from "./context";
import { diffCaptureSummary } from "./workspace";

/** Renders `getThreadTail` messages as short Markdown: text in full, tool calls and results as one line each. */
export function transcriptMarkdown(title: string, messages: unknown[]): string {
	const out = [`# ${title}`];
	for (const m of messages) {
		if (!isRecord(m)) continue;
		const parts: string[] = [];
		for (const c of Array.isArray(m.content) ? m.content : []) {
			if (!isRecord(c)) continue;
			if (c.type === "text" && typeof c.text === "string") parts.push(c.text);
			else if (c.type === "tool_use") parts.push(`> tool call: \`${String(c.name)}\``);
			else if (c.type === "tool_result") {
				const status = isRecord(c.run) ? c.run.status : undefined;
				parts.push(`> tool result${status ? ` (${String(status)})` : ""}`);
			} else if (c.type === "image") parts.push("> [image]");
		}
		if (parts.length) out.push(`## ${String(m.role ?? "?")}\n\n${parts.join("\n\n")}`);
	}
	return out.join("\n\n");
}

const PROMPTS = {
	ship: "Ship the changes in this thread: commit them with a clear message, push the branch, and open or update the pull request according to the project's workflow.",
	review:
		"Review the uncommitted changes and recent commits in this thread's workspace. Report bugs, risky changes, and missing tests, most important first, with file and line for each. Do not edit files.",
	"update-base": "Update this branch with the latest base branch: fetch, then rebase onto (or merge) the base branch, resolve any conflicts, and confirm the build and tests still pass.",
	"refactor-commits":
		"Rewrite this branch's commits into a clean, reviewable sequence: each commit one logical change with a clear message, and every commit building and passing tests. Do not change the final tree.",
} as const;

export const resourceTools: ToolGroup = (server, ctx) => {
	const threadIdOf = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

	server.registerResource(
		"thread",
		new ResourceTemplate("amp://threads/{threadId}", { list: undefined }),
		{ title: "Amp thread", description: "A thread's metadata as JSON.", mimeType: "application/json" },
		async (uri, vars) => {
			const thread = await internal(ctx.amp, "getThread", { thread: threadIdOf(vars.threadId) });
			return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(thread, null, 2) }] };
		},
	);

	server.registerResource(
		"thread-transcript",
		new ResourceTemplate("amp://threads/{threadId}/transcript", { list: undefined }),
		{ title: "Amp thread transcript", description: "The last 50 messages of a thread as Markdown.", mimeType: "text/markdown" },
		async (uri, vars) => {
			const id = threadIdOf(vars.threadId);
			const tail = await internal<{ thread?: { title?: string }; messages?: unknown[]; hasMoreBefore?: boolean }>(ctx.amp, "getThreadTail", { thread: id, limit: 50 });
			const title = tail?.thread?.title ?? id;
			const md = (tail?.hasMoreBefore ? "_Earlier messages omitted._\n\n" : "") + transcriptMarkdown(title, tail?.messages ?? []);
			return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: md }] };
		},
	);

	server.registerResource(
		"thread-diff",
		new ResourceTemplate("amp://threads/{threadId}/diff", { list: undefined }),
		{ title: "Amp thread diff capture", description: "Files in the last diff capture Amp recorded for a thread (no executor needed).", mimeType: "application/json" },
		async (uri, vars) => {
			const summary = await diffCaptureSummary(ctx, threadIdOf(vars.threadId));
			return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(summary, null, 2) }] };
		},
	);

	for (const [name, fallback] of Object.entries(PROMPTS)) {
		server.registerPrompt(
			name,
			{
				title: `Amp: ${name}`,
				description: `The "${name}" instruction for a thread, expanded by Amp when it has a saved prompt by that name, else a built-in text. Send it with amp_send.`,
				argsSchema: z.object({ threadId: z.string().describe("Thread ID, T-…") }),
			},
			async ({ threadId }) => {
				let body: string = fallback;
				try {
					// expandPrompt(thread, name) is in Appendix A but the CLI does not call it; any failure falls back.
					const r = await internal<unknown>(ctx.amp, "expandPrompt", { thread: threadId, name });
					const expanded = typeof r === "string" ? r : isRecord(r) && typeof r.prompt === "string" ? r.prompt : isRecord(r) && typeof r.text === "string" ? r.text : undefined;
					if (expanded?.trim()) body = expanded;
				} catch {}
				return {
					description: `${name} for ${threadId}`,
					messages: [{ role: "user", content: { type: "text", text: `Send this to Amp thread ${threadId} with amp_send:\n\n${body}` } }],
				};
			},
		);
	}
};
