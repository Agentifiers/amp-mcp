// Contracts between the MCP tools and the two Durable Objects. Every value crosses DO RPC, so keep it plain data.

/**
 * One pending human gate on a thread: a tool approval, an agent question (ask_user_choice), or a plugin dialog.
 * All three arrive as `plugin_message{event:"plugin.ui.request_added"}` and are replayed in `plugin.ui.snapshot` (W5, W7).
 */
export type Gate = {
	/** The plugin UI `requestId`, such as `p-<uuid>-6`. */
	gateId: string;
	threadId: string;
	/** `approval` when requester is `executor-plugin` and the title is "Approval Required"; `question` for `server-tool`. */
	kind: "approval" | "question" | "dialog";
	/** `ui.select`, `ui.confirm`, `ui.input`, or something new (then answer it on the web). */
	method: string;
	title?: string;
	message?: string;
	/** For `ui.select`. Approval options never include the "Allow All…" choices; they are filtered out. */
	options?: string[];
	requester?: string;
	toolUseId?: string;
	createdAt?: string;
	/** The request as Amp sent it. */
	raw: unknown;
};

/**
 * `approve` answers "Allow Once". `reject` answers "Reject with feedback", then the follow-up `ui.input` with the
 * feedback (W5). `result` answers any gate with a raw value: an option string for `ui.select`, a boolean for
 * `ui.confirm`, a string for `ui.input`. "Allow All…" values are refused, never sent.
 */
export type GateAnswer = { kind: "approve" } | { kind: "reject"; feedback: string } | { kind: "result"; value: unknown };

/** The thread's current state, built from the connect burst after `client_resume` at the current version. */
export type ThreadState = {
	threadId: string;
	version: number;
	title?: string;
	agentState?: string;
	observers?: Record<string, unknown>;
	executorStatus?: Record<string, unknown>;
	queuedMessages?: unknown[];
	settings?: unknown;
	features?: unknown;
	openState?: unknown;
	activeError?: unknown;
	gates: Gate[];
};

export type RpcInput = {
	threadId: string;
	/** A `client_*` message type, such as `client_git_command`. */
	method: string;
	params?: Record<string, unknown>;
	/**
	 * Wait for the `*_result` notification for this request's `requestId` (added if missing) instead of only the
	 * JSON-RPC receipt. Results arrive twice; only the notification carries data (transport.md).
	 */
	awaitResult?: boolean;
	/** Default 45 s, at most 120 s. */
	timeoutMs?: number;
	/** Spawn the executor first if none is connected. A wake bills an orb, so tools pass it only on request. */
	wake?: boolean;
};

export type RpcOutput = {
	receipt: unknown;
	/** The `*_result` notification body when `awaitResult`. */
	result?: unknown;
	/** True when `awaitResult` and no result arrived in time. */
	timedOut?: boolean;
	/** Whether an executor was connected when the request went out. */
	hasExecutor: boolean;
};

export type ExecOutput = { output: string; exitCode?: number; timedOut: boolean; truncated: boolean };

export type TerminalInput =
	| { action: "open"; threadId: string; sessionKey?: string; cols?: number; rows?: number; wake?: boolean }
	| { action: "write"; threadId: string; data: string }
	| { action: "read"; threadId: string; waitMs?: number }
	| { action: "close"; threadId: string };

export type TerminalOutput = { open: boolean; output: string; exited?: unknown };

export type FrameLogEntry = { n: number; at: string; dir: "send" | "recv" | "note"; type: string; data: unknown };

/** One entry from the user actor's `threadStatusUpdated`, merged over the last known summary. */
export type ThreadStatus = {
	threadId: string;
	title?: string;
	state?: string;
	executorConnected?: boolean;
	hasUnreadMessages?: boolean;
	indicator?: { kind: string; description?: string; observedAt?: string } | null;
	lastTurnEndedAt?: string;
	updatedAt?: string;
	[k: string]: unknown;
};

export type AccountEvent = {
	cursor: number;
	at: string;
	kind: "turn_ended" | "needs_you" | "working" | "error" | "executor" | "status";
	threadId: string;
	title?: string;
	detail?: unknown;
};

export type WaitInput = {
	threadIds?: string[];
	until: "idle" | "gate" | "any";
	timeoutSeconds: number;
	/** Epoch ms. For `idle`, only a turn that ended at or after this counts (pass amp_send's `sentAt`). */
	sinceMs?: number;
};
export type WaitOutput = { timedOut: boolean; matched: ThreadStatus[]; statuses: ThreadStatus[] };

/**
 * Public RPC methods of the ThreadSession DO (one per thread, `idFromName(threadId)`).
 * Every method opens the thread socket, does its work, and closes it before returning, so no socket is open
 * when a turn ends and Ben's phone still gets its alert. The only exception is an open `terminal` session.
 */
export interface ThreadSessionApi {
	state(threadId: string): Promise<ThreadState>;
	rpc(input: RpcInput): Promise<RpcOutput>;
	listGates(threadId: string): Promise<Gate[]>;
	answerGate(threadId: string, gateId: string, answer: GateAnswer): Promise<{ settled: boolean; followUp?: Gate }>;
	exec(threadId: string, command: string, timeoutMs: number, wake?: boolean): Promise<ExecOutput>;
	terminal(input: TerminalInput): Promise<TerminalOutput>;
	/** Spawns the executor (`client_spawn_executor`) and waits until it connects or fails. */
	spawn(threadId: string, executor: Record<string, unknown> | undefined, extra?: Record<string, unknown>, waitMs?: number): Promise<{ connected: boolean; status?: unknown }>;
	frames(threadId: string, since?: number): Promise<FrameLogEntry[]>;
}

/** Public RPC methods of the Account DO (a single instance, `idFromName("me")`). */
export interface AccountApi {
	wait(input: WaitInput): Promise<WaitOutput>;
	events(cursor?: number, limit?: number): Promise<{ cursor: number; events: AccountEvent[] }>;
	statuses(threadIds?: string[]): Promise<ThreadStatus[]>;
	audit(entry: AuditEntry): Promise<void>;
	auditLog(limit?: number): Promise<(AuditEntry & { at: string })[]>;
	/** Cached M2M v2 access token, refreshed when it has under 5 minutes left. */
	m2mToken(): Promise<string>;
	/** Counts unknown event types and gate shapes; shown in amp_whoami diagnostics. */
	drift(): Promise<Record<string, number>>;
	noteDrift(key: string): Promise<void>;
}

export type AuditEntry = { tool: string; threadId?: string; ok: boolean; via: "oauth" | "static"; ms: number };
