import { describe, expect, it } from "vitest";
import { decodeRelayFrame, encodeRelayFrame, gatewayURL, parseTextFrame, rivetInt, rivetJson } from "../src/rivet";

describe("rivetJson", () => {
	it("writes integers at or above 2^31 as N.0 literals", () => {
		expect(rivetJson({ v: 2 ** 31 })).toBe('{"v":2147483648.0}');
		expect(rivetJson({ v: 2 ** 31 - 1 })).toBe('{"v":2147483647}');
	});

	it("handles nested and negative values", () => {
		expect(rivetJson({ a: [{ b: -(2 ** 32) }, 5], c: { d: 2 ** 40 } })).toBe('{"a":[{"b":-4294967296.0},5],"c":{"d":1099511627776.0}}');
		expect(rivetJson({ f: 1.5, n: -7 })).toBe('{"f":1.5,"n":-7}');
	});

	it("leaves strings with digits untouched", () => {
		expect(rivetJson({ s: "2147483648", t: "id 4294967296" })).toBe('{"s":"2147483648","t":"id 4294967296"}');
		expect(JSON.parse(rivetJson({ s: "2147483648", v: 2 ** 33 }))).toEqual({ s: "2147483648", v: 2 ** 33 });
	});
});

describe("rivetInt", () => {
	it("reads numbers, fractions, and $BigInt pairs", () => {
		expect(rivetInt(42)).toBe(42);
		expect(rivetInt(1792729569472.0803)).toBe(1792729569472);
		expect(rivetInt(["$BigInt", "1793034590064"])).toBe(1793034590064);
		expect(rivetInt("12")).toBeUndefined();
		expect(rivetInt(["$Other", "1"])).toBeUndefined();
	});
});

describe("parseTextFrame", () => {
	it("tells a JSON-RPC response from a notification", () => {
		expect(parseTextFrame('{"jsonrpc":"2.0","id":"c-1","result":{"ok":true}}')).toEqual([{ kind: "response", id: "c-1", result: { ok: true }, error: undefined }]);
		expect(parseTextFrame('{"jsonrpc":"2.0","id":3,"error":{"code":-32602,"message":"Invalid method params"}}')[0]).toMatchObject({
			kind: "response",
			id: 3,
			error: { code: -32602 },
		});
		expect(parseTextFrame('{"jsonrpc":"2.0","method":"observers","params":{"count":1,"seq":4}}')).toEqual([
			{ kind: "event", type: "observers", seq: 4, body: { count: 1, seq: 4 } },
		]);
	});

	it("reads a bare frame with its body at the top level", () => {
		expect(parseTextFrame('{"type":"agent_state","state":"idle","seq":9}')).toEqual([{ kind: "event", type: "agent_state", seq: 9, body: { state: "idle", seq: 9 } }]);
	});

	it("reads pong, batches, and garbage", () => {
		expect(parseTextFrame("pong")).toEqual([{ kind: "pong" }]);
		const batch = parseTextFrame('[{"type":"a"},{"jsonrpc":"2.0","method":"b","params":{}},42]');
		expect(batch.map((f) => f.kind)).toEqual(["event", "event", "unparseable"]);
		expect(parseTextFrame("not json{")).toEqual([{ kind: "unparseable", preview: "not json{" }]);
		expect(parseTextFrame('{"x":1}')[0]!.kind).toBe("unparseable");
	});
});

describe("relay frames", () => {
	it("round-trips a multibyte channel id with binary and fin flags", () => {
		const payload = new Uint8Array([0, 1, 2, 255]);
		const channel = "term-ünï-✓";
		for (const [binary, fin] of [
			[true, true],
			[false, true],
			[true, false],
			[false, false],
		] as const) {
			const buf = encodeRelayFrame(channel, payload, binary, fin);
			expect(Array.from(buf.subarray(0, 4))).toEqual([0xae, 0x01, 1, (binary ? 1 : 0) | (fin ? 2 : 0)]);
			expect(buf[4]).toBe(new TextEncoder().encode(channel).length);
			const d = decodeRelayFrame(buf)!;
			expect(d).toMatchObject({ kind: 1, binary, fin, channelId: channel });
			expect(Array.from(d.payload)).toEqual(Array.from(payload));
		}
	});

	it("rejects frames without the magic or too short", () => {
		expect(decodeRelayFrame(new Uint8Array([0xae, 0x02, 1, 0, 0]))).toBeNull();
		expect(decodeRelayFrame(new Uint8Array([0xae, 0x01]))).toBeNull();
	});
});

describe("gatewayURL", () => {
	it("builds the actor path and rvt query", () => {
		const u = new URL(gatewayURL("https://ampcode.com", "pk_x", "threadActor", "/request/rpc", "T-1"));
		expect(u.origin + u.pathname).toBe("https://ampcode.com/actors/gateway/threadActor/request/rpc");
		expect(Object.fromEntries(u.searchParams)).toEqual({
			"rvt-namespace": "default",
			"rvt-method": "get",
			"rvt-key": "T-1",
			"rvt-token": "pk_x",
			"rvt-skip-ready-wait": "true",
		});
	});
});
