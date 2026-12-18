// RFC 822 mail (.eml) with MIME parts, plus the message layout shared with Outlook .msg files.
import { type Doc, newDoc, VIEWABLE } from "./doc.ts";
import { htmlToMd } from "./html.ts";

export const decodeBytes = (bytes: Uint8Array, charset = "utf-8"): string => {
	try {
		return new TextDecoder((charset.trim().toLowerCase() || "utf-8") as Bun.Encoding).decode(bytes);
	} catch {
		return new TextDecoder("windows-1252").decode(bytes);
	}
};

// Percent-escaped bytes (RFC 2231 parameters, URLs) in the given charset. A string that does not decode is kept as written.
export function decodePercent(s: string, charset = "utf-8"): string {
	const bytes: number[] = [];
	for (let i = 0; i < s.length; ) {
		if (s[i] === "%" && /^[0-9a-f]{2}$/i.test(s.slice(i + 1, i + 3))) {
			bytes.push(Number.parseInt(s.slice(i + 1, i + 3), 16));
			i += 3;
			continue;
		}
		const ch = String.fromCodePoint(s.codePointAt(i) as number);
		bytes.push(...Buffer.from(ch));
		i += ch.length;
	}
	try {
		return new TextDecoder((charset.trim().toLowerCase() || "utf-8") as Bun.Encoding, { fatal: true }).decode(new Uint8Array(bytes));
	} catch {
		return s;
	}
}

// RFC 2047 encoded words such as =?utf-8?B?...?=
export const decodeWords = (s: string): string =>
	s.replace(/\?=\s+=\?/g, "?==?").replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_m, cs: string, enc: string, text: string) =>
		decodeBytes(enc.toLowerCase() === "b" ? Buffer.from(text, "base64") : qp(text.replace(/_/g, " ")), cs.replace(/\*.*$/, "")),
	);

const qp = (s: string): Uint8Array => {
	const out: number[] = [];
	const src = s.replace(/=\r?\n/g, "");
	for (let i = 0; i < src.length; i++) {
		const c = src.charCodeAt(i);
		if (src[i] === "=" && /^[0-9A-F]{2}$/i.test(src.slice(i + 1, i + 3))) {
			out.push(Number.parseInt(src.slice(i + 1, i + 3), 16));
			i += 2;
		} else if (c < 256) out.push(c);
		else out.push(...Buffer.from(src[i] as string));
	}
	return new Uint8Array(out);
};

type Part = { headers: Map<string, string>; body: Buffer };

function parsePart(raw: Buffer): Part {
	const text = raw.toString("latin1");
	const split = /\r?\n\r?\n/.exec(text);
	const end = split ? split.index : text.length;
	const headers = new Map<string, string>();
	for (const line of text.slice(0, end).replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
		const at = line.indexOf(":");
		if (at > 0) {
			const key = line.slice(0, at).trim().toLowerCase();
			if (!headers.has(key)) headers.set(key, line.slice(at + 1).trim());
		}
	}
	return { headers, body: raw.subarray(split ? end + split[0].length : raw.length) };
}

