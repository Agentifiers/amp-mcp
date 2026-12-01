// Waiting and the account event feed, both served by the Account DO's user actor socket.
import { z } from "zod";
import { json, READ, run, type ToolGroup } from "./context";

export const waitTools: ToolGroup = (server, ctx) => {
	server.registerTool(
		"amp_wait",
		{
			title: "Wait for threads",
			description:
				'Blocks until a thread\'s turn ends (until:"idle"), it needs Ben (until:"gate"), or either ("any"), up to timeoutSeconds. Use it after amp_send or amp_create_thread with their sentAt as sinceMs instead of polling; on timedOut, call it again.',
			inputSchema: z.object({
				threadIds: z.array(z.string()).optional().describe("Threads to watch; omit for any thread"),
				until: z.enum(["idle", "gate", "any"]).default("idle"),
				timeoutSeconds: z.number().int().min(1).max(50).default(45),
				sinceMs: z.number().optional().describe("Epoch ms (sentAt from amp_send); a turn that ended before it does not count"),
			}),
			annotations: READ,
		},
		async (args) =>
			run(ctx, "amp_wait", args.threadIds?.length === 1 ? args.threadIds[0] : undefined, async () =>
				json(
					await ctx.account().wait({
						until: args.until,
						timeoutSeconds: args.timeoutSeconds,
						...(args.threadIds?.length ? { threadIds: args.threadIds } : {}),
						...(args.sinceMs !== undefined ? { sinceMs: args.sinceMs } : {}),
					}),
				),
			),
	);

	server.registerTool(
		"amp_events",
		{
			title: "Account events",
			description:
				"Returns account events (turn ended, needs you, working, error, executor) after cursor, oldest first. Pass the returned cursor next time to get only newer events.",
			inputSchema: z.object({
				cursor: z.number().int().min(0).optional(),
				limit: z.number().int().min(1).max(500).optional(),
			}),
			annotations: READ,
		},
		async (args) => run(ctx, "amp_events", undefined, async () => json(await ctx.account().events(args.cursor, args.limit))),
	);
};
