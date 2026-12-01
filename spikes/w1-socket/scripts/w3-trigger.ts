// W3 live half: make Amp send one real Web Push to the deployed spike Worker.
//
// 1. Ask the Worker for a fresh subscription (endpoint + p256dh + auth; the private key stays in its DO).
// 2. Create a throwaway thread labelled amp-mcp-spike.
// 3. Upsert the subscription on the thread socket, then close the socket. Amp sends no push while
//    any client is connected (amp-android S23), so the turn runs with no observer.
// 4. Start one low-mode turn through the stateless /request/rpc ("Reply with exactly the word: done").
// 5. Poll the Worker for what it received and decrypted, then archive the thread.
//
// Spends one short turn of credits. Needs AMP_PAT, RIVET_PK, W1_URL, SPIKE_TOKEN in the environment,
// plus RUNNER_ID and RUNNER_DIR of a running `amp --no-tui --runner-id <id>` that serves RUNNER_DIR.

const AMP = "https://ampcode.com";
const { AMP_PAT, RIVET_PK, W1_URL, SPIKE_TOKEN } = process.env as Record<string, string>;
for (const [k, v] of Object.entries({ AMP_PAT, RIVET_PK, W1_URL, SPIKE_TOKEN })) if (!v) throw new Error(`set ${k}`);

const log = (step: string, data: unknown = "") => console.log(`[${new Date().toISOString().slice(11, 19)}] ${step}`, typeof data === "string" ? data : JSON.stringify(data));

async function amp(path: string, body: unknown) {
	const r = await fetch(`${AMP}${path}`, { method: "POST", headers: { authorization: `Bearer ${AMP_PAT}`, "content-type": "application/json" }, body: JSON.stringify(body) });
	return { status: r.status, body: (await r.json().catch(() => null)) as Record<string, any> };
}
const internal = (method: string, params: unknown) => amp(`/api/internal?${method}`, { method, params });
function gateway(path: string, key: string) {
	const q = new URLSearchParams({ "rvt-namespace": "default", "rvt-method": "get", "rvt-key": key, "rvt-token": RIVET_PK, "rvt-skip-ready-wait": "true" });
	return `${AMP}/actors/gateway/threadActor${path}?${q}`;
}
const worker = (path: string) => fetch(`${W1_URL}${path}`, { headers: { authorization: `Bearer ${SPIKE_TOKEN}` } }).then((r) => r.json() as Promise<any>);
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const messageId = () => "M-" + Array.from(crypto.getRandomValues(new Uint8Array(22)), (b) => B62[b % 62]).join("");

const sub = await worker("/w3/subscription");
log("subscription", { endpointHost: new URL(sub.endpoint).host, p256dhBytes: Buffer.from(sub.keys.p256dh, "base64url").length, authBytes: Buffer.from(sub.keys.auth, "base64url").length });

const created = await amp("/api/thread-actors", { usesThreadActors: true, agentMode: "low" });
if (created.status >= 300) throw new Error(`create thread ${created.status} ${JSON.stringify(created.body)}`);
const threadId: string = created.body.threadId;
log("thread", { threadId, capability: created.body.capability });
log("label", (await internal("addThreadLabels", { thread: threadId, labels: ["amp-mcp-spike"] })).body?.ok);

// Upsert over the socket; /request/rpc rejects this method (amp-android S18).
const ws = new WebSocket(gateway("/websocket/", threadId), ["rivet", "rivet_encoding.bare", "rivet_skip_ready_wait", `rivet_conn_params.${encodeURIComponent(JSON.stringify({ wsToken: created.body.wsToken, transport: "json-rpc" }))}`]);
const pending = new Map<string, (v: unknown) => void>();
let executorConnected = false;
ws.onmessage = (e) => {
	if (typeof e.data !== "string" || e.data === "pong") return;
	for (const m of [JSON.parse(e.data)].flat()) {
		if (m.id && pending.has(m.id)) { pending.get(m.id)!(m.result ?? m.error); pending.delete(m.id); }
		if (m.method === "executor_connected" || (m.method === "observers" && m.params?.hasExecutor)) executorConnected = true;
	}
};
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let n = 0;
const request = (method: string, params: unknown) => new Promise((resolve) => { const id = `thread-client-${Date.now()}-${n++}`; pending.set(id, resolve); ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); });
log("resume", await request("client_resume", { version: 0 }));
// A thread with no executor never runs its turn (first W3 attempt), so attach the runner first (amp-android S4).
const { RUNNER_ID, RUNNER_DIR } = process.env;
if (!RUNNER_ID || !RUNNER_DIR) throw new Error("set RUNNER_ID and RUNNER_DIR to a running amp --no-tui runner");
log("spawn", await request("client_spawn_executor", { requestId: crypto.randomUUID(), executor: { type: "runner", runnerId: RUNNER_ID, workingDirectory: RUNNER_DIR } }));
for (let i = 0; i < 120 && !executorConnected; i++) await Bun.sleep(500);
log("executor connected", executorConnected);
log("upsert", await request("client_upsert_notification_subscription", { subscription: { endpoint: sub.endpoint, keys: sub.keys }, threadURL: `${AMP}/threads/${threadId}` }));

