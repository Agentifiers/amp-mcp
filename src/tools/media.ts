// Media tools: upload attachments for amp_send, and fetch Amp attachment URLs back.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ampHttp, uploadAttachment } from "../amp";
import { READ, WRITE, json, run, text, toolError, type ToolGroup } from "./context";

const UPLOAD_CAP = 20 * 1024 * 1024;
const IMAGE_CAP = 5 * 1024 * 1024;
const TEXT_CAP = 200_000;

export function base64ToBytes(b64: string): Uint8Array {
	const bin = atob(b64.replace(/\s/g, ""));
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
	let bin = "";
	for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(bin);
}

const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** The image media type for a file name, when it is one MCP clients render. */
export function imageTypeFor(name: string): string | undefined {
	return IMAGE_TYPES[name.split(/[?#]/)[0]!.split(".").pop()?.toLowerCase() ?? ""];
}

export const mediaTools: ToolGroup = (server, ctx) => {
	server.registerTool(
		"amp_upload",
		{
			title: "Upload an attachment",
			description:
				"Uploads a file to Amp as an attachment and returns its URL; pass that URL in amp_send's attachments. Give exactly one of base64 (the bytes) or url " +
				"(fetched by this server, at most 20 MB). threadId ties the upload to a thread.",
			inputSchema: z.object({
				threadId: z.string().optional(),
				filename: z.string().min(1),
				mediaType: z.string().min(1).describe("e.g. image/png"),
				base64: z.string().optional(),
				url: z.url().optional(),
			}),
			annotations: WRITE,
		},
		async (a) =>
			run(ctx, "amp_upload", a.threadId, async () => {
				if ((a.base64 === undefined) === (a.url === undefined)) return toolError("Give exactly one of base64 or url.");
				let bytes: Uint8Array;
				if (a.base64 !== undefined) {
					try {
						bytes = base64ToBytes(a.base64);
					} catch {
						return toolError("base64 is not valid base64.");
					}
				} else {
					const u = new URL(a.url!);
					if (u.protocol !== "https:" && u.protocol !== "http:") return toolError("url must be http(s).");
					const res = await fetch(u);
					if (!res.ok) return toolError(`fetching url answered HTTP ${res.status}`);
					const length = Number(res.headers.get("content-length") ?? 0);
					if (length > UPLOAD_CAP) return toolError(`url is ${length} bytes; the limit is 20 MB.`);
					bytes = new Uint8Array(await res.arrayBuffer());
				}
				if (bytes.length > UPLOAD_CAP) return toolError(`file is ${bytes.length} bytes; the limit is 20 MB.`);
				const url = await uploadAttachment(ctx.amp, { bytes, mediaType: a.mediaType, filename: a.filename, threadId: a.threadId });
				return json({ url, sizeBytes: bytes.length, mediaType: a.mediaType, hint: "Pass this url in amp_send attachments." });
			}),
	);

	server.registerTool(
		"amp_fetch_attachment",
		{
			title: "Fetch an Amp attachment",
			description:
				"Fetches an attachment or user-content file from Amp (URLs on Amp's own origin under /user-content/, as seen in transcripts). " +
				"Images up to 5 MB come back as images, text as text (capped at 200 KB), anything else as size and type.",
			inputSchema: z.object({ url: z.string() }),
			annotations: READ,
		},
		async (a) =>
			run(ctx, "amp_fetch_attachment", undefined, async () => {
				let u: URL;
				try {
					u = new URL(a.url, ctx.env.AMP_URL);
				} catch {
					return toolError("Not a URL.");
				}
				if (u.origin !== new URL(ctx.env.AMP_URL).origin || !u.pathname.startsWith("/user-content/")) {
					return toolError(`Only Amp attachment URLs (${ctx.env.AMP_URL}/user-content/…) can be fetched.`);
				}
				const res = await ampHttp(ctx.amp, "GET", u.pathname + u.search);
				if (res.status >= 400) return toolError(`Amp answered HTTP ${res.status}`, res.body);
				const type = res.contentType.split(";")[0]!.trim();
				if (res.bytes === undefined) {
					const body = typeof res.body === "string" ? res.body : JSON.stringify(res.body, null, 2);
					return text(body.length > TEXT_CAP ? `${body.slice(0, TEXT_CAP)}\n… [truncated: ${body.length} chars]` : body);
				}
				const image = type.startsWith("image/") ? type : imageTypeFor(u.pathname);
				if (image && res.bytes.length <= IMAGE_CAP) {
					return { content: [{ type: "image", data: bytesToBase64(res.bytes), mimeType: image }] } satisfies CallToolResult;
				}
				return json({ url: u.toString(), contentType: type || "unknown", sizeBytes: res.bytes.length, note: image ? "Image over 5 MB; not returned." : "Binary; not returned." });
			}),
	);
};
