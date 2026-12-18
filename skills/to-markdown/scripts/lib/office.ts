// DOCX, PPTX and XLSX readers: zip plus XML, no packages.
import { posix } from "node:path";
import { type Doc, mdTable, newDoc, sections, tidy, tsvCell, type Unit, VIEWABLE } from "./doc.ts";
import { colIndex, Sheet, serialDate, shiftFormula } from "./sheet.ts";
import { type El, all, allLocal, first, isEl, kid, kids, local, ownText, parseXml, textOf } from "../../../../lib/xml.ts";
import { openZip, type Zip } from "../../../../lib/zip.ts";

type Rel = { type: string; target: string; external: boolean };
type Pkg = { zip: Zip; xml(path: string): El | undefined; rels(path: string): Map<string, Rel> };

function pkg(zip: Zip): Pkg {
	const cache = new Map<string, El | undefined>();
	const xml = (path: string) => {
		if (!cache.has(path)) {
			const s = zip.text(path);
			cache.set(path, s === undefined ? undefined : parseXml(s));
		}
		return cache.get(path);
	};
	return {
		zip,
		xml,
		rels(path) {
			const out = new Map<string, Rel>();
			for (const r of allLocal(xml(posix.join(posix.dirname(path), "_rels", `${posix.basename(path)}.rels`)), "Relationship")) {
				const external = r.a["TargetMode"] === "External";
				const t = r.a["Target"] ?? "";
				const target = external ? t : t.startsWith("/") ? t.slice(1) : posix.normalize(posix.join(posix.dirname(path), t));
				out.set(r.a["Id"] ?? "", { type: r.a["Type"]?.split("/").pop() ?? "", external, target });
			}
			return out;
		},
	};
}

// Saves an embedded picture and returns its Markdown reference.
function picture(p: Pkg, doc: Doc, target: string | undefined, alt: string): string {
	alt = alt.replace(/\s+/g, " ").trim();
	if (!target || !p.zip.has(target)) return alt ? `[image: ${alt}]` : "";
	const name = posix.basename(target);
	if (!VIEWABLE.test(name)) return `[image${alt ? `: ${alt}` : ""} (${posix.extname(name).slice(1)})]`;
	if (!doc.files.has(name)) doc.files.set(name, p.zip.read(target) ?? new Uint8Array());
	return `![${alt}](images/${name})`;
}

const chartLines = (p: Pkg, path: string): string => {
	const c = p.xml(path);
	if (!c) return "";
	const title = textOf(first(c, "c:title"), "a:t");
	const series = all(c, "c:ser");
	const pts = (e: El | undefined) => new Map(all(e, "c:pt").map((pt) => [Number(pt.a["idx"]), tidy(textOf(pt, "c:v"))]));
	const cats = pts(first(series[0], "c:cat") ?? first(series[0], "c:xVal"));
	const vals = series.map((s) => pts(first(s, "c:val") ?? first(s, "c:yVal")));
	const n = Math.max(cats.size, ...vals.map((v) => v.size));
	const rows = [["", ...series.map((s, i) => textOf(first(s, "c:tx"), "c:v") || `series ${i + 1}`)].join("\t")];
	for (let i = 0; i < n; i++) rows.push([cats.get(i) ?? String(i + 1), ...vals.map((v) => v.get(i) ?? "")].map(tsvCell).join("\t"));
	return `chart${title ? `: ${title}` : ""}\n${rows.join("\n")}`;
};

