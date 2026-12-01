// Account administration over internal RPC: projects, automations, secrets, model provider keys, MCP approvals,
// Boxes (perma-orbs), and the Mac sidecar. Method and param names are from private-protocol.md Appendix A.
import { z } from "zod";
import { internal } from "../amp";
import { isRecord } from "../rivet";
import { DESTRUCTIVE, READ, WRITE, json, run, toolError, type ToolGroup } from "./context";

const record = z.record(z.string(), z.unknown());

/**
 * A settings target. Amp's exact shape is unconfirmed; the one seen on the wire is `{kind:"workspace", workspaceName}`
 * (`settingsTarget` in s19). Shorthands: `workspace:<name>`, `project:<id>`, `user`. Objects pass through as given.
 */
const target = z
	.union([z.string(), record])
	.describe('Settings target: an object passed as is (seen on the wire: {"kind":"workspace","workspaceName":"…"}), or a shorthand "workspace:<name>", "project:<id>", "user". Shape UNVERIFIED.');

export function parseTarget(t: string | Record<string, unknown>): Record<string, unknown> {
	if (typeof t !== "string") return t;
	const [kind, ...rest] = t.split(":");
	const value = rest.join(":");
	if (kind === "workspace") return { kind: "workspace", workspaceName: value };
	if (kind === "project") return { kind: "project", projectID: value };
	return { kind: kind! };
}

/** Removes anything that could carry a secret value, recursively. Names, kinds, and timestamps stay. */
export function stripSecretValues(v: unknown): unknown {
	if (Array.isArray(v)) return v.map(stripSecretValues);
	if (!isRecord(v)) return v;
	const out: Record<string, unknown> = {};
	for (const [k, val] of Object.entries(v)) {
		if (/^(value|secret|secretValue|plaintext|token|apiKey|key|ciphertext|encryptedValue)$/i.test(k)) continue;
		out[k] = stripSecretValues(val);
	}
	return out;
}

