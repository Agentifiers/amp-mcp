// Shared plumbing for tool groups: the per-request context, result helpers, and error mapping.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { AmpError, type AmpEnv } from "../amp";
import type { AccountApi, ThreadSessionApi } from "../sessions/types";

export type ToolContext = {
	env: Env;
	amp: AmpEnv;
	/** How the caller authenticated. */
	via: "oauth" | "static";
	/** The single Account DO. */
	account(): DurableObjectStub & AccountApi;
	/** The ThreadSession DO for one thread. */
	thread(threadId: string): DurableObjectStub & ThreadSessionApi;
	/** Records an audit row (tool, thread, time; no payload). Never throws. */
	audit(tool: string, threadId: string | undefined, ok: boolean, ms: number): void;
	waitUntil(p: Promise<unknown>): void;
};

/** A tool group registers its tools on the server. `index.ts` calls every group named in TOOLSETS. */
export type ToolGroup = (server: McpServer, ctx: ToolContext) => void;

export function json(value: unknown): CallToolResult {
	return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

export function text(value: string): CallToolResult {
	return { content: [{ type: "text", text: value }] };
}

export function toolError(message: string, data?: unknown): CallToolResult {
	return { isError: true, content: [{ type: "text", text: data === undefined ? message : `${message}\n${JSON.stringify(data, null, 2)}` }] };
}

/** Amp policy gates are reported as is and never retried around (plan, Policy). */
const POLICY_CODES = new Set(["SUDO_AUTH_REQUIRED", "THREAD_ARCHIVED", "ORB_CREATION_REAUTH_REQUIRED", "permission-denied", "auth-required"]);

/**
 * Runs a tool body, audits it, and turns thrown errors into MCP tool errors with Amp's code and message.
 * Use it for every tool: `run(ctx, "amp_x", args.threadId, async () => json(...))`.
 */
export async function run(ctx: ToolContext, tool: string, threadId: string | undefined, body: () => Promise<CallToolResult>): Promise<CallToolResult> {
	const t0 = Date.now();
	try {
		const result = await body();
		ctx.audit(tool, threadId, !result.isError, Date.now() - t0);
		return result;
	} catch (e) {
		ctx.audit(tool, threadId, false, Date.now() - t0);
		if (e instanceof AmpError) {
			const policy = POLICY_CODES.has(e.code) ? " (Amp policy; not retried)" : "";
			return toolError(`Amp error ${e.code}${policy}: ${e.message}`, e.data);
		}
		const err = e as { code?: unknown; message?: unknown; remote?: unknown };
		// Errors thrown inside a DO cross RPC as plain Errors; AmpError's code survives in the message prefix.
		return toolError(String(err.message ?? e));
	}
}

/** MCP annotations, so clients can ask before destructive calls. */
export const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
export const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
export const IDEMPOTENT_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;

export function webThreadURL(env: Pick<Env, "AMP_URL">, threadId: string): string {
	return `${env.AMP_URL}/threads/${threadId}`;
}