// Control: an ntfy endpoint, which Amp delivered to in amp-android S11. ntfy accepts encrypted posts only
// on a topic named "up" plus 12 characters with an active subscriber. The keys are throwaway; only arrival counts.
const ntfyTopic = `up${Buffer.from(crypto.getRandomValues(new Uint8Array(6))).toString("hex")}`;
const ntfyMessages: unknown[] = [];
const ntfyStream = await fetch(`https://ntfy.sh/${ntfyTopic}/json`);
(async () => {
	const reader = ntfyStream.body!.getReader();
	let buf = "";
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		buf += new TextDecoder().decode(value);
		for (let nl; (nl = buf.indexOf("\n")) >= 0; buf = buf.slice(nl + 1)) {
			const m = JSON.parse(buf.slice(0, nl));
			if (m.event === "message") ntfyMessages.push({ time: m.time, encoding: m.encoding, chars: String(m.message ?? "").length });
		}
	}
})();
const ctrlKeys = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
const ctrlP256dh = Buffer.from(await crypto.subtle.exportKey("raw", ctrlKeys.publicKey)).toString("base64url");
const ctrlAuth = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
log("upsert ntfy control", await request("client_upsert_notification_subscription", { subscription: { endpoint: `https://ntfy.sh/${ntfyTopic}`, keys: { p256dh: ctrlP256dh, auth: ctrlAuth } }, threadURL: `${AMP}/threads/${threadId}` }));
ws.close(1000, "w3 upsert done");
// amp-android S23b waited 40 s with no observer before sending, and got a push. A 3 s gap got none (W3 run 2).
const gapSeconds = Number(process.env.GAP_SECONDS ?? "45");
log("no observer; waiting before send", `${gapSeconds}s`);
await Bun.sleep(gapSeconds * 1000);

const msgId = messageId();
const wsToken = (await amp("/api/thread-actors", { usesThreadActors: true, threadId })).body.wsToken;
const rpc = await fetch(gateway("/request/rpc", threadId), {
	method: "POST",
	headers: { "x-rivet-conn-params": JSON.stringify({ wsToken, transport: "json-rpc" }), "content-type": "application/json" },
	body: JSON.stringify({ jsonrpc: "2.0", id: `thread-one-shot-client-${Date.now()}-0`, method: "client_append_user_msg", params: { content: [{ type: "text", text: "Reply with exactly the word: done" }], messageId: msgId, agentMode: "low", userState: { currentlyVisibleFiles: [], timeZone: "America/Phoenix" } } }),
});
log("send via /request/rpc", { status: rpc.status, body: await rpc.json() });
const sentAt = Date.now();

let turnEnded: string | undefined;
for (let i = 0; i < 30 && !turnEnded; i++) {
	await Bun.sleep(4000);
	const tail = await internal("getThreadTail", { thread: threadId, limit: 4 });
	const last = (tail.body?.result?.messages ?? []).at(-1);
	if (last?.role === "assistant" && last?.state?.type === "complete") turnEnded = `complete:${last.state.stopReason}`;
	else if (last?.state?.type === "error") turnEnded = `error:${JSON.stringify(last.state.error).slice(0, 200)}`;
	const reply = last?.role === "assistant" ? (last.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("") : undefined;
	if (turnEnded) log("turn ended", { after: `${((Date.now() - sentAt) / 1000).toFixed(1)}s`, turnEnded, reply });
}
if (!turnEnded) log("turn did not end within 120 s");

let pushes: any[] = [];
for (let i = 0; i < 30 && pushes.length === 0; i++) {
	await Bun.sleep(3000);
	pushes = await worker("/w3/results");
}
log("pushes received", pushes.length);
for (const p of pushes) console.log(JSON.stringify(p, null, 2));
const hits = await worker("/w3/hits");
log("requests that reached /push/*", hits);
log("ntfy control messages", ntfyMessages);
await Bun.write(`${import.meta.dir}/../captures/w3-push.json`, JSON.stringify({ threadId, turnEnded, pushes, hits, ntfyControl: ntfyMessages }, null, 2));

log("cost", (await internal("threadDisplayCostInfo", { threadID: threadId })).body?.result);
log("archive", (await internal("archiveThread", { thread: threadId, archived: true })).body?.ok);
