// A small GitHub REST client for amp_repo. Read-only; authenticates with env.GITHUB_TOKEN.

export class GitHubError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** `owner/name` from `https://github.com/o/r(.git)`, `git@github.com:o/r(.git)`, `ssh://git@github.com/o/r`, or `o/r`. */
export function parseGitHubRepo(input: string): { owner: string; repo: string } | undefined {
	const s = input.trim();
	const m =
		/^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(s) ??
		/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(s);
	return m ? { owner: m[1]!, repo: m[2]! } : undefined;
}

export class GitHub {
	constructor(
		private readonly token: string,
		private readonly origin = "https://api.github.com",
	) {}

	async get<T = unknown>(path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
		const q = new URLSearchParams();
		for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") q.set(k, String(v));
		const qs = q.toString();
		const res = await fetch(`${this.origin}${path}${qs ? `?${qs}` : ""}`, {
			headers: {
				authorization: `Bearer ${this.token}`,
				accept: "application/vnd.github+json",
				"user-agent": "amp-mcp",
				"x-github-api-version": "2022-11-28",
			},
		});
		const body = await res.text();
		if (!res.ok) {
			let message = body.slice(0, 300);
			try {
				message = (JSON.parse(body) as { message?: string }).message ?? message;
			} catch {}
			throw new GitHubError(res.status, `GitHub ${res.status} on ${path}: ${message}`);
		}
		return JSON.parse(body) as T;
	}
}

/** Path segments are encoded one by one so `/` stays a separator. */
export function encodePath(path: string): string {
	return path
		.replace(/^\/+|\/+$/g, "")
		.split("/")
		.map(encodeURIComponent)
		.join("/");
}