// ---------- DOCX ----------
function docx(p: Pkg, doc: Doc): void {
	const main = p.rels("_rels/.rels").values().find((r) => r.type === "officeDocument")?.target ?? "word/document.xml";
	const rels = p.rels(main);
	const part = (type: string) => [...rels.values()].find((r) => r.type === type)?.target;
	const styles = new Map<string, { name: string; outline?: number }>();
	for (const s of all(p.xml(part("styles") ?? "word/styles.xml"), "w:style")) {
		const ol = first(s, "w:outlineLvl")?.a["w:val"];
		styles.set(s.a["w:styleId"] ?? "", { name: first(s, "w:name")?.a["w:val"] ?? "", outline: ol === undefined ? undefined : Number(ol) });
	}
	const numFmt = new Map<string, string>();
	const numStart = new Map<string, number>();
	const numbering = p.xml(part("numbering") ?? "word/numbering.xml");
	const abstract = new Map(all(numbering, "w:abstractNum").map((a) => [a.a["w:abstractNumId"], a]));
	for (const n of all(numbering, "w:num")) {
		for (const l of all(abstract.get(kid(n, "w:abstractNumId")?.a["w:val"]), "w:lvl")) {
			const key = `${n.a["w:numId"]}:${l.a["w:ilvl"]}`;
			numFmt.set(key, first(l, "w:numFmt")?.a["w:val"] ?? "bullet");
			const override = kids(n, "w:lvlOverride").find((o) => o.a["w:ilvl"] === l.a["w:ilvl"]);
			numStart.set(key, Number(first(override, "w:startOverride")?.a["w:val"] ?? first(l, "w:start")?.a["w:val"] ?? 1));
		}
	}
	const counters = new Map<string, number>();
	let tracked = 0;
	const inline = (e: El, partRels: Map<string, Rel>): string => {
		let out = "";
		for (const k of kids(e)) {
			switch (k.n) {
				case "w:t":
				case "w:delText":
					out += ownText(k);
					break;
				case "w:tab":
					out += "\t";
					break;
				case "w:br":
				case "w:cr":
					out += "\n";
					break;
				case "w:noBreakHyphen":
					out += "-";
					break;
				case "w:ins":
				case "w:moveTo": {
					const t = inline(k, partRels);
					if (t) {
						tracked++;
						out += `{++${t}++}`;
					}
					break;
				}
				case "w:del":
				case "w:moveFrom": {
					const t = inline(k, partRels);
					if (t) {
						tracked++;
						out += `{--${t}--}`;
					}
					break;
				}
				case "w:hyperlink": {
					const t = inline(k, partRels);
					const r = partRels.get(k.a["r:id"] ?? "");
					out += r?.external && t ? (t === r.target ? t : `[${t}](${r.target})`) : t;
					break;
				}
				case "w:commentReference":
					out += `[^c${k.a["w:id"]}]`;
					break;
				case "w:footnoteReference":
					out += `[^f${k.a["w:id"]}]`;
					break;
				case "w:endnoteReference":
					out += `[^e${k.a["w:id"]}]`;
					break;
				case "w:drawing":
				case "w:pict":
				case "w:object": {
					const box = first(k, "w:txbxContent");
					if (box) {
						out += ` ${block(box, partRels, 1).join(" / ")} `;
						break;
					}
					const d = first(k, "wp:docPr");
					const blip = first(k, "a:blip")?.a["r:embed"] ?? first(k, "v:imagedata")?.a["r:id"];
					out += picture(p, doc, partRels.get(blip ?? "")?.target, d?.a["descr"] || d?.a["title"] || "");
					break;
				}
				case "mc:AlternateContent": {
					// Choice and Fallback hold the same content in two forms; read one.
					const pick = kid(k, "mc:Choice") ?? kid(k, "mc:Fallback");
					if (pick) out += inline(pick, partRels);
					break;
				}
				case "w:instrText":
				case "w:rPr":
				case "w:pPr":
				case "w:fldData":
					break;
				default:
					out += inline(k, partRels);
			}
		}
		return out;
	};
	const para = (pEl: El, partRels: Map<string, Rel>): string => {
		const pPr = kid(pEl, "w:pPr");
		const text = inline(pEl, partRels).replace(/[ \t]+$/gm, "").trim();
		if (!text) return "";
		const style = styles.get(kid(pPr, "w:pStyle")?.a["w:val"] ?? "");
		const hm = /^heading (\d)$/i.exec(style?.name ?? "");
		const outline = first(pPr, "w:outlineLvl")?.a["w:val"] ?? style?.outline;
		const level = hm ? Number(hm[1]) : style?.name === "Title" ? 1 : outline !== undefined && Number(outline) < 9 ? Number(outline) + 1 : 0;
		if (level) return `${"#".repeat(Math.min(level, 6))} ${text.replace(/\s*\n\s*/g, " ")}`;
		const numPr = kid(pPr, "w:numPr");
		const id = kid(numPr, "w:numId")?.a["w:val"] ?? "0";
		if (numPr && id !== "0") {
			const lvl = Number(kid(numPr, "w:ilvl")?.a["w:val"] ?? 0);
			const key = `${id}:${lvl}`;
			const n = (counters.get(key) ?? (numStart.get(key) ?? 1) - 1) + 1;
			counters.set(key, n);
			for (const k of counters.keys()) if (k.startsWith(`${id}:`) && Number(k.split(":")[1]) > lvl) counters.delete(k);
			const fmt = numFmt.get(key) ?? "bullet";
			// \uE000 marks a list item so consecutive items join without a blank line.
			return `\uE000${"  ".repeat(lvl)}${fmt === "bullet" || fmt === "none" ? "-" : `${n}.`} ${text.replace(/\n/g, " ")}`;
		}
		return text;
	};
	const through = (e: El, name: string): El[] =>
		kids(e).flatMap((k) => (k.n === name ? [k] : ["w:sdt", "w:sdtContent", "w:customXml"].includes(k.n) ? through(k, name) : []));
	const table = (t: El, partRels: Map<string, Rel>, depth: number): string => {
		const rows = through(t, "w:tr").map((tr) =>
			through(tr, "w:tc").flatMap((tc) => {
				const tcPr = kid(tc, "w:tcPr");
				const vm = kid(tcPr, "w:vMerge");
				const text = vm && vm.a["w:val"] !== "restart" ? "" : block(tc, partRels, depth + 1).join("\n");
				return [text, ...Array<string>(Math.max(0, Number(kid(tcPr, "w:gridSpan")?.a["w:val"] ?? 1) - 1)).fill("")];
			}),
		);
		return depth ? rows.map((r) => r.filter(Boolean).join(" ; ")).join("\n") : mdTable(rows);
	};
	const block = (e: El, partRels: Map<string, Rel>, depth = 0): string[] => {
		const out: string[] = [];
		for (const k of kids(e)) {
			if (k.n === "w:p") {
				const s = para(k, partRels);
				if (s) out.push(s);
			} else if (k.n === "w:tbl") out.push(table(k, partRels, depth));
			else if (["w:sdt", "w:sdtContent", "w:customXml", "w:ins", "w:del", "w:smartTag"].includes(k.n)) out.push(...block(k, partRels, depth));
			else if (k.n === "mc:AlternateContent") {
				const pick = kid(k, "mc:Choice") ?? kid(k, "mc:Fallback");
				if (pick) out.push(...block(pick, partRels, depth));
			}
		}
		return out;
	};
	const flow = (lines: string[]) => lines.join("\n\n").replace(/\n\n\uE000/g, "\n").replace(/\uE000/g, "");

	const body = first(p.xml(main), "w:body");
	if (!body) throw new Error("DOCX has no document body");
	const notes = new Map<string, string>();
	for (const [type, tag, prefix] of [
		["footnotes", "w:footnote", "f"],
		["endnotes", "w:endnote", "e"],
	] as const) {
		const path = part(type);
		if (!path) continue;
		const r = p.rels(path);
		for (const n of all(p.xml(path), tag)) if (!n.a["w:type"]) notes.set(`${prefix}${n.a["w:id"]}`, block(n, r).join(" "));
	}
	const commentsPath = part("comments");
	if (commentsPath) {
		const r = p.rels(commentsPath);
		for (const c of all(p.xml(commentsPath), "w:comment")) notes.set(`c${c.a["w:id"]}`, `${c.a["w:author"] ?? "?"}: ${block(c, r).join(" ")}`);
	}
	const units = sections(flow(block(body, rels)));
	// Footnote and comment text follows the section that refers to it.
	for (const u of units) {
		const ids = [...new Set([...u.md.matchAll(/\[\^([cfe]\d+)\]/g)].map((m) => m[1] as string))];
		const defs = ids.filter((id) => notes.has(id)).map((id) => `[^${id}]: ${notes.get(id)}`);
		if (defs.length) u.md += `\n\n${defs.join("\n")}`;
	}
	doc.units = units;
	const hf = new Set<string>();
	for (const r of rels.values()) {
		if (r.type !== "header" && r.type !== "footer") continue;
		const root = p.xml(r.target)?.c.find(isEl);
		const t = root ? flow(block(root, p.rels(r.target))).replace(/\s*\n+\s*/g, " / ") : "";
		if (t) hf.add(`${r.type}: ${t}`);
	}
	doc.meta.push(...hf);
	if (tracked) doc.meta.push(`! ${tracked} tracked changes, shown as {++inserted++} and {--deleted--}`);
}

