// RFC 8291 (Message Encryption for Web Push) with RFC 8188 aes128gcm, in WebCrypto only.
// Amp encrypts each push to the subscription's p256dh key and auth secret (amp-android S11, S11b-4).

const enc = new TextEncoder();

export function b64u(bytes: Uint8Array): string {
	let s = "";
	for (const x of bytes) s += String.fromCharCode(x);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64u(s: string): Uint8Array {
	const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
	return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
	const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

// The receiver's key pair. `private` is the raw 32-byte scalar, `public` the 65-byte uncompressed point.
export type PushKeys = { private: Uint8Array; public: Uint8Array; auth: Uint8Array };

export async function generatePushKeys(): Promise<PushKeys> {
	const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
	const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
	const pub = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
	return { private: unb64u(jwk.d!), public: pub, auth: crypto.getRandomValues(new Uint8Array(16)) };
}

function privateKey(keys: PushKeys): Promise<CryptoKey> {
	const jwk: JsonWebKey = { kty: "EC", crv: "P-256", d: b64u(keys.private), x: b64u(keys.public.subarray(1, 33)), y: b64u(keys.public.subarray(33, 65)), ext: true };
	return crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
}

export type Decrypted = { plaintext: string; recordSize: number; senderKeyLength: number };

export async function decryptPush(body: Uint8Array, keys: PushKeys): Promise<Decrypted> {
	if (body.length < 21 + 65 + 17) throw new Error(`body too short: ${body.length} bytes`);
	// RFC 8188 header: salt(16) | rs(4, big-endian) | idlen(1) | keyid(idlen)
	const salt = body.subarray(0, 16);
	const rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0);
	const idlen = body[20];
	const senderPublic = body.subarray(21, 21 + idlen);
	const records = body.subarray(21 + idlen);
	if (idlen !== 65) throw new Error(`keyid is ${idlen} bytes, expected a 65-byte P-256 point`);
	if (records.length > rs) throw new Error(`more than one record (${records.length} > rs ${rs}); not supported`);

	const sender = await crypto.subtle.importKey("raw", senderPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
	const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: sender } as unknown as SubtleCryptoDeriveKeyAlgorithm, await privateKey(keys), 256));

	// RFC 8291 section 3.4: IKM = HKDF(auth, ecdh, "WebPush: info" || 0 || ua_public || as_public, 32)
	const prkKey = await hmac(keys.auth, shared);
	const ikm = await hmac(prkKey, concat(enc.encode("WebPush: info\0"), keys.public, senderPublic, new Uint8Array([1])));
	// RFC 8188 section 2.2 and 2.3: CEK and NONCE from HKDF(salt, IKM)
	const prk = await hmac(salt, ikm);
	const cek = (await hmac(prk, concat(enc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).subarray(0, 16);
	const nonce = (await hmac(prk, concat(enc.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).subarray(0, 12);

	const aes = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
	const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aes, records));
	// Strip padding: trailing zeros, then the delimiter, which is 2 for the last record.
	let end = padded.length - 1;
	while (end >= 0 && padded[end] === 0) end--;
	if (padded[end] !== 2) throw new Error(`last-record delimiter is ${padded[end]}, expected 2`);
	return { plaintext: new TextDecoder().decode(padded.subarray(0, end)), recordSize: rs, senderKeyLength: idlen };
}
