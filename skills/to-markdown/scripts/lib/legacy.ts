// Legacy binary Office formats inside compound files: Word .doc, PowerPoint .ppt, Excel .xls and Outlook .msg.
// Text and values only; layout, styles and formulas are not decoded.
import { openCfb, type Cfb, type Entry } from "./cfb.ts";
import { type Doc, newDoc, sections, tidy, type Unit } from "./doc.ts";
import { decodeWords, type Message, messageDoc } from "./email.ts";
import { colName, Sheet, serialDate } from "./sheet.ts";

export function readLegacy(bytes: Uint8Array, ext: string): Doc {
	const cfb = openCfb(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
	const has = (name: string) => !!cfb.find(name);
	if (has("WordDocument")) return readDoc(cfb);
	if (has("PowerPoint Document")) return readPpt(cfb);
	if (has("Workbook")) return readXls(cfb);
	if (has("Book")) throw new Error("Excel 5.0/95 workbooks are not supported; save as .xlsx");
	if (has("__substg1.0_0037001F") || has("__substg1.0_0037001E") || cfb.root.children.some((c) => c.name.startsWith("__substg1.0_"))) return readMsg(cfb);
	throw new Error(`unrecognised compound file${ext ? ` (.${ext})` : ""}`);
}

const stream = (cfb: Cfb, name: string): Buffer => {
	const e = cfb.find(name);
	if (!e) throw new Error(`missing ${name} stream`);
	return cfb.read(e);
};

// ---------- Word 97-2003 ----------
function readDoc(cfb: Cfb): Doc {
	const word = stream(cfb, "WordDocument");
	if (word.readUInt16LE(0) !== 0xa5ec) throw new Error("not a Word 97-2003 document");
	const flags = word.readUInt16LE(0x0a);
	if (flags & 0x0100) throw new Error("the document is password-protected");
	const table = stream(cfb, flags & 0x0200 ? "1Table" : "0Table");
	const ccp = (at: number) => word.readInt32LE(at);
	const [ccpText, ccpFtn, ccpHdd, ccpAtn, ccpEdn] = [ccp(76), ccp(80), ccp(84), ccp(92), ccp(96)];
	let at = word.readUInt32LE(0x01a2);
	const end = at + word.readUInt32LE(0x01a6);
	while (at < end && table[at] === 0x01) at += 3 + table.readUInt16LE(at + 1);
	if (table[at] !== 0x02) throw new Error("Word document has no piece table");
	const lcb = table.readUInt32LE(at + 1);
	const plc = at + 5;
	const n = (lcb - 4) / 12;
	let text = "";
	for (let i = 0; i < n; i++) {
		const cp0 = table.readUInt32LE(plc + i * 4);
		const cp1 = table.readUInt32LE(plc + (i + 1) * 4);
		const raw = table.readUInt32LE(plc + (n + 1) * 4 + i * 8 + 2);
		const len = cp1 - cp0;
		if (raw & 0x40000000) {
			const fc = (raw & 0x3fffffff) / 2;
			text += new TextDecoder("windows-1252").decode(word.subarray(fc, fc + len));
		} else text += word.toString("utf16le", raw, raw + len * 2);
	}
	const part = (start: number, len: number) => clean(text.slice(start, start + len));
	const doc = newDoc();
	const body = part(0, ccpText);
	const notes = [
		["footnotes", part(ccpText, ccpFtn)],
		["comments", part(ccpText + ccpFtn + ccpHdd, ccpAtn)],
		["endnotes", part(ccpText + ccpFtn + ccpHdd + ccpAtn, ccpEdn)],
	].filter(([, t]) => t);
	doc.units = sections([body, ...notes.map(([k, t]) => `${k}:\n${t}`)].join("\n\n"));
	const headers = part(ccpText + ccpFtn, ccpHdd).replace(/\s*\n+\s*/g, " / ");
	if (headers) doc.meta.push(`headers and footers: ${headers.slice(0, 300)}`);
	const embeds = text.slice(0, ccpText).split("\u0013").filter((f) => f.trimStart().startsWith("EMBED")).length;
	if (!body && embeds) doc.meta.push(`! no text; the document holds ${embeds} embedded objects`);
	doc.meta.push("! .doc: text only, without headings, lists or table layout");
	return doc;
}

// Word's control characters: fields keep their result, cells become tabs, paragraphs blank lines.
function clean(s: string): string {
	let out = "";
	const fields: { code: boolean }[] = [];
	for (const ch of s) {
		if (ch === "\u0013") fields.push({ code: true });
		else if (ch === "\u0014") {
			const f = fields.at(-1);
			if (f) f.code = false;
		} else if (ch === "\u0015") fields.pop();
		else if (fields.some((f) => f.code)) continue;
		else if (ch === "\r") out += "\n\n";
		else if (ch === "\u0007") out += "\t";
		else if (ch === "\u000b") out += "\n";
		else if (ch === "\u000c") out += "\n\n";
		else if (ch === "\u001e") out += "-";
		else if (ch < " " && ch !== "\t") continue;
		else out += ch;
	}
	return out
		.replace(/\t\n\n/g, "\n")
		.replace(/[ \t]+$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

// ---------- PowerPoint 97-2003 ----------
type Rec = { type: number; instance: number; start: number; len: number };
function* records(b: Buffer, start: number, end: number): Generator<Rec> {
	for (let at = start; at + 8 <= end; ) {
		const len = b.readUInt32LE(at + 4);
		yield { type: b.readUInt16LE(at + 2), instance: b.readUInt16LE(at) >> 4, start: at + 8, len };
		at += 8 + len;
	}
}
const isContainer = (b: Buffer, r: Rec) => (b.readUInt16LE(r.start - 8) & 0x0f) === 0x0f;

function readPpt(cfb: Cfb): Doc {
	const ppt = stream(cfb, "PowerPoint Document");
	const user = cfb.find("Current User");
	// The persist directory maps object ids to record offsets; newer edits override older ones.
	const persist = new Map<number, number>();
	if (user) {
		const cu = cfb.read(user);
		let edit = cu.readUInt32LE(16);
		for (let guard = 0; edit > 0 && edit + 28 <= ppt.length && guard < 1000; guard++) {
			const dirAt = ppt.readUInt32LE(edit + 8 + 12);
			const dirLen = ppt.readUInt32LE(dirAt + 4);
			for (let p = dirAt + 8; p < dirAt + 8 + dirLen; ) {
				const v = ppt.readUInt32LE(p);
				const id = v & 0xfffff;
				const count = v >>> 20;
				for (let i = 0; i < count; i++) if (!persist.has(id + i)) persist.set(id + i, ppt.readUInt32LE(p + 4 + i * 4));
				p += 4 + count * 4;
			}
			edit = ppt.readUInt32LE(edit + 8 + 8);
		}
	}
	const textOf = (r: Rec) => (r.type === 0x0fa0 ? ppt.toString("utf16le", r.start, r.start + r.len) : new TextDecoder("windows-1252").decode(ppt.subarray(r.start, r.start + r.len)));
	type Item = { type: number; text: string };
	// Text atoms in a container, each with the text type of the TextHeaderAtom before it (4 means other).
	const texts = (r: Rec, out: Item[] = [], depth = 0): Item[] => {
		if (depth > 32) return out;
		let type = 4;
		for (const k of records(ppt, r.start, r.start + r.len)) {
			if (k.type === 0x0f9f) type = ppt.readUInt32LE(k.start);
			else if (k.type === 0x0fa0 || k.type === 0x0fa8) out.push({ type, text: textOf(k) });
			else if (isContainer(ppt, k)) texts(k, out, depth + 1);
		}
		return out;
	};
	const recAt = (offset: number): Rec => ({ type: ppt.readUInt16LE(offset + 2), instance: 0, start: offset + 8, len: ppt.readUInt32LE(offset + 4) });
	// Slide text lists: per slide, placeholder text with its type (0 title, 6 centred title).
	const lists = new Map<number, Map<number, { type: number; text: string }[]>>();
	// Slides refer to their notes by slide id; the notes list maps that id to a persist id.
	const slideIds = new Map<number, number>();
	const scan = (r: Rec, depth = 0) => {
		if (depth > 8) return;
		for (const k of records(ppt, r.start, r.start + r.len)) {
			if (k.type === 0x0ff0) {
				const slides = new Map<number, { type: number; text: string }[]>();
				let cur: { type: number; text: string }[] | undefined;
				let type = 1;
				for (const a of records(ppt, k.start, k.start + k.len)) {
					if (a.type === 0x03f3) {
						cur = [];
						slides.set(ppt.readUInt32LE(a.start), cur);
						slideIds.set(ppt.readUInt32LE(a.start + 12), ppt.readUInt32LE(a.start));
					}
					else if (a.type === 0x0f9f) type = ppt.readUInt32LE(a.start);
					else if ((a.type === 0x0fa0 || a.type === 0x0fa8) && cur) cur.push({ type, text: textOf(a) });
				}
				lists.set(k.instance, slides);
			} else if (k.type === 0x03e8) scan(k, depth + 1);
		}
	};
	const docOffset = [...persist.values()].find((o) => o + 8 <= ppt.length && ppt.readUInt16LE(o + 2) === 0x03e8);
	if (docOffset !== undefined) scan(recAt(docOffset));
	else scan({ type: 0, instance: 0, start: 0, len: ppt.length });
	const doc = newDoc();
	const slides = lists.get(0) ?? new Map();
	const notes = lists.get(2) ?? new Map();
	let n = 0;
	for (const [id, items] of slides) {
		const unit: Unit = { kind: "slide", n: ++n, md: "" };
		const lines: string[] = [];
		const offset = persist.get(id);
		const slide = offset !== undefined && offset + 8 <= ppt.length && ppt.readUInt16LE(offset + 2) === 0x03ee ? recAt(offset) : undefined;
		const known = new Set(items.map((i: Item) => i.text.trim()));
		const all: Item[] = [...items, ...(slide ? texts(slide).filter((t) => !known.has(t.text.trim())) : [])];
		for (const it of all) {
			const t = it.text.replace(/\r/g, "\n").replaceAll("\u000b", "\n").trim();
			if (!t) continue;
			if ((it.type === 0 || it.type === 6) && !unit.title) {
				unit.title = t.replace(/\s*\n\s*/g, " ");
				lines.push(`# ${unit.title}`);
			} else lines.push(it.type === 1 || it.type === 5 ? t.split("\n").filter((l) => l.trim()).map((l) => `- ${l.trim()}`).join("\n") : t);
		}
		let notesId = -1;
		if (slide) for (const k of records(ppt, slide.start, slide.start + slide.len)) if (k.type === 0x03ef) notesId = ppt.readUInt32LE(k.start + 16);
		const notesPersist = slideIds.get(notesId) ?? -1;
		let noteText = (notes.get(notesPersist) ?? []).map((i: Item) => i.text).join("\n");
		const notesOffset = persist.get(notesPersist);
		if (!noteText && notesOffset !== undefined && notesOffset + 8 <= ppt.length && ppt.readUInt16LE(notesOffset + 2) === 0x03f0)
			noteText = texts(recAt(notesOffset))
				.filter((t) => t.type === 2 || t.type === 4)
				.map((t) => t.text)
				.filter((t) => !/^\*$/.test(t.trim()))
				.join("\n");
		if (noteText.trim()) lines.push(`notes: ${noteText.replace(/\r/g, "\n").trim()}`);
		unit.md = lines.join("\n\n");
		doc.units.push(unit);
	}
	if (!doc.units.length) doc.units.push({ kind: "slide", n: 1, md: texts({ type: 0, instance: 0, start: 0, len: ppt.length }).map((t) => t.text).join("\n\n") });
	doc.meta.push("! .ppt: text only, without tables or charts");
	return doc;
}

// ---------- Excel 97-2003 ----------
function readXls(cfb: Cfb): Doc {
	const wb = stream(cfb, "Workbook");
	type R = { type: number; data: Buffer; parts: Buffer[] };
	const recs: (R & { at: number })[] = [];
	for (let at = 0; at + 4 <= wb.length; ) {
		const type = wb.readUInt16LE(at);
		const len = wb.readUInt16LE(at + 2);
		const data = wb.subarray(at + 4, at + 4 + len);
		if (type === 0x003c && recs.length) recs.at(-1)?.parts.push(data);
		else recs.push({ type, data, parts: [data], at });
		at += 4 + len;
	}
	if (recs.some((r) => r.type === 0x002f)) throw new Error("the workbook is password-protected");
	const sst: string[] = [];
	const formats = new Map<number, string>();
	const xfs: number[] = [];
	const sheets: { name: string; pos: number; state: number; kind: number }[] = [];
	let d1904 = false;
	for (const r of recs) {
		if (r.type === 0x00fc) readSst(r.parts, sst);
		else if (r.type === 0x041e) formats.set(r.data.readUInt16LE(0), xlString(r.data, 2, true).text);
		else if (r.type === 0x00e0) xfs.push(r.data.readUInt16LE(2));
		else if (r.type === 0x0022) d1904 = r.data.readUInt16LE(0) === 1;
		else if (r.type === 0x0085) sheets.push({ pos: r.data.readUInt32LE(0), state: r.data[4] as number, kind: r.data[5] as number, name: xlString(r.data, 6, false).text });
	}
	const isDate = (xf: number) => {
		const id = xfs[xf] ?? 0;
		if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47)) return true;
		return /[dmyhs]/i.test((formats.get(id) ?? "").replace(/"[^"]*"|\[[^\]]*\]|\\./g, ""));
	};
	const num = (v: number, xf: number) => (isDate(xf) ? serialDate(v, d1904) : tidy(String(v)));
	const rk = (v: number) => {
		const n = v & 0x02 ? v >> 2 : (() => {
			const b = Buffer.alloc(8);
			b.writeUInt32LE((v & 0xfffffffc) >>> 0, 4);
			return b.readDoubleLE(0);
		})();
		return v & 0x01 ? n / 100 : n;
	};
	const doc = newDoc();
	for (const [i, s] of sheets.entries()) {
		const unit: Unit = { kind: "sheet", n: i + 1, title: s.name, hidden: s.state !== 0, md: "" };
		doc.units.push(unit);
		if (s.kind !== 0) {
			unit.md = "(chart or macro sheet)";
			continue;
		}
		const sheet = new Sheet();
		const merges: string[] = [];
		let k = recs.findIndex((r) => r.at === s.pos);
		let pendingString: { r: number; c: number } | undefined;
		for (k++; k > 0 && k < recs.length && (recs[k] as R).type !== 0x000a; k++) {
			const { type, data } = recs[k] as R;
			const row = data.length >= 4 ? data.readUInt16LE(0) : 0;
			const col = data.length >= 4 ? data.readUInt16LE(2) : 0;
			if (type === 0x00fd) sheet.set(row, col, sst[data.readUInt32LE(6)] ?? "");
			else if (type === 0x0203) sheet.set(row, col, num(data.readDoubleLE(6), data.readUInt16LE(4)));
			else if (type === 0x027e) sheet.set(row, col, num(rk(data.readInt32LE(6)), data.readUInt16LE(4)));
			else if (type === 0x00bd) {
				const last = data.readUInt16LE(data.length - 2);
				for (let c = col; c <= last; c++) {
					const at = 4 + (c - col) * 6;
					sheet.set(row, c, num(rk(data.readInt32LE(at + 2)), data.readUInt16LE(at)));
				}
			} else if (type === 0x0204) sheet.set(row, col, xlString(data, 6, true).text);
			else if (type === 0x0205) sheet.set(row, col, data[7] ? ["#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A"][[0, 7, 15, 23, 29, 36, 42].indexOf(data[6] as number)] ?? "#ERR" : data[6] ? "TRUE" : "FALSE");
			else if (type === 0x0006) {
				if (data.readUInt16LE(12) !== 0xffff) sheet.set(row, col, num(data.readDoubleLE(6), data.readUInt16LE(4)));
				else if (data[6] === 0) pendingString = { r: row, c: col };
				else if (data[6] === 1) sheet.set(row, col, data[8] ? "TRUE" : "FALSE");
			} else if (type === 0x0207 && pendingString) {
				sheet.set(pendingString.r, pendingString.c, xlString(data, 0, true).text);
				pendingString = undefined;
			} else if (type === 0x00e5) {
				const count = data.readUInt16LE(0);
				for (let m = 0; m < count; m++) {
					const at = 2 + m * 8;
					const [r0, r1, c0, c1] = [0, 2, 4, 6].map((o) => data.readUInt16LE(at + o)) as number[];
					merges.push(`${colName(c0 as number)}${(r0 as number) + 1}:${colName(c1 as number)}${(r1 as number) + 1}`);
				}
			}
		}
		sheet.finish(unit, merges.length ? [`merged: ${merges.join(" ")}`] : []);
	}
	doc.meta.push("! .xls: values only; formulas and comments are not shown");
	return doc;
}

// XLUnicodeString: a length, a flags byte (bit 0: two-byte characters), then the characters.
function xlString(b: Buffer, at: number, wide: boolean): { text: string; end: number } {
	const cch = wide ? b.readUInt16LE(at) : (b[at] as number);
	const p = at + (wide ? 2 : 1);
	const high = (b[p] as number) & 1;
	const start = p + 1;
	const end = start + cch * (high ? 2 : 1);
	return { text: high ? b.toString("utf16le", start, end) : b.toString("latin1", start, end), end };
}

// The shared string table, whose strings may continue across CONTINUE records with a fresh flags byte.
function readSst(parts: Buffer[], out: string[]): void {
	let seg = 0;
	let b = parts[0] as Buffer;
	let at = 8;
	const total = b.readUInt32LE(4);
	const next = () => {
		seg++;
		b = parts[seg] ?? Buffer.alloc(0);
		at = 0;
	};
	const ensure = (n: number) => {
		if (at + n > b.length) next();
	};
	for (let i = 0; i < total && seg < parts.length; i++) {
		ensure(3);
		if (at + 3 > b.length) break;
		let cch = b.readUInt16LE(at);
		let flags = b[at + 2] as number;
		at += 3;
		const runs = flags & 0x08 ? b.readUInt16LE(at) : 0;
		if (flags & 0x08) at += 2;
		const ext = flags & 0x04 ? b.readInt32LE(at) : 0;
		if (flags & 0x04) at += 4;
		let text = "";
		while (cch > 0) {
			if (at >= b.length) {
				next();
				if (!b.length) break;
				flags = b[at] as number;
				at++;
			}
			const size = flags & 1 ? 2 : 1;
			const take = Math.min(cch, Math.floor((b.length - at) / size));
			text += flags & 1 ? b.toString("utf16le", at, at + take * 2) : b.toString("latin1", at, at + take);
			at += take * size;
			cch -= take;
		}
		let skip = runs * 4 + ext;
		while (skip > 0 && seg < parts.length) {
			const take = Math.min(skip, b.length - at);
			at += take;
			skip -= take;
			if (skip > 0) next();
		}
		out.push(text);
	}
}

// ---------- Outlook .msg ----------
const NULS = new RegExp(`${String.fromCharCode(0)}+$`);
function readMsg(cfb: Cfb): Doc {
	const prop = (dir: Entry, id: number): string | undefined => {
		const hex = id.toString(16).toUpperCase().padStart(4, "0");
		const u = dir.children.find((c) => c.name === `__substg1.0_${hex}001F`);
		if (u) return cfb.read(u).toString("utf16le").replace(NULS, "");
		const a = dir.children.find((c) => c.name === `__substg1.0_${hex}001E`);
		return a ? new TextDecoder("windows-1252").decode(cfb.read(a)).replace(NULS, "") : undefined;
	};
	const binary = (dir: Entry, id: number) => {
		const e = dir.children.find((c) => c.name === `__substg1.0_${id.toString(16).toUpperCase().padStart(4, "0")}0102`);
		return e ? cfb.read(e) : undefined;
	};
	const root = cfb.root;
	const m: Message = { headers: [], attachments: [] };
	const sender = prop(root, 0x0c1a);
	// Exchange-internal addresses (/O=...) mean nothing outside the organisation.
	const email = [prop(root, 0x5d01), prop(root, 0x0c1f), prop(root, 0x0065)].find((a) => a?.includes("@") && !a.startsWith("/"));
	if (sender || email) m.headers.push(["From", sender && email && sender !== email ? `${sender} <${email}>` : (sender ?? email ?? "")]);
	const to = prop(root, 0x0e04);
	if (to) m.headers.push(["To", to]);
	const cc = prop(root, 0x0e03);
	if (cc) m.headers.push(["Cc", cc]);
	const props = root.children.find((c) => c.name === "__properties_version1.0");
	if (props) {
		const b = cfb.read(props);
		for (let at = 32; at + 16 <= b.length; at += 16) {
			const tag = b.readUInt32LE(at);
			if ((tag & 0xffff) === 0x0040 && (tag >>> 16 === 0x0039 || tag >>> 16 === 0x0e06)) {
				const ms = Number(b.readBigUInt64LE(at + 8) / 10000n) - 11644473600000;
				m.headers.push(["Date", new Date(ms).toISOString().replace("T", " ").slice(0, 16)]);
				break;
			}
		}
	}
	if (!m.headers.some(([k]) => k === "Date")) {
		const date = /^Date:\s*(.+)$/im.exec(prop(root, 0x007d) ?? "")?.[1];
		if (date) m.headers.push(["Date", decodeWords(date.trim())]);
	}
	const subject = prop(root, 0x0037);
	if (subject) m.headers.push(["Subject", subject]);
	m.text = prop(root, 0x1000);
	if (!m.text?.trim()) {
		const html = binary(root, 0x1013) ?? Buffer.from(prop(root, 0x1013) ?? "");
		if (html.length) m.html = html.toString("utf8");
	}
	for (const a of root.children.filter((c) => c.name.startsWith("__attach_version1.0_"))) {
		const name = prop(a, 0x3707) ?? prop(a, 0x3704) ?? prop(a, 0x3001) ?? "attachment";
		const data = binary(a, 0x3701);
		if (data) m.attachments.push({ name, data, cid: prop(a, 0x3712) });
		else m.attachments.push({ name: `${name}.msg`, data: new Uint8Array() });
	}
	return messageDoc(m);
}