const param = (header: string | undefined, name: string): string | undefined => {
	if (!header) return undefined;
	const ext = new RegExp(`;\\s*${name}\\*=([^']*)'[^']*'([^;]+)`, "i").exec(header);
	if (ext) return decodePercent((ext[2] as string).trim(), ext[1] || "utf-8");
	const parts = [...header.matchAll(new RegExp(`;\\s*${name}\\*(\\d+)(\\*?)=("([^"]*)"|[^;]+)`, "gi"))];
	if (parts.length) {
		const v = parts.map((p) => p[4] ?? p[3]).join("");
		if (!parts.some((p) => p[2])) return v;
		const cs = /^([^']*)'[^']*'/.exec(v);
		return decodePercent(cs ? v.slice(cs[0].length) : v, cs?.[1] || "utf-8");
	}
	const m = new RegExp(`;\\s*${name}=("([^"]*)"|[^;]+)`, "i").exec(header);
	return m ? decodeWords((m[2] ?? m[1] ?? "").trim()) : undefined;
};

function decodeBody(p: Part): Buffer {
	const enc = (p.headers.get("content-transfer-encoding") ?? "").toLowerCase();
	if (enc === "base64") return Buffer.from(p.body.toString("latin1").replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
	if (enc === "quoted-printable") return Buffer.from(qp(p.body.toString("latin1")));
	return p.body;
}

export type Attachment = { name: string; data: Uint8Array; cid?: string };
export type Message = { headers: [string, string][]; text?: string; html?: string; attachments: Attachment[] };

function walk(p: Part, m: Message, depth = 0): void {
	const type = (p.headers.get("content-type") ?? "text/plain").toLowerCase();
	const disposition = p.headers.get("content-disposition") ?? "";
	const name = param(disposition, "filename") ?? param(p.headers.get("content-type"), "name");
	if (type.startsWith("multipart/") && depth < 20) {
		const boundary = param(p.headers.get("content-type"), "boundary");
		if (!boundary) return;
		const marker = Buffer.from(`--${boundary}`);
		const chunks: Buffer[] = [];
		let at = p.body.indexOf(marker);
		while (at >= 0) {
			const start = at + marker.length;
			if (p.body.subarray(start, start + 2).toString() === "--") break;
			const next = p.body.indexOf(marker, start);
			chunks.push(p.body.subarray(p.body.indexOf("\n", start) + 1, next < 0 ? p.body.length : next));
			at = next;
		}
		for (const c of chunks) walk(parsePart(c), m, depth + 1);
		return;
	}
	const data = decodeBody(p);
	const isAttachment = /^attachment/i.test(disposition) || (!!name && !type.startsWith("text/"));
	if (!isAttachment && type.startsWith("text/plain") && m.text === undefined) m.text = decodeBytes(data, param(p.headers.get("content-type"), "charset"));
	else if (!isAttachment && type.startsWith("text/html") && m.html === undefined) m.html = decodeBytes(data, param(p.headers.get("content-type"), "charset"));
	else if (type !== "text/plain" || name) {
		const ext = type === "message/rfc822" ? ".eml" : "";
		m.attachments.push({ name: name ?? `part${m.attachments.length + 1}${ext}`, data, cid: p.headers.get("content-id")?.replace(/^<|>$/g, "") });
	}
}

export function readEml(bytes: Uint8Array): Doc {
	const top = parsePart(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
	const m: Message = { headers: [], attachments: [] };
	for (const key of ["from", "to", "cc", "date", "subject"]) {
		const v = top.headers.get(key);
		if (v) m.headers.push([key[0]?.toUpperCase() + key.slice(1), decodeWords(v)]);
	}
	walk(top, m);
	return messageDoc(m);
}

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// One message as one section: headers, attachment list, then the body (plain text preferred).
export function messageDoc(m: Message): Doc {
	const doc = newDoc();
	const used = new Set<string>();
	const saved = new Map<Attachment, string>();
	for (const a of m.attachments) {
		if (!a.data.length) continue;
		let name = [...a.name].map((c) => (c < " " || '/\\:*?"<>|'.includes(c) ? "_" : c)).join("").slice(-120);
		// ".", ".." and an empty name would name the folder itself.
		if (/^[.\s]*$/.test(name)) name = "attachment";
		for (let i = 2; used.has(name.toLowerCase()); i++) name = name.replace(/(\.[^.]*)?$/, `-${i}$1`);
		used.add(name.toLowerCase());
		saved.set(a, `attachments/${name}`);
		doc.files.set(`attachments/${name}`, a.data);
	}
	const byCid = new Map(m.attachments.filter((a) => a.cid).map((a) => [a.cid as string, a]));
	const inlined = new Set<Attachment>();
	let body = m.text?.replace(/\r\n/g, "\n").trim();
	if (!body && m.html)
		body = htmlToMd(m.html, (src, alt) => {
			const a = src.startsWith("cid:") ? byCid.get(src.slice(4)) : undefined;
			if (!a) return alt ? `[image: ${alt}]` : "";
			inlined.add(a);
			return VIEWABLE.test(a.name) ? `![${alt}](${saved.get(a)})` : `[image: ${alt || a.name}]`;
		});
	const list = m.attachments.filter((a) => !inlined.has(a)).map((a) => (saved.has(a) ? `${saved.get(a)} (${size(a.data.length)})` : `${a.name} (not extracted)`));
	const head = [...m.headers.map(([k, v]) => `${k}: ${v.replace(/\s+/g, " ")}`), ...(list.length ? [`attachments: ${list.join(", ")}`] : [])];
	doc.units.push({ kind: "section", n: 1, title: m.headers.find(([k]) => k === "Subject")?.[1], md: `${head.join("\n")}\n\n${body ?? ""}`.trim() });
	return doc;
}
