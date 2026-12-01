// amp_repo: read a project's GitHub repository directly, because Amp's repository API cannot (W8b).
import { z } from "zod";
import { internal } from "../amp";
import { encodePath, GitHub, GitHubError, parseGitHubRepo } from "../github";
import { isRecord } from "../rivet";
import { READ, json, run, text, toolError, type ToolGroup } from "./context";
import { base64ToBytes } from "./media";

const TEXT_CAP = 200_000;
const TREE_CAP = 2000;
const PATCH_CAP = 4000;

function cut(s: string, max: number): string {
	return s.length > max ? `${s.slice(0, max)}\n… [truncated: ${s.length} chars, showing ${max}]` : s;
}

export const repoTools: ToolGroup = (server, ctx) => {
	server.registerTool(
		"amp_repo",
		{
			title: "Read a project's GitHub repository",
			description:
				"Reads a GitHub repository without an executor: read a file, list a directory, tree (all paths), search_code, commits, or compare base...head. " +
				"Give projectId (the repository comes from the Amp project's repositoryURL) or repo as owner/name. " +
				"Amp's own repository API cannot read GitHub-mode projects (W8b), so this calls GitHub directly with the server's read-only GITHUB_TOKEN. " +
				"For uncommitted work in a thread, use amp_fs_read or amp_diff instead.",
			inputSchema: z.object({
				projectId: z.string().optional(),
				repo: z.string().optional().describe("owner/name, or a GitHub URL"),
				action: z.enum(["read", "list", "tree", "search_code", "commits", "compare"]),
				path: z.string().optional(),
				ref: z.string().optional().describe("Branch, tag, or SHA. Default: the default branch"),
				q: z.string().optional().describe("Query for search_code"),
				base: z.string().optional(),
				head: z.string().optional(),
				limit: z.number().int().min(1).max(100).optional(),
			}),
			annotations: READ,
		},
		async (a) =>
			run(ctx, "amp_repo", undefined, async () => {
				const token = ctx.env.GITHUB_TOKEN;
				if (!token) {
					return toolError(
						"GITHUB_TOKEN is not set, so amp_repo cannot read GitHub. Create a fine-grained read-only token (Contents and Metadata: read) for the repositories, " +
							"then run `wrangler secret put GITHUB_TOKEN`.",
					);
				}
				let slug = a.repo;
				if (!slug && a.projectId) {
					const r = await internal<unknown>(ctx.amp, "getProject", { projectID: a.projectId });
					const project = isRecord(r) && isRecord(r.project) ? r.project : r;
					const url = isRecord(project) ? project.repositoryURL : undefined;
					if (typeof url !== "string" || !url) return toolError(`Project ${a.projectId} has no repositoryURL.`);
					slug = url;
				}
				if (!slug) return toolError("Give projectId or repo.");
				const parsed = parseGitHubRepo(slug);
				if (!parsed) return toolError(`Not a GitHub repository: ${slug}`);
				const { owner, repo } = parsed;
				const gh = new GitHub(token);
				const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
				const limit = a.limit ?? 30;
				try {
					switch (a.action) {
						case "read": {
							if (!a.path) return toolError("read needs path");
							const f = await gh.get<unknown>(`${base}/contents/${encodePath(a.path)}`, { ref: a.ref });
							if (Array.isArray(f)) return toolError(`${a.path} is a directory; use action list.`);
							if (!isRecord(f) || f.type !== "file") return toolError(`${a.path} is not a file`, isRecord(f) ? { type: f.type } : undefined);
							if (typeof f.content !== "string" || (f.encoding !== "base64" && f.encoding !== undefined)) {
								return json({ path: f.path, size: f.size, sha: f.sha, note: "GitHub returned no inline content (file over 1 MB?)", download_url: f.download_url });
							}
							const bytes = base64ToBytes(f.content);
							let body: string;
							try {
								body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
							} catch {
								return json({ path: f.path, size: f.size, sha: f.sha, note: "binary file" });
							}
							return text(`${owner}/${repo}:${f.path}${a.ref ? `@${a.ref}` : ""}\n${cut(body, TEXT_CAP)}`);
						}
						case "list": {
							const d = await gh.get<unknown>(`${base}/contents/${a.path ? encodePath(a.path) : ""}`, { ref: a.ref });
							if (!Array.isArray(d)) return toolError(`${a.path ?? "/"} is not a directory; use action read.`);
							return text(d.map((e) => (isRecord(e) ? `${e.type === "dir" ? `${e.name}/` : e.name}${e.type === "file" ? `  ${e.size} B` : ""}` : "")).join("\n"));
						}
						case "tree": {
							let ref = a.ref;
							if (!ref) ref = (await gh.get<{ default_branch: string }>(base)).default_branch;
							const t = await gh.get<{ tree: { path: string; type: string }[]; truncated?: boolean }>(`${base}/git/trees/${encodeURIComponent(ref)}`, { recursive: 1 });
							const prefix = a.path ? `${a.path.replace(/\/+$/, "")}/` : "";
							const paths = t.tree.filter((e) => !prefix || e.path.startsWith(prefix)).map((e) => (e.type === "tree" ? `${e.path}/` : e.path));
							const more = paths.length > TREE_CAP ? `\n… ${paths.length - TREE_CAP} more paths not shown` : "";
							return text(`${owner}/${repo}@${ref} (${paths.length} paths${t.truncated ? ", GitHub truncated the tree" : ""})\n${paths.slice(0, TREE_CAP).join("\n")}${more}`);
						}
						case "search_code": {
							if (!a.q) return toolError("search_code needs q");
							const s = await gh.get<{ total_count: number; items: { path: string; html_url: string }[] }>("/search/code", { q: `${a.q} repo:${owner}/${repo}`, per_page: limit });
							return json({ total: s.total_count, items: s.items.map((i) => ({ path: i.path, url: i.html_url })) });
						}
						case "commits": {
							const c = await gh.get<{ sha: string; commit: { message: string; author?: { name?: string; date?: string } }; html_url: string }[]>(`${base}/commits`, {
								sha: a.ref,
								path: a.path,
								per_page: limit,
							});
							return json(c.map((x) => ({ sha: x.sha, author: x.commit.author?.name, date: x.commit.author?.date, message: x.commit.message.split("\n")[0], url: x.html_url })));
						}
						case "compare": {
							if (!a.base || !a.head) return toolError("compare needs base and head");
							const c = await gh.get<{
								status: string;
								ahead_by: number;
								behind_by: number;
								total_commits: number;
								commits: { sha: string; commit: { message: string } }[];
								files?: { filename: string; status: string; additions: number; deletions: number; patch?: string; previous_filename?: string }[];
							}>(`${base}/compare/${encodeURIComponent(a.base)}...${encodeURIComponent(a.head)}`);
							return json({
								status: c.status,
								ahead_by: c.ahead_by,
								behind_by: c.behind_by,
								total_commits: c.total_commits,
								commits: c.commits.slice(-limit).map((x) => ({ sha: x.sha, message: x.commit.message.split("\n")[0] })),
								files: (c.files ?? []).map((f) => ({ path: f.filename, previousPath: f.previous_filename, status: f.status, additions: f.additions, deletions: f.deletions, patch: f.patch === undefined ? undefined : cut(f.patch, PATCH_CAP) })),
							});
						}
					}
				} catch (e) {
					if (e instanceof GitHubError) return toolError(e.message);
					throw e;
				}
			}),
	);
};
