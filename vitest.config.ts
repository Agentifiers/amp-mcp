import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				bindings: {
					AMP_URL: "https://amp.test",
					PUBLIC_URL: "https://mcp.test",
					AMP_PAT: "sgamp_user_test",
					RIVET_PK: "pk_test",
					MCP_TOKEN: "test-static-token-0123456789abcdef",
					OWNER_PASSPHRASE: "correct horse battery staple",
					GITHUB_TOKEN: "ghp_test",
				},
			},
		}),
	],
});
