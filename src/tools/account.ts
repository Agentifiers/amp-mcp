// Account tools: who am I, usage, agent modes, runners, projects. All plain HTTP; no sockets.
import { z } from "zod";
import { internal, userAction, userGrant } from "../amp";
import { isRecord } from "../rivet";
import { json, READ, run, type ToolGroup } from "./context";

const SECRET_KEY = /token|secret|password|apikey|api_key|accesskey|credential/i;

/** Drops any field whose name looks like a credential, at any depth. */
function scrub(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(scrub);
	if (!isRecord(value)) return value;
	return Object.fromEntries(Object.entries(value).filter(([k]) => !SECRET_KEY.test(k)).map(([k, v]) => [k, scrub(v)]));
}

function list(result: unknown, key: string): unknown[] {
	if (Array.isArray(result)) return result;
	if (isRecord(result) && Array.isArray(result[key])) return result[key] as unknown[];
	return [];
}

export const accountTools: ToolGroup = (server, ctx) => {
	server.registerTool(
		"amp_whoami",
		{
			title: "Who am I",
			description:
				"Shows the Amp account this server acts as (getUserInfo and the user actor id), how this MCP call authenticated, and protocol drift counters. Never returns secrets.",
			inputSchema: z.object({}),
			annotations: READ,
		},
		async () =>
			run(ctx, "amp_whoami", undefined, async () => {
				const [user, grant] = await Promise.all([internal(ctx.amp, "getUserInfo"), userGrant(ctx.amp, "read")]);
				let drift: unknown;
				try {
					drift = await ctx.account().drift();
				} catch (e) {
					drift = `unavailable (${String((e as Error).message ?? e)})`;
				}
				return json({ user: scrub(user), userId: grant.userId, via: ctx.via, diagnostics: { drift } });
			}),
	);

	server.registerTool(
		"amp_usage",
		{
			title: "Usage and balance",
			description: "Shows Ben's Amp credit balance (userDisplayBalanceInfo). With threadId, also that thread's cost (threadDisplayCostInfo).",
			inputSchema: z.object({ threadId: z.string().optional().describe("Thread to price, such as T-…") }),
			annotations: READ,
		},
		async ({ threadId }) =>
			run(ctx, "amp_usage", threadId, async () => {
				const [balance, thread] = await Promise.all([
					internal(ctx.amp, "userDisplayBalanceInfo", { markdown: false }),
					threadId ? internal(ctx.amp, "threadDisplayCostInfo", { threadID: threadId, markdown: false }) : Promise.resolve(undefined),
				]);
				return json(threadId ? { balance, thread } : { balance });
			}),
	);

	server.registerTool(
		"amp_list_agent_modes",
		{
			title: "List agent modes",
			description: "Lists agent modes (listAgentModes) and the model catalog (getAgentModelCatalog). Pass a mode key as agentMode to amp_create_thread or amp_send.",
			inputSchema: z.object({}),
			annotations: READ,
		},
		async () =>
			run(ctx, "amp_list_agent_modes", undefined, async () => {
				const [modes, catalog] = await Promise.all([internal(ctx.amp, "listAgentModes"), internal(ctx.amp, "getAgentModelCatalog")]);
				return json({ modes, catalog });
			}),
	);

	server.registerTool(
		"amp_list_runners",
		{
			title: "List runners",
			description:
				"Lists Ben's registered runners (machines that can run threads) with their directories and the agent mode keys each supports. Use a runnerId with amp_create_thread{executor:\"runner\"}.",
			inputSchema: z.object({}),
			annotations: READ,
		},
		async () =>
			run(ctx, "amp_list_runners", undefined, async () => {
				const [fromInternal, fromActor] = await Promise.all([
					internal(ctx.amp, "listRunners").then((r) => list(r, "runners")),
					userAction(ctx.amp, "listRunners", [], "read").then(
						(r) => list(r, "runners"),
						(e: Error) => e,
					),
				]);
				const actorRunners = fromActor instanceof Error ? [] : fromActor;
				const byId = new Map<string, Record<string, unknown>>();
				const order: string[] = [];
				const add = (r: unknown, withModes: boolean) => {
					if (!isRecord(r)) return;
					const id = String(r.runnerId ?? r.id ?? r.name ?? order.length);
					const { agentModes, ...rest } = r;
					const prev = byId.get(id);
					if (!prev) order.push(id);
					const merged: Record<string, unknown> = { ...rest, ...prev };
					if (withModes && Array.isArray(agentModes)) {
						merged.agentModes = agentModes.map((m) => (isRecord(m) ? (m.key ?? m.label) : m));
					}
					byId.set(id, merged);
				};
				for (const r of fromInternal) add(r, false);
				for (const r of actorRunners) add(r, true);
				return json({
					runners: order.map((id) => byId.get(id)),
					...(fromActor instanceof Error ? { agentModesUnavailable: fromActor.message } : {}),
				});
			}),
	);

	server.registerTool(
		"amp_list_projects",
		{
			title: "List projects",
			description: "Lists Amp projects Ben can access (listAccessibleProjects). Pass a project id as projectID to amp_create_thread{executor:\"orb\"}.",
			inputSchema: z.object({}),
			annotations: READ,
		},
		async () => run(ctx, "amp_list_projects", undefined, async () => json(await internal(ctx.amp, "listAccessibleProjects"))),
	);
};
