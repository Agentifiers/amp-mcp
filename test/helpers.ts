// Test helpers: call the deployed Worker's MCP endpoint with the static token, and fake Amp's HTTP API.
import { env, exports } from "cloudflare:workers";
import { vi } from "vitest";

export const ORIGIN = "https://mcp.test";
export const TOKEN = env.MCP_TOKEN;

let rpcId = 0;

/** POSTs one JSON-RPC message to /mcp and returns the parsed result (JSON or the last SSE `data:` event). */
export async function mcp(method: string, params: Record<string, unknown> = {}, token = TOKEN): Promise<{ status: number; body: any }> {
	const res = await exports.default.fetch(
		new Request(`${ORIGIN}/mcp`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2025-06-18",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
		}),
	);
	const text = await res.text();
	const data = text.includes("data:") ? text.split("\n").filter((l) => l.startsWith("data:")).at(-1)!.slice(5) : text;
	let body: any = data;
	try {
		body = JSON.parse(data);
	} catch {}
	return { status: res.status, body };
}

/** Calls one tool and returns `{isError, text, json}` from its first text block. */
export async function callTool(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string; json: any; raw: any }> {
	const { body } = await mcp("tools/call", { name, arguments: args });
	if (body?.error) throw new Error(`tools/call ${name}: ${JSON.stringify(body.error)}`);
	const text = body.result?.content?.find((c: any) => c.type === "text")?.text ?? "";
	let json: any;
	try {
		json = JSON.parse(text);
	} catch {}
	return { isError: body.result?.isError === true, text, json, raw: body.result };
}

export async function listTools(): Promise<string[]> {
	const { body } = await mcp("tools/list");
	return body.result.tools.map((t: { name: string }) => t.name);
}

export type AmpRoute = (req: Request, body: any) => Response | Promise<Response> | undefined;

/**
 * Replaces global fetch for requests to env.AMP_URL (and any other origin a route claims). Routes are tried in
 * order; the first that returns a Response wins. Unmatched requests fail the test loudly.
 * Internal RPC: `ampInternal({ listThreads: (params) => [...] })`.
 */
export function mockFetch(...routes: AmpRoute[]) {
	const calls: { url: string; method: string; headers: Headers; body: any }[] = [];
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
		const req = new Request(input, init);
		const raw = await req.clone().text();
		let body: any = raw;
		try {
			body = JSON.parse(raw);
		} catch {}
		calls.push({ url: req.url, method: req.method, headers: req.headers, body });
		for (const r of routes) {
			const res = await r(req, body);
			if (res) return res;
		}
		throw new Error(`unmocked fetch ${req.method} ${req.url}`);
	});
	return { calls, restore: () => spy.mockRestore() };
}

/** Route for `/api/internal?<method>`: answers `{ok:true, result}` from a handler per method. */
export function ampInternal(handlers: Record<string, (params: any) => unknown>): AmpRoute {
	return (req, body) => {
		const url = new URL(req.url);
		if (!req.url.startsWith(env.AMP_URL) || url.pathname !== "/api/internal") return undefined;
		const h = handlers[body.method];
		if (!h) return Response.json({ ok: false, error: { code: "not-mocked", message: body.method } }, { status: 400 });
		return Response.json({ ok: true, result: h(body.params) });
	};
}

/** Route for one Amp path (exact pathname match). */
export function ampPath(method: string, pathname: string, answer: (req: Request, body: any) => Response | unknown): AmpRoute {
	return (req, body) => {
		const url = new URL(req.url);
		if (!req.url.startsWith(env.AMP_URL) || req.method !== method || url.pathname !== pathname) return undefined;
		const out = answer(req, body);
		return out instanceof Response ? out : Response.json(out);
	};
}
