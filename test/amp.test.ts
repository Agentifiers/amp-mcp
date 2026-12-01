import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { AmpError, ampHttp, appendUserMessage, internal, messageIdFor, uploadAttachment, type AmpEnv } from "../src/amp";
import { ampPath, mockFetch } from "./helpers";

const amp: AmpEnv = { AMP_URL: env.AMP_URL, AMP_PAT: "sgamp_user_test", RIVET_PK: "pk_test" };
let restore: (() => void) | undefined;
afterEach(() => restore?.());

async function gunzip(body: ArrayBuffer): Promise<string> {
	return new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

describe("internal", () => {
	it("gzips a body over 25,600 bytes and not one under", async () => {
		const seen: { encoding: string | null; body: ArrayBuffer }[] = [];
		const m = mockFetch(async (req) => {
			seen.push({ encoding: req.headers.get("content-encoding"), body: await req.arrayBuffer() });
			return Response.json({ ok: true, result: 1 });
		});
		restore = m.restore;
		const big = { blob: "x".repeat(30_000) };
		await internal(amp, "big", big);
		await internal(amp, "small", { a: 1 });
		expect(seen[0]!.encoding).toBe("gzip");
		expect(JSON.parse(await gunzip(seen[0]!.body))).toEqual({ method: "big", params: big });
		expect(seen[1]!.encoding).toBeNull();
		expect(JSON.parse(new TextDecoder().decode(seen[1]!.body))).toEqual({ method: "small", params: { a: 1 } });
		expect(m.calls[0]!.url).toBe(`${env.AMP_URL}/api/internal?big`);
		expect(m.calls[0]!.headers.get("authorization")).toBe("Bearer sgamp_user_test");
	});

	it("turns an ok:false envelope into AmpError with Amp's code", async () => {
		restore = mockFetch(() => Response.json({ ok: false, error: { code: "permission-denied", message: "Permission denied" } })).restore;
		const err = (await internal(amp, "getThreadFileURLs", {}).catch((e: unknown) => e)) as AmpError;
		expect(err).toBeInstanceOf(AmpError);
		expect(err.code).toBe("permission-denied");
		expect(err.message).toBe("Permission denied");
	});

	it("maps 401 to AMP_PAT_REJECTED", async () => {
		restore = mockFetch(() => new Response("unauthorized", { status: 401 })).restore;
		const err = (await internal(amp, "getUserInfo").catch((e: unknown) => e)) as AmpError;
		expect(err).toBeInstanceOf(AmpError);
		expect(err.code).toBe("AMP_PAT_REJECTED");
		expect(err.status).toBe(401);
	});
});

describe("ampHttp", () => {
	it("rejects paths that could leave the Amp origin or the allowed prefixes", async () => {
		const m = mockFetch(() => Response.json({}));
		restore = m.restore;
		for (const p of ["/api/../x", "//evil.com/api/x", "https://evil.com/api/x", "/admin/x", "/api//x"]) {
			await expect(ampHttp(amp, "GET", p)).rejects.toMatchObject({ code: "BAD_PATH" });
		}
		expect(m.calls).toHaveLength(0);
	});

	it("passes an allowed path with the PAT", async () => {
		const m = mockFetch(ampPath("GET", "/api/threads/T-1/diff-captures/latest", () => new Response(null, { status: 204 })));
		restore = m.restore;
		const r = await ampHttp(amp, "GET", "/api/threads/T-1/diff-captures/latest");
		expect(r.status).toBe(204);
		expect(m.calls[0]!.headers.get("authorization")).toBe("Bearer sgamp_user_test");
	});
});

describe("appendUserMessage", () => {
	it("mints a wsToken, then posts client_append_user_msg to the threadActor rpc path", async () => {
		const m = mockFetch(
			ampPath("POST", "/api/thread-actors", () => ({ threadId: "T-1", wsToken: "ws-tok", threadVersion: 3 })),
			ampPath("POST", "/actors/gateway/threadActor/request/rpc", () => ({ jsonrpc: "2.0", id: "x", result: { ok: true } })),
		);
		restore = m.restore;
		const r = await appendUserMessage(amp, "T-1", { content: [{ type: "text", text: "hi" }], messageId: "M-abc" });
		expect(r).toEqual({ ok: true, messageId: "M-abc" });
		const call = m.calls[1]!;
		const u = new URL(call.url);
		expect(u.pathname).toBe("/actors/gateway/threadActor/request/rpc");
		expect(u.searchParams.get("rvt-key")).toBe("T-1");
		expect(JSON.parse(call.headers.get("x-rivet-conn-params")!)).toEqual({ wsToken: "ws-tok", transport: "json-rpc" });
		expect(call.body).toMatchObject({ jsonrpc: "2.0", method: "client_append_user_msg", params: { messageId: "M-abc", content: [{ type: "text", text: "hi" }] } });
	});

	it("throws the JSON-RPC error", async () => {
		restore = mockFetch(
			ampPath("POST", "/api/thread-actors", () => ({ threadId: "T-1", wsToken: "w", threadVersion: 1 })),
			ampPath("POST", "/actors/gateway/threadActor/request/rpc", () => ({ jsonrpc: "2.0", id: "x", error: { code: "THREAD_ARCHIVED", message: "archived" } })),
		).restore;
		await expect(appendUserMessage(amp, "T-1", { content: [], messageId: "M-1" })).rejects.toMatchObject({ code: "THREAD_ARCHIVED" });
	});
});

describe("messageIdFor", () => {
	it("is stable per key and differs across keys", async () => {
		const a1 = await messageIdFor("key-a");
		expect(a1).toMatch(/^M-[0-9A-Za-z]{22}$/);
		expect(await messageIdFor("key-a")).toBe(a1);
		expect(await messageIdFor("key-b")).not.toBe(a1);
	});
});

describe("uploadAttachment", () => {
	it("prepares, PUTs the bytes, and completes with the generation", async () => {
		const m = mockFetch(
			ampPath("POST", "/api/attachments/resumable", (_req, body) =>
				body.action === "prepare" ? { uploadURL: "https://storage.test/upload?id=1" } : { url: `${env.AMP_URL}/user-content/attachments/abc-x.png` },
			),
			(req) => (req.url.startsWith("https://storage.test/") ? Response.json({ generation: "1792730223820603" }) : undefined),
		);
		restore = m.restore;
		const bytes = new Uint8Array([137, 80, 78, 71]);
		const url = await uploadAttachment(amp, { bytes, mediaType: "image/png", filename: "x.png", threadId: "T-1" });
		expect(url).toBe(`${env.AMP_URL}/user-content/attachments/abc-x.png`);
		expect(m.calls.map((c) => c.method)).toEqual(["POST", "PUT", "POST"]);
		expect(m.calls[0]!.body).toMatchObject({ action: "prepare", mediaType: "image/png", sizeBytes: 4, filename: "x.png", threadID: "T-1" });
		expect(m.calls[1]!.headers.get("authorization")).toBeNull();
		expect(m.calls[2]!.body).toMatchObject({ action: "complete", generation: "1792730223820603", jobID: m.calls[0]!.body.jobID });
	});
});
