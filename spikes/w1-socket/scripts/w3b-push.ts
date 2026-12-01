// W3b: does Amp send Web Push at turn end, and what suppresses it?
//
// Subscribes two endpoints on a fresh thread: a real Firefox autopush channel registered with Amp's
// VAPID key (exactly what a browser would hand Amp) and an ntfy `up…` topic (amp-android S11 control).
// Then closes every socket, waits GAP_SECONDS with no observer (amp-android S23: any connected client
// silences the push), sends one low-mode turn through /request/rpc, and records what arrives.
//
// env: AMP_PAT, RIVET_PK, RUNNER_ID, RUNNER_DIR, LABEL (run label for the capture), GAP_SECONDS
// Spends one short turn. Writes captures/w3b-<LABEL>.json.

const AMP = "https://ampcode.com";
const AMP_VAPID = "BA0BielWB9tDSsedAEuBPujSJr580MjArIQjpyjy_AsPcWQDMBhUCbZMvEjVTs9xoUul8FnE4HFQl3hIW_z9tBM";
const { AMP_PAT, RIVET_PK, RUNNER_ID, RUNNER_DIR } = process.env as Record<string, string>;
for (const [k, v] of Object.entries({ AMP_PAT, RIVET_PK, RUNNER_ID, RUNNER_DIR })) if (!v) throw new Error(`set ${k}`);
const LABEL = process.env.LABEL ?? "run";
const GAP = Number(process.env.GAP_SECONDS ?? "45");
const t0 = Date.now();
const at = () => +((Date.now() - t0) / 1000).toFixed(1);
const log = (step: string, data: unknown = "") => console.log(`[${at()}s] ${step}`, typeof data === "string" ? data : JSON.stringify(data));

async function amp(path: string, body: unknown) {
	const r = await fetch(`${AMP}${path}`, { method: "POST", headers: { authorization: `Bearer ${AMP_PAT}`, "content-type": "application/json" }, body: JSON.stringify(body) });
	return { status: r.status, body: (await r.json().catch(() => null)) as Record<string, any> };
}
const internal = (method: string, params: unknown) => amp(`/api/internal?${method}`, { method, params });
const gateway = (path: string, key: string) => `${AMP}/actors/gateway/threadActor${path}?${new URLSearchParams({ "rvt-namespace": "default", "rvt-method": "get", "rvt-key": key, "rvt-token": RIVET_PK, "rvt-skip-ready-wait": "true" })}`;
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const messageId = () => "M-" + Array.from(crypto.getRandomValues(new Uint8Array(22)), (b) => B62[b % 62]).join("");
const b64u = (b: ArrayBuffer | Uint8Array) => Buffer.from(b as Uint8Array).toString("base64url");
async function keys() {
	const kp = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
	return { p256dh: b64u(await crypto.subtle.exportKey("raw", kp.publicKey)), auth: b64u(crypto.getRandomValues(new Uint8Array(16))) };
}

const arrivals: { endpoint: string; at: number; bytes: number; headers?: unknown }[] = [];

// 1. Firefox autopush channel, VAPID-restricted to Amp's key.
const moz = new WebSocket("wss://push.services.mozilla.com/");
const mozNext = () => new Promise<any>((res) => moz.addEventListener("message", (e) => res(JSON.parse(String(e.data))), { once: true }));
await new Promise((r, j) => { moz.onopen = r; moz.onerror = j; });
moz.send(JSON.stringify({ messageType: "hello", use_webpush: true, uaid: "", channelIDs: [] }));
await mozNext();
moz.send(JSON.stringify({ messageType: "register", channelID: crypto.randomUUID(), key: AMP_VAPID }));
const reg = await mozNext();
if (reg.status !== 200) throw new Error(`autopush register ${reg.status}`);
moz.onmessage = (e) => {
	const m = JSON.parse(String(e.data));
	if (m.messageType !== "notification") return;
	arrivals.push({ endpoint: "mozilla", at: at(), bytes: m.data ? Buffer.from(m.data, "base64url").length : 0, headers: m.headers });
	moz.send(JSON.stringify({ messageType: "ack", updates: [{ channelID: m.channelID, version: m.version }] }));
};
const mozPing = setInterval(() => moz.send("{}"), 30_000);

