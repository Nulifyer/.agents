// Turns a Doc into the one Markdown form the command prints. Every line printed costs tokens on each call,
// so the header appears only on a full read and narrowed reads print just what was asked for.
import { estimateTokens as tokens } from "../../../../lib/tokens.ts";
import { colIndex, colName } from "./sheet.ts";
import type { Doc, Unit } from "./doc.ts";

export const DEFAULT_BUDGET = 6000;
const fmtTokens = (n: number): string => (n < 1000 ? `${Math.max(10, Math.round(n / 10) * 10)}` : `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`);

export function marker(u: Unit): string {
	if (u.kind === "section") return "";
	const hidden = (u.hidden ? ", hidden" : "") + (u.ocr ? ", OCR" : "");
	if (u.kind === "sheet") return `[sheet ${u.title}${hidden}]${u.range ? ` ${u.range}, ${u.cells} cells` : " empty"}`;
	return `[${u.kind} ${u.n}${hidden}]`;
}
const block = (u: Unit, md = u.md): string => [marker(u), md].filter(Boolean).join("\n");
export const fullText = (doc: Doc): string => doc.units.map((u) => block(u)).join("\n\n");

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const label = (u: Unit) => (u.kind === "sheet" ? (u.title ?? "") : String(u.n));
const short = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

type Entry = { level: number; title: string; tokens: number; part?: string };
const span = (a: number, b: number) => (a === b ? `${a}` : `${a}-${b}`);