// ---------- PPTX ----------
function pptx(p: Pkg, doc: Doc): void {
	const pres = p.rels("_rels/.rels").values().find((r) => r.type === "officeDocument")?.target ?? "ppt/presentation.xml";
	const prels = p.rels(pres);
	const authors = new Map<string, string>();
	for (const a of allLocal(p.xml("ppt/commentAuthors.xml"), "cmAuthor")) authors.set(a.a["id"] ?? "", a.a["name"] ?? "?");
	for (const a of allLocal(p.xml("ppt/authors.xml"), "author")) authors.set(a.a["id"] ?? "", a.a["name"] ?? "?");
	const paras = (tx: El | undefined, list: boolean) =>
		kids(tx, "a:p")
			.map((pp) => {
				const t = kids(pp)
					.map((r) => (r.n === "a:r" || r.n === "a:fld" ? textOf(r, "a:t") : r.n === "a:br" ? "\n" : ""))
					.join("")
					.trim();
				if (!t) return "";
				return list ? `${"  ".repeat(Number(kid(pp, "a:pPr")?.a["lvl"] ?? 0))}- ${t}` : t;
			})
			.filter(Boolean);
	kids(first(p.xml(pres), "p:sldIdLst"), "p:sldId").forEach((sid, i) => {
		const path = prels.get(sid.a["r:id"] ?? "")?.target;
		const root = path ? p.xml(path)?.c.find(isEl) : undefined;
		if (!path || !root) return;
		const rels = p.rels(path);
		const unit: Unit = { kind: "slide", n: i + 1, hidden: root.a["show"] === "0", md: "" };
		const lines: string[] = [];
		const shapes = (tree: El | undefined) => {
			const pos = (k: El) => {
				const off = first(k, "a:off");
				return [Number(off?.a["y"] ?? 0), Number(off?.a["x"] ?? 0)] as const;
			};
			const items = kids(tree).filter((k) => ["p:sp", "p:graphicFrame", "p:pic", "p:grpSp"].includes(k.n));
			items.sort((a, b) => pos(a)[0] - pos(b)[0] || pos(a)[1] - pos(b)[1]);
			for (const k of items) {
				if (k.n === "p:grpSp") shapes(k);
				else if (k.n === "p:sp") {
					const ph = first(k, "p:ph");
					const isTitle = ph?.a["type"] === "title" || ph?.a["type"] === "ctrTitle";
					const ps = paras(kid(k, "p:txBody"), !isTitle && !!ph && ph.a["type"] !== "subTitle");
					if (!ps.length) continue;
					if (isTitle && !unit.title) {
						unit.title = ps.join(" ").replace(/\s*\n\s*/g, " ");
						lines.push(`# ${unit.title}`);
					} else lines.push(ps.join("\n"));
				} else if (k.n === "p:graphicFrame") {
					const tbl = first(k, "a:tbl");
					const chart = first(k, "c:chart");
					if (tbl) lines.push(mdTable(kids(tbl, "a:tr").map((tr) => kids(tr, "a:tc").map((tc) => (tc.a["hMerge"] || tc.a["vMerge"] ? "" : paras(kid(tc, "a:txBody"), false).join("\n"))))));
					else if (chart) lines.push(chartLines(p, rels.get(chart.a["r:id"] ?? "")?.target ?? ""));
					else if (first(k, "dgm:relIds")) {
						const data = rels.get(first(k, "dgm:relIds")?.a["r:dm"] ?? "")?.target;
						const t = all(data ? p.xml(data) : undefined, "a:t").map(ownText).filter(Boolean);
						if (t.length) lines.push(t.map((s) => `- ${s}`).join("\n"));
					}
				} else if (k.n === "p:pic") {
					const d = first(k, "p:cNvPr");
					const ref = picture(p, doc, rels.get(first(k, "a:blip")?.a["r:embed"] ?? "")?.target, d?.a["descr"] || d?.a["title"] || "");
					if (ref) lines.push(ref);
				}
			}
		};
		shapes(first(root, "p:spTree"));
		for (const r of rels.values()) {
			if (r.type === "notesSlide") {
				const body = all(p.xml(r.target), "p:sp").filter((s) => first(s, "p:ph")?.a["type"] === "body");
				const t = body.flatMap((s) => paras(kid(s, "p:txBody"), false)).join("\n");
				if (t) lines.push(`notes: ${t}`);
			} else if (r.type === "comments" || r.type === "comment") {
				for (const c of allLocal(p.xml(r.target), "cm")) {
					const text = allLocal(c, "text").map(ownText).join("") || all(c, "a:t").map(ownText).join(" ");
					lines.push(`comment ${authors.get(c.a["authorId"] ?? "") ?? "?"}: ${text}`);
				}
			}
		}
		unit.md = lines.join("\n\n");
		doc.units.push(unit);
	});
}