// 2. ntfy control.
const topic = `up${Buffer.from(crypto.getRandomValues(new Uint8Array(6))).toString("hex")}`;
const ntfy = await fetch(`https://ntfy.sh/${topic}/json`);
(async () => {
	const reader = ntfy.body!.getReader();
	let buf = "";
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		buf += new TextDecoder().decode(value);
		for (let nl; (nl = buf.indexOf("\n")) >= 0; buf = buf.slice(nl + 1)) {
			const m = JSON.parse(buf.slice(0, nl));
			if (m.event === "message") arrivals.push({ endpoint: "ntfy", at: at(), bytes: String(m.message ?? "").length });
		}
	}
})().catch(() => {});

// 3. Fresh labelled thread, runner attached, both subscriptions upserted, socket closed.
const created = await amp("/api/thread-actors", { usesThreadActors: true, agentMode: "low" });
if (created.status >= 300) throw new Error(`create thread ${created.status}`);
const threadId: string = created.body.threadId;
log("thread", threadId);
await internal("addThreadLabels", { thread: threadId, labels: ["amp-mcp-spike"] });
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
const request = (method: string, params: unknown) => new Promise((resolve) => { const id = `c-${Date.now()}-${n++}`; pending.set(id, resolve); ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); });
await request("client_resume", { version: 0 });
await request("client_spawn_executor", { requestId: crypto.randomUUID(), executor: { type: "runner", runnerId: RUNNER_ID, workingDirectory: RUNNER_DIR } });
for (let i = 0; i < 120 && !executorConnected; i++) await Bun.sleep(500);
log("executor connected", executorConnected);
const threadURL = `${AMP}/threads/${threadId}`;
log("upsert mozilla", await request("client_upsert_notification_subscription", { subscription: { endpoint: reg.pushEndpoint, keys: await keys() }, threadURL }));
log("upsert ntfy", await request("client_upsert_notification_subscription", { subscription: { endpoint: `https://ntfy.sh/${topic}`, keys: await keys() }, threadURL }));
ws.close(1000, "w3b upsert done");
log("no observer; waiting", `${GAP}s`);
await Bun.sleep(GAP * 1000);

// 4. One stateless send.
const wsToken = (await amp("/api/thread-actors", { usesThreadActors: true, threadId })).body.wsToken;
const rpc = await fetch(gateway("/request/rpc", threadId), {
	method: "POST",
	headers: { "x-rivet-conn-params": JSON.stringify({ wsToken, transport: "json-rpc" }), "content-type": "application/json" },
	body: JSON.stringify({ jsonrpc: "2.0", id: `one-shot-${Date.now()}`, method: "client_append_user_msg", params: { content: [{ type: "text", text: "Reply with exactly the word: done" }], messageId: messageId(), agentMode: "low", userState: { currentlyVisibleFiles: [], timeZone: "America/Phoenix" } } }),
});
log("send", rpc.status);
const sentAt = at();

let turnEnded: string | undefined;
let endedAt: number | undefined;
for (let i = 0; i < 30 && !turnEnded; i++) {
	await Bun.sleep(3000);
	const last = ((await internal("getThreadTail", { thread: threadId, limit: 4 })).body?.result?.messages ?? []).at(-1);
	if (last?.role === "assistant" && last?.state?.type === "complete") turnEnded = `complete:${last.state.stopReason}`;
	else if (last?.state?.type === "error") turnEnded = "error";
	if (turnEnded) endedAt = at();
}
log("turn", { turnEnded, after: endedAt && +(endedAt - sentAt).toFixed(1) });
for (let i = 0; i < 20 && arrivals.length < 2; i++) await Bun.sleep(3000);
log("arrivals", arrivals);

clearInterval(mozPing);
moz.close();
const cost = (await internal("threadDisplayCostInfo", { threadID: threadId })).body?.result;
await internal("archiveThread", { thread: threadId, archived: true });
const capture = { label: LABEL, threadId: `${threadId.slice(0, 12)}…`, gapSeconds: GAP, turnEnded, turnEndedAt: endedAt, arrivals, cost };
await Bun.write(`${import.meta.dir}/../captures/w3b-${LABEL}.json`, JSON.stringify(capture, null, 2));
log("cost", cost);
process.exit(0);
