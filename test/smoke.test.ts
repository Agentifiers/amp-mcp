import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("challenges a request with no token", async () => {
	const res = await exports.default.fetch(new Request("https://mcp.test/mcp", { method: "POST" }));
	expect(res.status).toBe(401);
	expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
	expect(env.PUBLIC_URL).toBe("https://mcp.test");
});
