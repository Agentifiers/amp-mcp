import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { ampInternal, ampPath, callTool, mockFetch, ORIGIN, TOKEN, type AmpRoute } from "./helpers";

let restore: (() => void) | undefined;
afterEach(() => restore?.());

/** Route for api.github.com: answers per pathname. */
function github(handlers: Record<string, (url: URL) => unknown>): AmpRoute {
	return (req) => {
		const url = new URL(req.url);
		if (url.origin !== "https://api.github.com") return undefined;
		const h = handlers[url.pathname];
		return h ? Response.json(h(url)) : Response.json({ message: "Not Found" }, { status: 404 });
	};
}

describe("amp_repo", () => {
	it("resolves owner/name from an ssh repositoryURL and decodes base64 contents", async () => {
		const m = mockFetch(
			ampInternal({ getProject: (p) => ({ id: p.projectID, repositoryURL: "git@github.com:agentifiers/amp-mcp.git" }) }),
			github({
				"/repos/agentifiers/amp-mcp/contents/src/index.ts": () => ({ type: "file", path: "src/index.ts", size: 12, encoding: "base64", content: btoa("hello world\n").replace(/(.{4})/g, "$1\n") }),
			}),
		);
		restore = m.restore;
		const r = await callTool("amp_repo", { projectId: "P-1", action: "read", path: "src/index.ts", ref: "main" });
		expect(r.isError).toBe(false);
		expect(r.text).toContain("agentifiers/amp-mcp:src/index.ts@main");
		expect(r.text).toContain("hello world");
		const gh = m.calls.find((c) => c.url.startsWith("https://api.github.com"))!;
		expect(new URL(gh.url).searchParams.get("ref")).toBe("main");
		expect(gh.headers.get("authorization")).toBe("Bearer ghp_test");
		expect(gh.headers.get("user-agent")).toBe("amp-mcp");
		expect(gh.headers.get("x-github-api-version")).toBe("2022-11-28");
		expect(m.calls[0]!.body).toEqual({ method: "getProject", params: { projectID: "P-1" } });
	});

	it("search_code scopes q to the repository", async () => {
		const m = mockFetch(github({ "/search/code": () => ({ total_count: 1, items: [{ path: "src/amp.ts", html_url: "https://github.com/o/r/blob/main/src/amp.ts" }] }) }));
		restore = m.restore;
		const r = await callTool("amp_repo", { repo: "o/r", action: "search_code", q: "uploadAttachment" });
		expect(r.isError).toBe(false);
		expect(r.json.items[0].path).toBe("src/amp.ts");
		expect(new URL(m.calls[0]!.url).searchParams.get("q")).toBe("uploadAttachment repo:o/r");
	});

	it("explains how to set GITHUB_TOKEN when it is missing", async () => {
		const m = mockFetch();
		restore = m.restore;
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			new Request(`${ORIGIN}/mcp`, {
				method: "POST",
				headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "amp_repo", arguments: { repo: "o/r", action: "read", path: "x" } } }),
			}),
			{ ...env, GITHUB_TOKEN: undefined },
			ctx,
		);
		const body = await res.text();
		await waitOnExecutionContext(ctx);
		expect(body).toContain("isError");
		expect(body).toContain("wrangler secret put GITHUB_TOKEN");
		expect(m.calls.filter((c) => c.url.startsWith("https://api.github.com"))).toHaveLength(0);
	});
});

describe("media", () => {
	it("amp_upload uploads base64 bytes and returns the attachment URL", async () => {
		const m = mockFetch(
			ampPath("POST", "/api/attachments/resumable", (_req, body) => (body.action === "prepare" ? { url: `${env.AMP_URL}/user-content/attachments/h-a.txt` } : {})),
		);
		restore = m.restore;
		const r = await callTool("amp_upload", { filename: "a.txt", mediaType: "text/plain", base64: btoa("abc") });
		expect(r.isError).toBe(false);
		expect(r.json.url).toBe(`${env.AMP_URL}/user-content/attachments/h-a.txt`);
		expect(m.calls[0]!.body).toMatchObject({ action: "prepare", sizeBytes: 3, filename: "a.txt", mediaType: "text/plain" });
	});

	it("amp_upload needs exactly one of base64 or url", async () => {
		const r = await callTool("amp_upload", { filename: "a.txt", mediaType: "text/plain" });
		expect(r.isError).toBe(true);
	});

	it("amp_fetch_attachment refuses a non-Amp URL", async () => {
		const m = mockFetch();
		restore = m.restore;
		for (const url of ["https://evil.test/user-content/x.png", `${env.AMP_URL}/api/internal`]) {
			const r = await callTool("amp_fetch_attachment", { url });
			expect(r.isError).toBe(true);
			expect(r.text).toContain("Only Amp attachment URLs");
		}
		expect(m.calls).toHaveLength(0);
	});
});

describe("amp_portal", () => {
	it("login_url resolves the portal URL, then mints a login URL for it", async () => {
		const portal = "https://t-abc-p8765.onamp.dev/";
		const m = mockFetch(
			ampInternal({
				resolveThreadPortalURL: () => ({ url: portal }),
				mintPortalLoginURL: (p) => ({ url: `${p.url}__amp_auth/headless?code=c`, expiresAt: "2026-12-01T00:01:00Z", oneTime: true }),
			}),
		);
		restore = m.restore;
		const r = await callTool("amp_portal", { threadId: "T-1", port: 8765, action: "login_url" });
		expect(r.isError).toBe(false);
		expect(r.json).toMatchObject({ portalURL: portal, url: `${portal}__amp_auth/headless?code=c`, oneTime: true });
		expect(m.calls.map((c) => c.body)).toEqual([
			{ method: "resolveThreadPortalURL", params: { threadID: "T-1", port: 8765 } },
			{ method: "mintPortalLoginURL", params: { url: portal } },
		]);
	});
});

describe("amp_secrets", () => {
	it("list strips values", async () => {
		const m = mockFetch(
			ampInternal({
				listEnvVarSecrets: () => ({ secrets: [{ name: "API_KEY", value: "s3cret", kind: "secret", updatedAt: "2026-11-01", nested: { secretValue: "x", ok: 1 } }] }),
			}),
		);
		restore = m.restore;
		const r = await callTool("amp_secrets", { action: "list", target: "workspace:example" });
		expect(r.isError).toBe(false);
		expect(r.text).not.toContain("s3cret");
		expect(r.json.secrets[0]).toEqual({ name: "API_KEY", kind: "secret", updatedAt: "2026-11-01", nested: { ok: 1 } });
		expect(m.calls[0]!.body.params).toEqual({ target: { kind: "workspace", workspaceName: "example" } });
	});
});