export const adminTools: ToolGroup = (server, ctx) => {
	server.registerTool(
		"amp_project",
		{
			title: "Project settings",
			description:
				"Reads (get) or changes (update) an Amp project. update takes changes with any of: name, description, icon, repositoryURL, repositoryMode, remoteURLs, additionalRepositories, " +
				"baseBranch, changesWorkflow, customShipPrompt, preCloneScript, preSetupScript, desktopResumeScript, environmentResource, orbCommitAuthor, macSidecarImage, listedOnAmpStore, remixable.",
			inputSchema: z.object({ action: z.enum(["get", "update"]), projectID: z.string(), changes: record.optional() }),
			annotations: WRITE,
		},
		async (a) =>
			run(ctx, "amp_project", undefined, async () => {
				if (a.action === "get") return json(await internal(ctx.amp, "getProject", { projectID: a.projectID }));
				if (!a.changes || Object.keys(a.changes).length === 0) return toolError("update needs changes");
				const { projectID: _ignored, ...changes } = a.changes;
				return json(await internal(ctx.amp, "updateProject", { ...changes, projectID: a.projectID }));
			}),
	);

	server.registerTool(
		"amp_automations",
		{
			title: "Automations (schedules)",
			description:
				"Lists and manages Amp automations, such as scheduled prompts sent to a thread. create needs fields {title, prompt, targetThreadID, trigger, runMode?, agentMode?}; " +
				'a schedule trigger looks like {"provider":"schedule","schedule":"0 9 * * *"}. update takes automationID and fields {title?, prompt?, trigger?, runMode?, agentMode?, enabled?}. ' +
				"pause and resume set enabled. delete is DESTRUCTIVE. create, pause, resume and delete are UNVERIFIED live (list is verified).",
			inputSchema: z.object({
				action: z.enum(["list", "create", "update", "pause", "resume", "delete"]),
				automationID: z.string().optional(),
				fields: record.optional(),
			}),
			annotations: DESTRUCTIVE,
		},
		async (a) =>
			run(ctx, "amp_automations", undefined, async () => {
				switch (a.action) {
					case "list":
						return json(await internal(ctx.amp, "listAutomations", {}));
					case "create":
						if (!a.fields) return toolError("create needs fields {title, prompt, targetThreadID, trigger}");
						return json(await internal(ctx.amp, "createAutomation", { idempotencyKey: crypto.randomUUID(), ...a.fields }));
				}
				if (!a.automationID) return toolError(`${a.action} needs automationID`);
				if (a.action === "delete") return json((await internal(ctx.amp, "deleteAutomation", { automationID: a.automationID })) ?? { deleted: true });
				const fields = a.action === "update" ? (a.fields ?? {}) : { enabled: a.action === "resume" };
				return json(await internal(ctx.amp, "updateAutomation", { ...fields, automationID: a.automationID }));
			}),
	);

	server.registerTool(
		"amp_secrets",
		{
			title: "Environment secrets",
			description:
				"Lists, sets, or deletes environment variable secrets that orbs and runners receive. Values are never returned: list shows names and metadata only. " +
				"After changing a secret, an orb picks it up with amp_orb restart_processes.",
			inputSchema: z.object({ action: z.enum(["list", "set", "delete"]), target, name: z.string().optional(), value: z.string().optional() }),
			annotations: DESTRUCTIVE,
		},
		async (a) =>
			run(ctx, "amp_secrets", undefined, async () => {
				const t = parseTarget(a.target);
				if (a.action === "list") return json(stripSecretValues(await internal(ctx.amp, "listEnvVarSecrets", { target: t })));
				if (!a.name) return toolError(`${a.action} needs name`);
				if (a.action === "delete") {
					await internal(ctx.amp, "deleteEnvVarSecret", { target: t, name: a.name });
					return json({ deleted: a.name });
				}
				if (a.value === undefined) return toolError("set needs value");
				await internal(ctx.amp, "setEnvVarSecret", { target: t, name: a.name, value: a.value });
				return json({ set: a.name });
			}),
	);

	server.registerTool(
		"amp_model_providers",
		{
			title: "Model provider keys",
			description:
				"Manages bring-your-own model provider keys: list (needs target), test, set_active (active), set_priority (priority), delete (DESTRUCTIVE). Secrets are never returned.",
			inputSchema: z.object({
				action: z.enum(["list", "test", "set_active", "set_priority", "delete"]),
				target: target.optional(),
				connectionID: z.string().optional(),
				active: z.boolean().optional(),
				priority: z.number().int().optional(),
			}),
			annotations: DESTRUCTIVE,
		},
		async (a) =>
			run(ctx, "amp_model_providers", undefined, async () => {
				const t = a.target === undefined ? {} : { target: parseTarget(a.target) };
				if (a.action === "list") {
					if (!a.target) return toolError("list needs target");
					return json(stripSecretValues(await internal(ctx.amp, "listModelProviderKeys", t)));
				}
				if (!a.connectionID) return toolError(`${a.action} needs connectionID`);
				const id = { connectionID: a.connectionID };
				switch (a.action) {
					case "test":
						return json(stripSecretValues(await internal(ctx.amp, "testModelProviderKey", { ...t, ...id })));
					case "set_active":
						if (a.active === undefined) return toolError("set_active needs active");
						return json(stripSecretValues((await internal(ctx.amp, "setModelProviderKeyActive", { ...t, ...id, active: a.active })) ?? { ok: true }));
					case "set_priority":
						if (a.priority === undefined) return toolError("set_priority needs priority");
						return json(stripSecretValues((await internal(ctx.amp, "setModelProviderKeyPriority", { ...id, priority: a.priority })) ?? { ok: true }));
					case "delete":
						return json((await internal(ctx.amp, "deleteModelProviderKey", { ...t, ...id })) ?? { deleted: a.connectionID });
				}
			}),
	);

	server.registerTool(
		"amp_mcp_approvals",
		{
			title: "MCP server approvals",
			description: "Lists MCP server approvals, or approves a server. approve needs serverName, specHash, command (as listed), and scope.",
			inputSchema: z.object({
				action: z.enum(["list", "approve"]),
				serverName: z.string().optional(),
				specHash: z.string().optional(),
				command: z.unknown().optional(),
				scope: z.string().optional(),
			}),
			annotations: WRITE,
		},
		async (a) =>
			run(ctx, "amp_mcp_approvals", undefined, async () => {
				if (a.action === "list") return json(await internal(ctx.amp, "listMCPServerApprovals", {}));
				if (!a.serverName || !a.specHash || a.command === undefined || !a.scope) return toolError("approve needs serverName, specHash, command, and scope");
				return json((await internal(ctx.amp, "approveMCPServer", { serverName: a.serverName, specHash: a.specHash, command: a.command, scope: a.scope })) ?? { approved: true });
			}),
	);

	server.registerTool(
		"amp_boxes",
		{
			title: "Boxes (perma-orbs)",
			description:
				"Lists Ben's always-on Boxes, or runs a command on one. exec takes box (the Box identifier fields as list shows them, e.g. {\"name\":\"…\"}), command, and timeoutMs. " +
				"UNVERIFIED: execPermaOrb's identifier fields are not decoded from the CLI; this passes box through as given.",
			inputSchema: z.object({
				action: z.enum(["list", "exec"]),
				box: record.optional(),
				deploymentName: z.string().optional(),
				command: z.string().optional(),
				timeoutMs: z.number().int().min(1).max(600_000).optional(),
			}),
			annotations: WRITE,
		},
		async (a) =>
			run(ctx, "amp_boxes", undefined, async () => {
				if (a.action === "list") return json(await internal(ctx.amp, "listPermaOrbs", {}));
				if (!a.box || !a.command) return toolError("exec needs box and command");
				return json(
					await internal(ctx.amp, "execPermaOrb", {
						...a.box,
						command: a.command,
						...(a.deploymentName ? { deploymentName: a.deploymentName } : {}),
						...(a.timeoutMs ? { timeoutMs: a.timeoutMs } : {}),
					}),
				);
			}),
	);

	server.registerTool(
		"amp_mac_sidecar",
		{
			title: "Mac sidecar status",
			description: "Shows the status of a thread's macOS sidecar (status only).",
			inputSchema: z.object({ threadId: z.string(), action: z.enum(["status"]).default("status") }),
			annotations: READ,
		},
		async (a) => run(ctx, "amp_mac_sidecar", a.threadId, async () => json((await internal(ctx.amp, "getMacSidecar", { threadID: a.threadId })) ?? { sidecar: null })),
	);
};
