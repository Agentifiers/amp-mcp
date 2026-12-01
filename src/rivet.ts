// Rivet gateway plumbing for Amp's actors: URLs, subprotocols, JSON encoding, frame shapes, relay frames.
// Every rule here was measured in amp-android spikes/protocol and in spikes/RESULTS.md (W1, W2).

export type ActorName = "threadActor" | "userActor";

/** `<origin>/actors/gateway/<actor><path>?rvt-…`. `path` is `/websocket/`, `/connect`, `/request/rpc`, or `/action/<name>`. */
export function gatewayURL(origin: string, rivetPk: string, actor: ActorName, path: string, key: string): string {
	const q = new URLSearchParams({ "rvt-namespace": "default", "rvt-method": "get", "rvt-key": key, "rvt-token": rivetPk, "rvt-skip-ready-wait": "true" });
	return `${origin}/actors/gateway/${actor}${path}?${q}`;
}

/** Thread sockets use `bare`, the user actor socket uses `json`. */
export function rivetProtocols(encoding: "bare" | "json", params: unknown): string[] {
	return ["rivet", `rivet_encoding.${encoding}`, "rivet_skip_ready_wait", `rivet_conn_params.${encodeURIComponent(JSON.stringify(params))}`];
}

/**
 * JSON.stringify, except integers at or above 2^31 go out as `N.0` literals.
 * Rivet JSON answers 500 for an integer argument of 2^32 (amp-android probe-json-int).
 */
export function rivetJson(value: unknown): string {
	// Plain ASCII: JSON.stringify would escape a control character, and the regex would then miss it.
	const marker = "~rivet-num~:";
	const text = JSON.stringify(value, (_k, v) => (typeof v === "number" && Number.isInteger(v) && Math.abs(v) >= 2 ** 31 ? `${marker}${v}` : v));
	return text.replace(new RegExp(`"${marker}(-?\\d+)"`, "g"), "$1.0");
}

/** Reads an integer the actors send as a number, a fractional number, or `["$BigInt","<n>"]`. */
export function rivetInt(v: unknown): number | undefined {
	if (typeof v === "number") return Math.trunc(v);
	if (Array.isArray(v) && v[0] === "$BigInt" && typeof v[1] === "string") return Number(v[1]);
	return undefined;
}

export type InboundFrame =
	| { kind: "response"; id: string | number; result?: unknown; error?: { code?: number; message?: string; data?: unknown } }
	| { kind: "event"; type: string; seq?: number; body: Record<string, unknown> }
	| { kind: "pong" }
	| { kind: "unparseable"; preview: string };

/**
 * Thread actor text frames come as JSON-RPC, bare `{type,…}`, the literal `pong`, or arrays of those
 * (amp-android transport.md, Three inbound text frame shapes). Bare frames have their body at the top level.
 */
export function parseTextFrame(data: string): InboundFrame[] {
	if (data === "pong") return [{ kind: "pong" }];
	let parsed: unknown;
	try {
		parsed = JSON.parse(data);
	} catch {
		return [{ kind: "unparseable", preview: data.slice(0, 120) }];
	}
	return (Array.isArray(parsed) ? parsed : [parsed]).map((m): InboundFrame => {
		if (!isRecord(m)) return { kind: "unparseable", preview: JSON.stringify(m).slice(0, 120) };
		if (m.jsonrpc !== undefined && m.id !== undefined && ("result" in m || "error" in m)) {
			return { kind: "response", id: m.id as string | number, result: m.result, error: m.error as never };
		}
		if (typeof m.method === "string") {
			const body = isRecord(m.params) ? m.params : {};
			return { kind: "event", type: m.method, seq: typeof body.seq === "number" ? body.seq : undefined, body };
		}
		if (typeof m.type === "string") {
			const { type, ...body } = m;
			return { kind: "event", type, seq: typeof body.seq === "number" ? body.seq : undefined, body };
		}
		return { kind: "unparseable", preview: JSON.stringify(m).slice(0, 120) };
	});
}

// Relay frames: [0xAE, 0x01, kind (1 to executor, 2 from executor), flags (bit0 binary, bit1 fin), idLen, id…, payload…].
// From amp-android spikes/protocol/lib.ts; carried a byte-exact terminal stream through workerd in W2.
export type RelayFrame = { kind: number; binary: boolean; fin: boolean; channelId: string; payload: Uint8Array };

export function encodeRelayFrame(channelId: string, payload: Uint8Array, binary: boolean, fin = true): Uint8Array {
	const id = new TextEncoder().encode(channelId);
	const out = new Uint8Array(5 + id.length + payload.length);
	out.set([0xae, 0x01, 1, (binary ? 1 : 0) | (fin ? 2 : 0), id.length]);
	out.set(id, 5);
	out.set(payload, 5 + id.length);
	return out;
}

export function decodeRelayFrame(buf: Uint8Array): RelayFrame | null {
	if (buf.length < 5 || buf[0] !== 0xae || buf[1] !== 0x01) return null;
	const idLen = buf[4]!;
	return {
		kind: buf[2]!,
		binary: (buf[3]! & 1) === 1,
		fin: (buf[3]! & 2) === 2,
		channelId: new TextDecoder().decode(buf.subarray(5, 5 + idLen)),
		payload: buf.subarray(5 + idLen),
	};
}

/**
 * Opens an outbound actor socket with `fetch` and `Upgrade: websocket` (verified on the edge in W1).
 * Using fetch rather than `new WebSocket` lets tests serve a fake gateway from a mocked fetch.
 */
export async function openActorSocket(httpsUrl: string, protocols: string[]): Promise<WebSocket> {
	const res = await fetch(httpsUrl, { headers: { upgrade: "websocket", "sec-websocket-protocol": protocols.join(", ") } });
	const ws = res.webSocket;
	if (!ws) {
		const body = (await res.text().catch(() => "")).slice(0, 300);
		throw new Error(`actor socket refused: HTTP ${res.status} ${body}`);
	}
	ws.accept();
	ws.binaryType = "arraybuffer";
	return ws;
}

export function stripAnsi(s: string): string {
	return s
		.replace(/\x1b\[[0-9;?<>=]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>78DEHM]/g, "")
		.replace(/\r(?!\n)/g, "");
}

export function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}
