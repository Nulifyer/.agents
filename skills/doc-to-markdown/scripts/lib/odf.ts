// OpenDocument text, spreadsheets and presentations (ODT, ODS, ODP and their templates).
import { posix } from "node:path";
import { type Doc, mdTable, newDoc, sections, tidy, type Unit, VIEWABLE } from "./doc.ts";
import { colName, Sheet } from "./sheet.ts";
import { all, type El, first, isEl, kids, ownText, parseXml } from "../../../../lib/xml.ts";
import { openZip, type Zip } from "../../../../lib/zip.ts";

export function readOdf(bytes: Uint8Array): Doc {
	const zip = openZip(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
	const content = zip.text("content.xml");
	if (!content) throw new Error("OpenDocument file has no content.xml");
	const root = parseXml(content, "content.xml");
	const body = first(root, "office:body");
	const doc = newDoc();
	const r = new OdfText(zip, doc);
	// List styles say which levels are numbered.
	const styles = zip.text("styles.xml");
	for (const ls of [...all(root, "text:list-style"), ...(styles ? all(parseXml(styles, "styles.xml"), "text:list-style") : [])])
		r.listStyles.set(ls.a["style:name"] ?? "", new Set(kids(ls, "text:list-level-style-number").map((l) => Number(l.a["text:level"]))));
	const text = first(body, "office:text");
	const sheet = first(body, "office:spreadsheet");
	const slides = first(body, "office:presentation") ?? first(body, "office:drawing");
	if (text) {
		doc.units = sections(r.flow(r.blocks(text)));
		r.attachNotes(doc.units);
	} else if (sheet) readSheets(sheet, doc, r);
	else if (slides) {
		for (const [i, page] of kids(slides, "draw:page").entries()) {
			const unit: Unit = { kind: "slide", n: i + 1, md: "" };
			const lines: string[] = [];
			for (const k of kids(page)) {
				if (k.n === "presentation:notes") {
					const t = r.flow(kids(k, "draw:frame").flatMap((f) => r.blocks(first(f, "draw:text-box") ?? f)));
					if (t) lines.push(`notes: ${t}`);
					continue;
				}
				const cls = k.a["presentation:class"];
				const t = r.flow(r.frame(k, cls === "outline" || cls === "subtitle" ? undefined : 0));
				if (!t) continue;
				if (cls === "title" && !unit.title) {
					unit.title = t.replace(/\s*\n+\s*/g, " ");
					lines.push(`# ${unit.title}`);
				} else lines.push(t);
			}
			unit.md = lines.join("\n\n");
			r.attachNotes([unit]);
			doc.units.push(unit);
		}
	} else throw new Error("unsupported OpenDocument body");
	if (r.tracked) doc.meta.push("! document has tracked changes; deleted text is not shown");
	return doc;
}

class OdfText {
	notes = new Map<string, string>();
	listStyles = new Map<string, Set<number>>();
	tracked = false;
	private noteCount = 0;
	private zip: Zip;
	private doc: Doc;
	constructor(zip: Zip, doc: Doc) {
		this.zip = zip;
		this.doc = doc;
	}

	flow(lines: string[]): string {
		return lines.join("\n\n").replace(/\n\n/g, "\n").replace(//g, "").trim();
	}

	inline(e: El): string {
		let s = "";
		for (const k of e.c) {
			if (!isEl(k)) {
				s += k;
				continue;
			}
			switch (k.n) {
				case "text:s":
					s += " ".repeat(Number(k.a["text:c"] ?? 1));
					break;
				case "text:tab":
					s += "\t";
					break;
				case "text:line-break":
					s += "\n";
					break;
				case "text:a": {
					const t = this.inline(k);
					const href = k.a["xlink:href"] ?? "";
					s += /^(https?:|mailto:)/.test(href) && t && t !== href ? `[${t}](${href})` : t;
					break;
				}
				case "text:note": {
					const id = `f${++this.noteCount}`;
					this.notes.set(id, this.flow(this.blocks(first(k, "text:note-body") ?? k)).replace(/\n+/g, " "));
					s += `[^${id}]`;
					break;
				}
				case "office:annotation": {
					const id = `c${++this.noteCount}`;
					const who = ownText(first(k, "dc:creator") ?? k).trim();
					this.notes.set(id, `${who || "?"}: ${kids(k, "text:p").map((p) => this.inline(p)).join(" ")}`);
					s += `[^${id}]`;
					break;
				}
				case "draw:frame":
					s += this.frame(k, 1).join(" ");
					break;
				case "text:tracked-changes":
					this.tracked = true;
					break;
				case "office:annotation-end":
				case "text:bookmark":
				case "text:change":
				case "text:soft-page-break":
					break;
				default:
					s += this.inline(k);
			}
		}
		return s;
	}

	// A drawing frame: an image reference, a text box, or (in slides) its paragraphs.
	frame(f: El, listDepth?: number): string[] {
		const img = first(f, "draw:image");
		const box = first(f, "draw:text-box");
		const table = first(f, "table:table");
		const alt = ownText(first(f, "svg:desc") ?? first(f, "svg:title") ?? { n: "", a: {}, c: [] }).trim();
		if (table) return [this.table(table)];
		if (box) return this.blocks(box);
		if (img && !first(img, "text:p")) {
			const href = img.a["xlink:href"] ?? "";
			const name = posix.basename(href);
			if (!this.zip.has(href) || !VIEWABLE.test(name)) return alt ? [`[image: ${alt}]`] : [];
			this.doc.files.set(name, this.zip.read(href) ?? new Uint8Array());
			return [`![${alt}](images/${name})`];
		}
		const inner = img ?? f;
		return listDepth === undefined ? this.blocks(inner, 0, true) : this.blocks(inner);
	}

	blocks(e: El, depth = 0, bullets = false, listStyle = ""): string[] {
		const out: string[] = [];
		for (const k of kids(e)) {
			if (k.n === "text:h") {
				const t = this.inline(k).replace(/\s+/g, " ").trim();
				if (t) out.push(`${"#".repeat(Math.min(Number(k.a["text:outline-level"] ?? 1), 6))} ${t}`);
			} else if (k.n === "text:p") {
				const t = this.inline(k).replace(/[ \t]+$/gm, "").trim();
				if (t) out.push(bullets ? `- ${t}` : t);
			} else if (k.n === "text:list") {
				const style = k.a["text:style-name"] ?? listStyle;
				const ordered = this.listStyles.get(style)?.has(depth + 1) ?? false;
				let n = Number(k.a["text:start-value"] ?? 1) - 1;
				for (const item of kids(k)) {
					const parts = this.blocks(item, depth + 1, false, style);
					if (!parts.length) continue;
					const [head, ...rest] = parts;
					const nested = (head as string).startsWith("");
					out.push(nested ? (head as string) : `${"  ".repeat(depth)}${ordered ? `${++n}.` : "-"} ${(head as string).replace(/\n/g, " ")}`, ...rest.map((p) => (p.startsWith("") ? p : `${"  ".repeat(depth + 1)}${p.replace(/\n/g, " ")}`)));
				}
			} else if (k.n === "table:table") out.push(this.table(k));
			else if (k.n === "draw:frame") out.push(...this.frame(k));
			else if (k.n === "text:tracked-changes") this.tracked = true;
			else if (["text:section", "text:list-item", "text:list-header", "text:index-body", "draw:g", "text:table-of-content"].includes(k.n)) out.push(...this.blocks(k, depth, bullets, listStyle));
			else if (k.n === "draw:custom-shape" || k.n === "draw:rect" || k.n === "draw:ellipse") out.push(...this.blocks(k, depth, bullets));
		}
		return out;
	}

	table(t: El): string {
		const rows: string[][] = [];
		const collect = (e: El) => {
			for (const k of kids(e)) {
				if (k.n === "table:table-row") rows.push(kids(k).filter((c) => c.n === "table:table-cell" || c.n === "table:covered-table-cell").flatMap((c) => Array<string>(Math.min(Number(c.a["table:number-columns-repeated"] ?? 1), 64)).fill(this.flow(this.blocks(c)).replace(/\n+/g, " "))));
				else if (/^table:table-(header-)?rows$|^table:table-row-group$/.test(k.n)) collect(k);
			}
		};
		collect(t);
		const width = Math.max(0, ...rows.map((r) => r.findLastIndex((v) => v !== "") + 1));
		return mdTable(rows.map((r) => r.slice(0, width)).filter((r) => r.some(Boolean)));
	}

	attachNotes(units: Unit[]): void {
		for (const u of units) {
			const ids = [...new Set([...u.md.matchAll(/\[\^([cf]\d+)\]/g)].map((m) => m[1] as string))];
			const defs = ids.filter((id) => this.notes.has(id)).map((id) => `[^${id}]: ${this.notes.get(id)}`);
			if (defs.length) u.md += `\n\n${defs.join("\n")}`;
		}
	}
}

// ODF formulas look like of:=SUM([.A1:.B2]); print them the way spreadsheets show them.
const formula = (f: string) =>
	f
		.replace(/^(of|oooc|msoxl):/, "")
		.replace(/^=/, "")
		.replace(/\[\$?'?([^.\]']*)'?\.\$?([A-Z]+\$?\d+)(?::\.?\$?([A-Z]+\$?\d+))?\]/g, (_m, sheet: string, a: string, b?: string) => `${sheet ? `${sheet}!` : ""}${a}${b ? `:${b}` : ""}`);

function readSheets(body: El, doc: Doc, r: OdfText): void {
	for (const [i, t] of kids(body, "table:table").entries()) {
		const unit: Unit = { kind: "sheet", n: i + 1, title: t.a["table:name"] ?? `Sheet${i + 1}`, md: "" };
		const sheet = new Sheet();
		const comments: string[] = [];
		let row = 0;
		const rows = (e: El) => {
			for (const k of kids(e)) {
				if (/^table:table-(header-)?rows$|^table:table-row-group$/.test(k.n)) rows(k);
				if (k.n !== "table:table-row") continue;
				const repeat = Number(k.a["table:number-rows-repeated"] ?? 1);
				const cells = kids(k).filter((c) => c.n === "table:table-cell" || c.n === "table:covered-table-cell");
				// Repeated rows of content are rare; long repeats are the empty tail of the sheet.
				const times = cells.some((c) => c.c.length || c.a["office:value-type"]) ? Math.min(repeat, 10000) : 0;
				for (let n = 0; n < times; n++) {
					let col = 0;
					for (const c of cells) {
						const span = Number(c.a["table:number-columns-repeated"] ?? 1);
						const type = c.a["office:value-type"];
						let v = "";
						if (type === "float" || type === "currency") v = tidy(c.a["office:value"] ?? "");
						else if (type === "percentage") v = `${tidy(String(Number(c.a["office:value"]) * 100))}%`;
						else if (type === "date") v = (c.a["office:date-value"] ?? "").replace(/T00:00:00$/, "").replace("T", " ");
						else if (type === "time") {
							const m = /^-?PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(c.a["office:time-value"] ?? "");
							v = m ? `${Number(m[1] ?? 0)}:${(m[2] ?? "0").padStart(2, "0")}:${String(Math.round(Number(m[3] ?? 0))).padStart(2, "0")}` : (c.a["office:time-value"] ?? "");
						}
						else if (type === "boolean") v = c.a["office:boolean-value"] === "true" ? "TRUE" : "FALSE";
						if (!v || type === "string") v = kids(c, "text:p").map((p) => r.inline(p)).join("\n") || v;
						const f = c.a["table:formula"];
						const filled = v || f;
						for (let s = 0; s < (filled ? Math.min(span, 1024) : 0); s++) {
							sheet.set(row, col + s, v);
							if (f) sheet.formula(row, col + s, formula(f));
						}
						const note = first(c, "office:annotation");
						if (note && n === 0) comments.push(`${colName(col)}${row + 1} ${ownText(first(note, "dc:creator") ?? note).trim() || "?"}: ${kids(note, "text:p").map((p) => r.inline(p)).join(" ")}`);
						col += span;
					}
					row++;
				}
				row += repeat - times;
			}
		};
		rows(t);
		sheet.finish(unit, comments.length ? ["comments:", ...comments] : []);
		doc.units.push(unit);
	}
}