// Headings in flowing Markdown, outside code fences.
function headings(md: string): { level: number; title: string; line: number }[] {
	const out: { level: number; title: string; line: number }[] = [];
	let fence = false;
	md.split("\n").forEach((line, i) => {
		if (line.startsWith("```")) fence = !fence;
		const m = !fence && /^(#{1,6}) (.+)$/.exec(line);
		if (m) out.push({ level: (m[1] as string).length, title: (m[2] as string).trim(), line: i });
	});
	return out;
}

// The document's outline down to maxLevel, each entry with the --part that holds it and its size.
function outline(doc: Doc, sizes: number[], maxLevel: number, everyPage = false): Entry[] {
	const units = doc.units;
	const kind = units[0]?.kind;
	if (kind === "page" && !everyPage) {
		if (doc.outline?.length) {
			const heads = doc.outline;
			return heads.flatMap((h, i) => {
				if (h.level > maxLevel) return [];
				const next = heads.slice(i + 1).find((x) => x.level <= h.level)?.page ?? units.length + 1;
				const end = Math.max(h.page, next - 1);
				return [{ level: h.level, title: h.title, part: span(h.page, end), tokens: sizes.slice(h.page - 1, end).reduce((a, b) => a + b, 0) }];
			});
		}
		// Headings found in the text: sized by the text up to the next heading at the same or a higher level.
		const flat = units.flatMap((u) => u.md.split("\n").map((text) => ({ page: u.n, text })));
		const found = headings(flat.map((l) => l.text).join("\n"));
		const top = Math.min(...found.map((h) => h.level));
		return found.flatMap((h, i) => {
			const level = h.level - top + 1;
			if (level > maxLevel) return [];
			const end = found.slice(i + 1).find((x) => x.level <= h.level)?.line ?? flat.length;
			const part = span(flat[h.line]?.page ?? 1, flat[end - 1]?.page ?? 1);
			return [{ level, title: h.title, part, tokens: tokens(flat.slice(h.line, end).map((l) => l.text).join("\n")) }];
		});
	}
	const top = Math.min(...units.flatMap((u) => (u.kind === "section" ? headings(u.md).map((h) => h.level) : [])));
	return units.flatMap((u, i) => {
		const first = u.title ?? u.md.split("\n").find((l) => l.trim() && !l.startsWith("!["))?.replace(/^[#\-\s]+/, "") ?? "";
		const where = u.kind === "sheet" ? `${u.range ?? "empty"}${u.hidden ? " hidden" : ""}` : `${first}${u.hidden ? " (hidden)" : ""}`;
		const own: Entry = { level: 1, title: where, part: label(u), tokens: sizes[i] ?? 0 };
		if (u.kind !== "section" || maxLevel < 2 || !Number.isFinite(top)) return [own];
		const lines = u.md.split("\n");
		const heads = headings(u.md);
		// A section that opens with its own heading lists only the headings under it.
		const opener = heads[0]?.line === lines.findIndex((l) => l.trim()) ? heads[0] : undefined;
		let depth = 1;
		const subs = heads.flatMap((h, j) => {
			if (h === opener || (opener && h.level <= opener.level)) return [];
			// Skipped heading levels (an h2 straight to an h4) indent one step, not two.
			const level = Math.min(opener ? h.level - opener.level + 1 : h.level - top + 2, depth + 1);
			depth = level;
			if (level > maxLevel) return [];
			const end = heads.slice(j + 1).find((x) => x.level <= h.level)?.line ?? lines.length;
			return [{ level, title: h.title, tokens: tokens(lines.slice(h.line, end).join("\n")) }];
		});
		return [own, ...subs];
	});
}

const entryLine = (e: Entry): string => `${"  ".repeat(e.level - 1)}${e.part ? `${e.part} ` : ""}${short(e.title)} ~${fmtTokens(e.tokens)}`;

// Lists parts with their sizes so the model can pick what to read next, within the given budget.
function contents(doc: Doc, sizes: number[], budget: number): string[] {
	const kind = doc.units[0]?.kind;
	const entries = outline(doc, sizes, kind === "page" ? 2 : 1);
	if (!entries.length) return [];
	const all = entries.map(entryLine);
	let shown = Math.min(all.length, kind === "page" ? 60 : 80);
	const list = () => ["contents (--part):", ...all.slice(0, shown), ...(shown < all.length ? [`… ${all.length - shown} more: --contents`] : [])];
	while (shown > 1 && tokens(list().join("\n")) > budget) shown--;
	return list();
}

// The longest start of a line that fits the budget, ending at a word break when one is near.
function cutLine(line: string, budget: number): string {
	let lo = 0;
	let hi = line.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (tokens(`${line.slice(0, mid)}…\n`) <= budget) lo = mid;
		else hi = mid - 1;
	}
	if (!lo) return "";
	const space = line.lastIndexOf(" ", lo);
	return `${line.slice(0, space > lo - 40 && space > 0 ? space : lo)}…`;
}

// Cuts text to the budget at a line boundary. A line longer than the whole budget is cut inside, so it is not lost.
function cutLines(text: string, budget: number): { text: string; lastLine: string; partial: boolean } {
	const out: string[] = [];
	let used = 0;
	let partial = false;
	for (const line of text.split("\n")) {
		const t = tokens(`${line}\n`);
		if (used + t > budget) {
			if (t > budget) {
				const head = cutLine(line, budget - used);
				if (head) out.push(head);
				partial = true;
			}
			break;
		}
		used += t;
		out.push(line);
	}
	while (out.length && !out.at(-1)?.trim()) out.pop();
	// Close a code fence the cut left open, so the pointer after it is not read as code.
	if (out.filter((l) => l.startsWith("```")).length % 2) out.push("```");
	return { text: out.join("\n"), lastLine: partial ? "" : (out.at(-1) ?? ""), partial };
}

export function parsePart(spec: string, units: Unit[]): Unit[] {
	const s = spec.trim();
	// A sheet named like a number ("2024") is chosen by name before position.
	const named = units.filter((u) => u.kind === "sheet" && u.title?.toLowerCase() === s.toLowerCase());
	if (named.length) return named;
	if (/^\d+(-\d*)?(,\s*\d+(-\d*)?)*$/.test(s)) {
		const want = new Set<number>();
		for (const piece of s.split(",")) {
			const [a, b] = piece.split("-");
			const start = Number(a);
			const end = b === undefined ? start : b === "" ? units.length : Number(b);
			for (let n = start; n <= Math.min(end, units.length); n++) want.add(n);
		}
		const picked = units.filter((u) => want.has(u.n));
		if (!picked.length) throw new Error(`--part ${s} is out of range: the document has ${plural(units.length, units[0]?.kind ?? "part")}`);
		return picked;
	}
	const lower = s.toLowerCase();
	const exact = units.filter((u) => u.title?.toLowerCase() === lower);
	if (exact.length) return exact;
	const partial = units.filter((u) => u.title?.toLowerCase().includes(lower));
	if (partial.length === 1) return partial;
	const names = units.map((u) => u.title).filter(Boolean);
	throw new Error(`--part "${s}" matches ${partial.length ? "several parts" : "no part"}. Use a number${names.length ? ` or one of: ${names.slice(0, 30).join(", ")}` : ""}`);
}

const addr = (a: string) => {
	const m = /^([A-Z]+)(\d+)$/i.exec(a.trim());
	if (!m) throw new Error(`bad cell address ${a}`);
	return { c: colIndex(m[1] as string), r: Number(m[2]) };
};
function parseRange(range: string) {
	const [a, b] = range.split(":");
	const p = addr(a ?? "");
	const q = b ? addr(b) : p;
	return { c0: Math.min(p.c, q.c), c1: Math.max(p.c, q.c), r0: Math.min(p.r, q.r), r1: Math.max(p.r, q.r) };
}
const inRange = (ref: string, g: ReturnType<typeof parseRange>) => {
	const [a, b] = ref.split(":");
	const p = addr(a ?? "");
	const q = b ? addr(b) : p;
	return p.r <= g.r1 && q.r >= g.r0 && p.c <= g.c1 && q.c >= g.c0;
};

// Splits a sheet unit into its grid (header row of column letters, then numbered rows) and the notes after it.
function sheetParts(u: Unit) {
	const lines = u.md.split("\n");
	if (!lines[0]?.startsWith("\t")) return { cols: [] as number[], rows: [] as string[][], extra: lines };
	const cols = lines[0].split("\t").slice(1).map(colIndex);
	let i = 1;
	const rows: string[][] = [];
	for (; i < lines.length && /^\d+(\t|$)/.test(lines[i] as string); i++) rows.push((lines[i] as string).split("\t"));
	return { cols, rows, extra: lines.slice(i) };
}

export function sliceSheet(u: Unit, range: string): Unit {
	const g = parseRange(range);
	const { cols, rows, extra } = sheetParts(u);
	const keep = cols.map((c, i) => [c, i] as const).filter(([c]) => c >= g.c0 && c <= g.c1);
	const out = [["", ...keep.map(([c]) => colName(c))].join("\t")];
	for (const r of rows) {
		const n = Number(r[0]);
		if (n < g.r0 || n > g.r1) continue;
		const vals = keep.map(([, i]) => r[i + 1] ?? "");
		while (vals.length && vals.at(-1) === "") vals.pop();
		if (vals.length) out.push([r[0], ...vals].join("\t"));
	}
	const notes = extra.filter((l) => {
		const m = /^([A-Z]+\d+(?::[A-Z]+\d+)?) /.exec(l);
		return m ? inRange(m[1] as string, g) : !/^merged: /.test(l);
	});
	const merged = extra.find((l) => l.startsWith("merged: "));
	const mergedIn = merged?.slice(8).split(" ").filter((m) => inRange(m, g)) ?? [];
	if (mergedIn.length) notes.push(`merged: ${mergedIn.join(" ")}`);
	// Drop section labels that lost all their entries.
	const tidyNotes = notes.filter((l, i) => !/^[a-z ]+:$/.test(l) || (notes[i + 1] !== undefined && !/^[a-z ]+:/.test(notes[i + 1] as string)));
	const cells = out.slice(1).reduce((n, l) => n + l.split("\t").slice(1).filter(Boolean).length, 0);
	return { ...u, range: range.toUpperCase(), cells, md: [...out, ...tidyNotes].join("\n") };
}

export type View = { budget?: number; part?: string; range?: string; find?: string; contents?: boolean; name: string; fullPath: string; filesDir: string };

function findText(units: Unit[], needle: string, budget: number, fullPath: string): string {
	const q = needle.toLowerCase();
	const out: string[] = [];
	let used = 0;
	let hits = 0;
	let shown = 0;
	const clip = (line: string) => {
		if (line.length <= 200) return line;
		const at = Math.max(0, line.toLowerCase().indexOf(q) - 80);
		return `${at ? "…" : ""}${line.slice(at, at + 200)}…`;
	};
	for (const u of units) {
		const found: string[] = [];
		if (u.kind === "sheet") {
			const { cols, rows, extra } = sheetParts(u);
			for (const r of rows)
				r.slice(1).forEach((v, i) => {
					if (v.toLowerCase().includes(q)) found.push(`${colName(cols[i] ?? 0)}${r[0]}: ${clip(v)}`);
				});
			for (const l of extra) if (l.toLowerCase().includes(q)) found.push(clip(l));
		} else for (const l of u.md.split("\n")) if (l.toLowerCase().includes(q)) found.push(clip(l.trim()));
		if (!found.length) continue;
		hits += found.length;
		if (used > budget) continue;
		const head = u.kind === "sheet" ? `[sheet ${u.title}]` : `[${u.kind} ${u.n}]`;
		const take: string[] = [];
		for (const f of found) {
			if (used + tokens(f) > budget) break;
			used += tokens(f);
			take.push(f);
		}
		shown += take.length;
		if (take.length) out.push(head, ...take);
	}
	if (!hits) return `no match for "${needle}"`;
	if (shown < hits) out.push(`[${hits - shown} more matches: grep ${fullPath}]`);
	return out.join("\n");
}

export function render(doc: Doc, v: View): string {
	const budget = v.budget ?? DEFAULT_BUDGET;
	// The printed output ends with a newline, which counts too.
	const limit = budget - tokens("\n");
	const refs = /\]\((images|attachments)\/|\battachments\//;
	const filesLine = `files: ${v.filesDir}`;
	const withImages = (text: string) => (refs.test(text) ? `${filesLine}\n${text}` : text);
	// Room for the files line, reserved when the text holds file references.
	const reserve = (units: Unit[]) => (units.some((u) => refs.test(u.md)) ? tokens(`${filesLine}\n`) : 0);
	if (v.part || v.range || v.find) {
		// --range alone applies to the first sheet.
		let units = v.part ? parsePart(v.part, doc.units) : v.range && doc.units[0]?.kind === "sheet" ? [doc.units[0]] : doc.units;
		if (v.range) {
			if (units.some((u) => u.kind !== "sheet")) throw new Error("--range applies only to spreadsheet sheets");
			units = units.map((u) => sliceSheet(u, v.range as string));
		}
		if (v.find) {
			const found = findText(units, v.find, budget, v.fullPath);
			const opts = [v.part && "--part", v.range && "--range"].filter(Boolean);
			const scope = [v.part && `--part ${v.part}`, v.range && `--range ${v.range}`].filter(Boolean).join(" ");
			return opts.length && found.startsWith("no match") ? `${found} in ${scope}; drop ${opts.join(" and ")} to search the whole file` : withImages(found);
		}
		return withImages(fit(units, limit - reserve(units), { budget, fullPath: v.fullPath, full: false }));
	}
	const all = doc.units.map((u) => block(u));
	const sizes = all.map(tokens);
	const total = sizes.reduce((a, b) => a + b, 0);
	const kind = doc.units[0]?.kind ?? "section";
	const count = doc.units.length;
	const head = [[v.name, kind === "section" && count === 1 ? "" : plural(count, kind), `~${fmtTokens(total)} tokens`].filter(Boolean).join(" · "), ...doc.meta];
	if (v.contents) {
		// Drops the deepest outline level until the list fits, and cuts the list only when the top level alone is too long.
		const room = budget - tokens(head.join("\n")) - 10;
		let lines: string[] = [];
		for (let level = 3; level >= 1; level--) {
			let entries = outline(doc, sizes, level);
			if (!entries.length) entries = outline(doc, sizes, 1, true);
			lines = entries.map(entryLine);
			if (tokens(lines.join("\n")) <= room || level === 1) {
				const cut = cutLines(lines.join("\n"), room);
				const shown = cut.text ? cut.text.split("\n").length : 0;
				lines = shown < lines.length ? [...lines.slice(0, shown), `[${lines.length - shown} more entries: --budget ${budget * 2}]`] : lines;
				break;
			}
		}
		return [...head, "contents (--part):", ...lines].join("\n");
	}
	const sep = tokens("\n\n");
	const fitsWhole = total + sep * count + tokens(head.join("\n")) + reserve(doc.units) <= limit;
	// The contents list takes at most a third of the budget.
	let toc = fitsWhole || count < 2 ? [] : contents(doc, sizes, Math.floor(budget / 3));
	if (!fitsWhole && reserve(doc.units)) head.push(filesLine);
	let bodyBudget = limit - tokens(`${[...head, ...toc].join("\n")}\n\n`);
	// A small budget drops the contents list before the text; --contents still lists it.
	if (toc.length && bodyBudget < tokens(more(doc.units[0], doc.units.slice(1), { budget, fullPath: v.fullPath, full: true })) + 60) {
		toc = [];
		bodyBudget = limit - tokens(`${head.join("\n")}\n\n`);
	}
	const body = fitsWhole ? all.join(SEP) : fit(doc.units, bodyBudget, { budget, fullPath: v.fullPath, full: true });
	if (fitsWhole && refs.test(body)) head.push(filesLine);
	// The reserved files line goes when the printed text holds no file reference.
	const reserved = head.indexOf(filesLine);
	if (!fitsWhole && reserved >= 0 && !refs.test(body)) head.splice(reserved, 1);
	return `${[...head, ...toc].join("\n")}\n\n${body}`;
}

type Fit = { budget: number; fullPath: string; full: boolean };
const SEP = "\n\n";

// Prints whole units while they fit, the pointer line included, and stops before the first that does not.
// Only a unit that is first and alone too large is cut inside.
function fit(units: Unit[], room: number, f: Fit): string {
	const texts = units.map((u) => block(u));
	let n = 0;
	let used = 0;
	for (; n < units.length; n++) {
		const t = tokens(texts[n] as string) + (n ? tokens(SEP) : 0);
		if (used + t > room) break;
		used += t;
	}
	if (n === units.length) return !f.full && !n ? "(empty)" : texts.join(SEP);
	for (; n > 0; n--) {
		const out = [...texts.slice(0, n), more(undefined, units.slice(n), f)].join(SEP);
		if (tokens(out) <= room) return out;
	}
	// The first unit alone is over the budget: print what fits of it.
	const first = units[0] as Unit;
	const after = units.slice(1);
	let space = room - tokens(more(first, after, f, "1048576\t")) - tokens(SEP);
	for (let tries = 0; tries < 5; tries++) {
		const cut = cutLines(texts[0] as string, Math.max(0, space));
		const out = [cut.text, more(first, after, f, cut.lastLine)].filter(Boolean).join(SEP);
		const over = tokens(out) - room;
		if (over <= 0 || space <= 0) return out;
		space -= over;
	}
	return more(first, after, f);
}

const ranges = (ns: number[]): string => {
	const out: string[] = [];
	for (let i = 0; i < ns.length; ) {
		let j = i;
		while (j + 1 < ns.length && (ns[j + 1] as number) === (ns[j] as number) + 1) j++;
		out.push(i === j ? `${ns[i]}` : `${ns[i]}-${ns[j]}`);
		i = j + 1;
	}
	return out.join(",");
};

// The pointer to what was not printed. A unit cut inside is reached with a larger budget, or for a sheet
// with the rows after the cut; it is never pointed to with the call that was just made.
function more(cut: Unit | undefined, rest: Unit[], f: Fit, lastLine = ""): string {
	const hints: string[] = [];
	if (cut) {
		const row = cut.kind === "sheet" ? Number(/^(\d+)\t/.exec(lastLine)?.[1] ?? 0) : 0;
		const end = cut.range?.split(":")[1];
		const endRow = Number(/\d+$/.exec(end ?? "")?.[0] ?? 0);
		if (row && end && row < endRow) hints.push(`--part "${cut.title}" --range ${cut.range?.match(/^[A-Z]+/)?.[0]}${row + 1}:${end}`);
		else hints.push(`--budget ${f.budget * 2}`);
	}
	if (rest.length) {
		const first = rest[0] as Unit;
		hints.push(first.kind === "sheet" ? `--part "${first.title}"` : `--part ${ranges(rest.map((u) => u.n))}`);
	}
	hints.push("--find TEXT", `full text: ${f.fullPath}`);
	return `[more: ${hints.join(" | ")}]`;
}