// ---------- XLSX ----------
function xlsx(p: Pkg, doc: Doc): void {
	const wbPath = p.rels("_rels/.rels").values().find((r) => r.type === "officeDocument")?.target ?? "xl/workbook.xml";
	const wb = p.xml(wbPath);
	const wrels = p.rels(wbPath);
	const part = (type: string) => [...wrels.values()].find((r) => r.type === type)?.target;
	const d1904 = allLocal(wb, "workbookPr")[0]?.a["date1904"] === "1" || allLocal(wb, "workbookPr")[0]?.a["date1904"] === "true";
	const sst = allLocal(p.xml(part("sharedStrings") ?? ""), "si").map((si) =>
		kids(si)
			.flatMap((k) => (local(k.n) === "t" ? [k] : local(k.n) === "r" ? allLocal(k, "t") : []))
			.map(ownText)
			.join(""),
	);
	const styles = p.xml(part("styles") ?? "");
	const fmts = new Map(allLocal(styles, "numFmt").map((f) => [Number(f.a["numFmtId"]), f.a["formatCode"] ?? ""]));
	const xfs = allLocal(allLocal(styles, "cellXfs")[0], "xf").map((x) => Number(x.a["numFmtId"] ?? 0));
	const kindOf = (style: string | undefined): "date" | "pct" | "" => {
		const id = xfs[Number(style ?? 0)] ?? 0;
		if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47)) return "date";
		if (id === 9 || id === 10) return "pct";
		const code = (fmts.get(id) ?? "").replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
		return /[dmyhs]/i.test(code) ? "date" : code.includes("%") ? "pct" : "";
	};
	const names = allLocal(wb, "definedName")
		.filter((d) => !d.a["name"]?.startsWith("_xlnm._FilterDatabase") && !ownText(d).includes("#REF!"))
		.map((d) => `${d.a["name"]}=${ownText(d)}`);
	if (names.length) doc.meta.push(`names: ${names.slice(0, 20).join("; ")}${names.length > 20 ? `; … ${names.length - 20} more` : ""}`);
	allLocal(wb, "sheet").forEach((sh, i) => {
		// Transitional files use r:id; Strict files may bind another prefix to the same namespace.
		const target = wrels.get(Object.entries(sh.a).find(([k]) => k.includes(":") && local(k) === "id")?.[1] ?? "")?.target;
		const unit: Unit = { kind: "sheet", n: i + 1, title: sh.a["name"] ?? `Sheet${i + 1}`, hidden: !!sh.a["state"] && sh.a["state"] !== "visible", md: "" };
		doc.units.push(unit);
		const ws = target ? p.xml(target) : undefined;
		if (!target || !ws || !allLocal(ws, "sheetData").length) {
			const charts = target ? [...p.rels(target).values()].filter((r) => r.type === "drawing").flatMap((d) => [...p.rels(d.target).values()].filter((r) => r.type === "chart")) : [];
			unit.md = charts.map((c) => chartLines(p, c.target)).join("\n\n") || "(chart sheet or empty)";
			return;
		}
		const sheet = new Sheet();
		const shared = new Map<string, { f: string; r: number; c: number }>();
		let lastRow = -1;
		for (const row of allLocal(ws, "row")) {
			const rowNum = row.a["r"] ? Number(row.a["r"]) - 1 : lastRow + 1;
			lastRow = rowNum;
			let lastCol = -1;
			for (const c of kids(row).filter((k) => local(k.n) === "c")) {
				const m = /^([A-Z]+)(\d+)$/.exec(c.a["r"] ?? "");
				const r = m ? Number(m[2]) - 1 : rowNum;
				const ci = m ? colIndex(m[1] as string) : lastCol + 1;
				lastCol = ci;
				const fEl = kids(c).find((k) => local(k.n) === "f");
				const raw = ownText(kids(c).find((k) => local(k.n) === "v") ?? { n: "", a: {}, c: [] });
				const t = c.a["t"];
				let v = raw;
				if (t === "s") v = sst[Number(raw)] ?? "";
				else if (t === "inlineStr") v = allLocal(c, "t").map(ownText).join("");
				else if (t === "b") v = raw === "1" ? "TRUE" : raw === "0" ? "FALSE" : raw;
				else if ((!t || t === "n") && raw !== "") {
					const k = kindOf(c.a["s"]);
					v = k === "date" ? serialDate(Number(raw), d1904) : k === "pct" ? `${tidy(String(Number(raw) * 100))}%` : tidy(raw);
				}
				if (fEl) {
					let f = ownText(fEl);
					const si = fEl.a["si"];
					if (fEl.a["t"] === "shared" && si !== undefined) {
						const base = shared.get(si);
						if (f) shared.set(si, { f, r, c: ci });
						else if (base) f = shiftFormula(base.f, r - base.r, ci - base.c);
					}
					sheet.formula(r, ci, f);
				}
				sheet.set(r, ci, v);
			}
		}
		const extra: string[] = [];
		const merges = allLocal(ws, "mergeCell").map((m) => m.a["ref"]);
		if (merges.length) extra.push(`merged: ${merges.join(" ")}`);
		for (const rel of p.rels(target).values()) {
			if (rel.type === "comments") {
				const cx = p.xml(rel.target);
				const au = allLocal(cx, "author").map(ownText);
				const cs = allLocal(cx, "comment").map((cm) => `${cm.a["ref"]} ${au[Number(cm.a["authorId"])] ?? "?"}: ${tsvCell(allLocal(cm, "t").map(ownText).join("").trim())}`);
				if (cs.length) extra.push("comments:", ...cs);
			} else if (rel.type === "threadedComment") {
				const cs = allLocal(p.xml(rel.target), "threadedComment").map((cm) => `${cm.a["ref"]}: ${tsvCell(allLocal(cm, "text").map(ownText).join(""))}`);
				if (cs.length) extra.push("threaded comments:", ...cs);
			} else if (rel.type === "table") {
				const t = allLocal(p.xml(rel.target), "table")[0];
				if (t) extra.push(`table ${t.a["displayName"] ?? t.a["name"]}: ${t.a["ref"]}`);
			} else if (rel.type === "drawing") {
				for (const r of p.rels(rel.target).values()) {
					if (r.type === "chart") extra.push(chartLines(p, r.target));
					else if (r.type === "image") extra.push(picture(p, doc, r.target, ""));
				}
			}
		}
		sheet.finish(unit, extra);
	});
}

// Takes the file's bytes, or a zip already open on a file too large to hold in memory.
export function readOffice(src: Uint8Array | Zip, ext: string): Doc {
	const p = pkg(src instanceof Uint8Array ? openZip(Buffer.from(src.buffer, src.byteOffset, src.byteLength)) : src);
	const doc = newDoc();
	if (/^(docx|docm|dotx|dotm)$/.test(ext)) docx(p, doc);
	else if (/^(pptx|pptm|potx|potm|ppsx|ppsm)$/.test(ext)) pptx(p, doc);
	else if (/^(xlsx|xlsm|xltx|xltm)$/.test(ext)) xlsx(p, doc);
	else throw new Error(`unsupported Office format .${ext}`);
	return doc;
}
