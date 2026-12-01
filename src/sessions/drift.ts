// Daily protocol drift check (cron): resume the newest thread at its current version through ThreadSession and
// check the connect burst still has the shape the server relies on. Read-only; no turn is started.
import { internal } from "../amp";
import { isRecord } from "../rivet";
import type { ThreadSessionApi } from "./types";

export async function driftCheck(env: Env): Promise<void> {
	let threadId: string | undefined;
	try {
		const listed = await internal<unknown>(env, "listThreads", { limit: 1 });
		const list = Array.isArray(listed) ? listed : isRecord(listed) && Array.isArray(listed.threads) ? listed.threads : undefined;
		if (!list) throw new Error(`listThreads returned an unexpected shape: ${JSON.stringify(listed).slice(0, 200)}`);
		const first = list[0];
		if (first === undefined) {
			console.log("drift check: skipped, the account has no threads");
			return;
		}
		threadId = isRecord(first) && typeof first.id === "string" ? first.id : undefined;
		if (!threadId) throw new Error(`listThreads entry has no id: ${JSON.stringify(first).slice(0, 200)}`);
		const stub = env.THREAD_SESSION.get(env.THREAD_SESSION.idFromName(threadId)) as unknown as ThreadSessionApi;
		const state = await stub.state(threadId);
		if (typeof state.version !== "number" || !Number.isFinite(state.version)) throw new Error(`state.version is not a number: ${JSON.stringify(state.version)}`);
		if (!isRecord(state.observers)) throw new Error("the connect burst had no observers object");
		console.log(`drift check: ok, ${threadId} version ${state.version}, ${state.gates.length} gate(s), agent ${state.agentState ?? "?"}`);
	} catch (e) {
		const error = e instanceof Error ? e.message : String(e);
		console.log(`drift check: FAILED${threadId ? ` on ${threadId}` : ""}: ${error}`);
		if (env.ALERT_WEBHOOK_URL) {
			await fetch(env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "drift", threadId, error }) })
				.then((r) => r.body?.cancel())
				.catch(() => {});
		}
	}
}
