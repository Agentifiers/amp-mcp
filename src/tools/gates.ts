// Human gates: tool approvals, agent questions, plugin dialogs. Listing and answering open a thread socket briefly.
import { z } from "zod";
import type { Gate, GateAnswer, ThreadStatus } from "../sessions/types";
import { json, READ, run, type ToolGroup, toolError, WRITE, webThreadURL } from "./context";

const PARALLEL = 5;

export const gateTools: ToolGroup = (server, ctx) => {
	const render = (g: Gate, title?: string) => ({
		threadId: g.threadId,
		title: title ?? null,
		gateId: g.gateId,
		kind: g.kind,
		method: g.method,
		question: g.title ?? null,
		message: g.message ?? null,
		options: g.options ?? null,
		url: webThreadURL(ctx.env, g.threadId),
	});

	server.registerTool(
		"amp_list_gates",
		{
			title: "List pending gates",
			description:
				"Lists pending tool approvals and agent questions, for one thread or every thread that needs Ben. Answer with amp_answer_gate using threadId and gateId.",
			inputSchema: z.object({ threadId: z.string().optional() }),
			annotations: READ,
		},
		async ({ threadId }) =>
			run(ctx, "amp_list_gates", threadId, async () => {
				if (threadId) {
					const gates = await ctx.thread(threadId).listGates(threadId);
					return json({ gates: gates.map((g) => render(g)) });
				}
				const waiting = (await ctx.account().statuses()).filter((s) => s.indicator?.kind === "action-required");
				const out: unknown[] = [];
				const queue = [...waiting];
				const worker = async () => {
					for (let s = queue.shift(); s; s = queue.shift()) out.push(...(await gatesFor(s)));
				};
				const gatesFor = async (s: ThreadStatus): Promise<unknown[]> => {
					const base = { threadId: s.threadId, title: s.title ?? null, indicator: s.indicator?.description ?? null, url: webThreadURL(ctx.env, s.threadId) };
					try {
						const gates = await ctx.thread(s.threadId).listGates(s.threadId);
						return gates.length ? gates.map((g) => render(g, s.title)) : [{ ...base, note: "Needs you, but no gate came back; answer on web." }];
					} catch (e) {
						return [{ ...base, note: `Could not read gates (${(e as Error).message}); answer on web.` }];
					}
				};
				await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, worker));
				return json({ gates: out, threadsNeedingYou: waiting.length });
			}),
	);

	server.registerTool(
		"amp_answer_gate",
		{
			title: "Answer a gate",
			description:
				"Answers one gate. Approvals offer only allow once (approve:true) or reject with feedback (rejectFeedback); \"Allow All\" is never sent. For questions and dialogs pass result: an option string, a boolean for a confirm, or text for an input.",
			inputSchema: z.object({
				threadId: z.string(),
				gateId: z.string(),
				approve: z.boolean().optional().describe("true: allow this one tool call"),
				rejectFeedback: z.string().min(1).optional().describe("Reject the tool call and tell the agent why. A plugin approval shown as a confirm (method ui.confirm) takes no text: it is declined and the plugin writes the message the agent sees."),
				result: z.union([z.string(), z.boolean()]).optional().describe("Raw answer for a question or dialog"),
			}),
			annotations: WRITE,
		},
		async (args) =>
			run(ctx, "amp_answer_gate", args.threadId, async () => {
				const given = [args.approve === true, args.rejectFeedback !== undefined, args.result !== undefined].filter(Boolean).length;
				if (args.approve === false) return toolError("approve:false is not an answer; pass rejectFeedback to reject");
				if (given !== 1) return toolError("Pass exactly one of approve:true, rejectFeedback, or result");
				if (typeof args.result === "string" && /^\s*allow all/i.test(args.result)) {
					return toolError("Refused: \"Allow All\" answers are never sent. Use approve:true to allow once.");
				}
				const answer: GateAnswer =
					args.approve === true
						? { kind: "approve" }
						: args.rejectFeedback !== undefined
							? { kind: "reject", feedback: args.rejectFeedback }
							: { kind: "result", value: args.result };
				const out = await ctx.thread(args.threadId).answerGate(args.threadId, args.gateId, answer);
				return json({ ...out, url: webThreadURL(ctx.env, args.threadId) });
			}),
	);
};
