// A sheet's text without building it. Repeated rows and cells stay runs, and their tokens, length, cut point and
// matches are worked out by arithmetic, so the work follows what is printed or searched, not the expanded size.
// The text is exactly the TSV grid a sheet prints: a header of column letters, numbered rows, then extra lines.
import { TOKEN_FEATURES, TOKEN_WEIGHTS, tokenFeatures } from "../../../../lib/tokens.ts";
import type { CellRun, Grid, RowRun } from "./doc.ts";
import { colIndex, colName } from "./sheet.ts";

const W = TOKEN_FEATURES.map((k) => TOKEN_WEIGHTS[k]);
type F = number[];
const zero = (): F => W.map(() => 0);
const add = (a: F, b: F, k = 1): F => {
	for (let i = 0; i < a.length; i++) a[i] = (a[i] as number) + (b[i] as number) * k;
	return a;
};
// The same sum and rounding estimateTokens does, so a text measured in pieces gets the number the whole text would.
export const weigh = (f: F): number => {
	let t = 0;
	for (let i = 0; i < f.length; i++) t += (f[i] as number) * (W[i] as number);
	return Math.ceil(t);
};
// What s adds after ctx. The estimator looks only at the character before, and every piece here starts with a tab
// or a line, so a short ctx stands in for everything before it.
const contrib = (ctx: string, s: string): F => {
	const a = tokenFeatures(ctx + s);
	const b = tokenFeatures(ctx);
	return a.map((x, i) => x - (b[i] as number));
};
const LINE = "x\n";
const ELLIPSIS = tokenFeatures("…\n");

// A piece of a line: s written k times, or the header's column letters a to b, each a tab and a name.
type Seg = { s: string; k: number } | { a: number; b: number };
type Line = { label?: number; segs: Seg[] } | { text: string };
// n lines. A labelled run numbers its lines label, label + 1, and so on.
type Run = { n: number; line: Line };

// Columns whose names have L letters: from first(L) to first(L + 1) - 1.
const firstCol = (L: number) => {
	let c = 0;
	for (let i = 1; i < L; i++) c += 26 ** i;
	return c;
};
function* colBands(a: number, b: number): Generator<{ L: number; from: number; to: number }> {
	for (let L = 1; firstCol(L) <= b; L++) {
		const from = Math.max(a, firstCol(L));
		const to = Math.min(b, firstCol(L + 1) - 1);
		if (from <= to) yield { L, from, to };
	}
}
// Row numbers with D digits.
function* digitBands(from: number, n: number): Generator<{ D: number; from: number; count: number }> {
	const to = from + n - 1;
	for (let D = String(from).length; 10 ** (D - 1) <= to; D++) {
		const lo = Math.max(from, 10 ** (D - 1));
		const hi = Math.min(to, 10 ** D - 1);
		if (lo <= hi) yield { D, from: lo, count: hi - lo + 1 };
	}
}

const segLength = (g: Seg): number => {
	if ("s" in g) return g.s.length * g.k;
	let n = 0;
	for (const band of colBands(g.a, g.b)) n += (band.to - band.from + 1) * (band.L + 1);
	return n;
};
const segText = (g: Seg): string => ("s" in g ? g.s.repeat(g.k) : Array.from({ length: g.b - g.a + 1 }, (_, i) => `\t${colName(g.a + i)}`).join(""));
// The text the segment ends with, which is all the context the next piece needs.
const segTail = (g: Seg): string => ("s" in g ? g.s : `\t${colName(g.b)}`);

// Features of the first m characters of g after ctx (all of it when m is undefined).
function segFeatures(g: Seg, ctx: string, m?: number): F {
	if ("s" in g) {
		const len = g.s.length;
		const want = m ?? len * g.k;
		const q = Math.floor(want / len);
		const rem = want - q * len;
		const out = zero();
		if (q >= 1) {
			add(out, contrib(ctx, g.s));
			if (q > 1) add(out, contrib(g.s, g.s), q - 1);
		}
		if (rem) add(out, contrib(q >= 1 ? g.s : ctx, g.s.slice(0, rem)));
		return out;
	}
	const out = zero();
	let left = m ?? Number.POSITIVE_INFINITY;
	for (const band of colBands(g.a, g.b)) {
		const width = band.L + 1;
		const cols = band.to - band.from + 1;
		const whole = Math.min(cols, Math.floor(left / width));
		add(out, contrib("x", `\t${colName(band.from)}`), whole);
		left -= whole * width;
		if (whole < cols) {
			if (left > 0) add(out, contrib("x", `\t${colName(band.from + whole)}`.slice(0, left)));
			break;
		}
	}
	return out;
}
function segPrefix(g: Seg, m: number): string {
	if ("s" in g) return g.s.repeat(Math.floor(m / g.s.length)) + g.s.slice(0, m % g.s.length);
	let out = "";
	for (let c = g.a; c <= g.b && out.length < m; c++) out += `\t${colName(c)}`;
	return out.slice(0, m);
}

// A line's features after a line break, without the break after it, and its last text for the context of that break.
function lineFeatures(line: Line, label?: number): { f: F; tail: string } {
	if ("text" in line) return { f: contrib(LINE, line.text), tail: LINE + line.text };
	const f = zero();
	let tail = LINE;
	if (label !== undefined) {
		tail = String(label);
		add(f, tokenFeatures(tail));
	}
	for (const g of line.segs) {
		add(f, segFeatures(g, tail));
		tail = segTail(g);
	}
	return { f, tail };
}
const lineText = (line: Line, label?: number): string => ("text" in line ? line.text : `${label ?? ""}${line.segs.map(segText).join("")}`);
const lineLength = (line: Line, label?: number): number => ("text" in line ? line.text.length : String(label ?? "").length + line.segs.reduce((n, g) => n + segLength(g), 0));

// The row's segments: a tab per empty cell between runs, then each run's tab and value as often as it repeats.
function body(cells: CellRun[], c0: number): Seg[] {
	const segs: Seg[] = [];
	let end = c0 - 1;
	for (const [c, span, v] of cells) {
		if (c > end + 1) segs.push({ s: "\t", k: c - end - 1 });
		segs.push({ s: `\t${v}`, k: span });
		end = c + span - 1;
	}
	return segs;
}

// The lines of a grid. A header with no columns, left by a --range outside the sheet, is an empty line, written only
// when lines follow it.
function runs(grid: Grid): Run[] {
	const out: Run[] = [];
	const extra = grid.extra.flatMap((l) => l.split("\n"));
	if (grid.c1 >= grid.c0) out.push({ n: 1, line: { segs: [{ a: grid.c0, b: grid.c1 }] } });
	else if (grid.rows.length || extra.length) out.push({ n: 1, line: { segs: [] } });
	for (const [r, n, cells] of grid.rows) out.push({ n, line: { label: r + 1, segs: body(cells, grid.c0) } });
	for (const text of extra) out.push({ n: 1, line: { text } });
	return out;
}

// Each line of a run, grouped where the lines cost the same: a labelled run splits where its row numbers grow a digit.
function* groups(run: Run): Generator<{ label?: number; count: number }> {
	if ("text" in run.line || run.line.label === undefined) {
		yield { count: run.n };
		return;
	}
	for (const band of digitBands(run.line.label, run.n)) yield { label: band.from, count: band.count };
}

export type Cut = { text: string; lastLine: string; partial: boolean };

// The text of one sheet unit: its marker line, then the grid.
export class GridText {
	private lines: Run[];
	private grid: Grid;
	private total?: number;
	constructor(marker: string, grid: Grid) {
		this.grid = grid;
		this.lines = runs(grid);
		if (marker) this.lines.unshift({ n: 1, line: { text: marker } });
	}

	// Tokens of the whole text, as estimateTokens counts them.
	tokens(): number {
		if (this.total !== undefined) return this.total;
		const f = zero();
		const lastRun = this.lines.length - 1;
		this.lines.forEach((run, i) => {
			for (const g of groups(run)) {
				const { f: lf, tail } = lineFeatures(run.line, g.label);
				const nl = contrib(tail, "\n");
				add(f, lf, g.count);
				add(f, nl, g.count);
			}
			// The last line has no break after it.
			if (i === lastRun) {
				const lastLabel = "text" in run.line || run.line.label === undefined ? undefined : run.line.label + run.n - 1;
				add(f, contrib(lineFeatures(run.line, lastLabel).tail, "\n"), -1);
			}
		});
		// The first line starts the text, not a line: it adds a break's worth only when it is a break itself.
		const first = this.lines[0];
		if (first && "text" in first.line) add(add(f, contrib(LINE, first.line.text), -1), tokenFeatures(first.line.text));
		this.total = weigh(f);
		return this.total;
	}

	length(): number {
		let n = Math.max(0, this.lines.reduce((s, run) => s + run.n, 0) - 1);
		for (const run of this.lines) for (const g of groups(run)) n += lineLength(run.line, g.label) * g.count;
		return n;
	}

	toString(): string {
		const out: string[] = [];
		for (const run of this.lines) for (const g of groups(run)) for (let i = 0; i < g.count; i++) out.push(lineText(run.line, g.label === undefined ? undefined : g.label + i));
		return out.join("\n");
	}

	// The lines that fit the budget, as cutLines takes them, and the start of the first line that does not when that
	// line alone is over the whole budget.
	cut(budget: number): Cut {
		const out: string[] = [];
		let used = 0;
		let partial = false;
		outer: for (const run of this.lines) {
			for (const g of groups(run)) {
				const t = lineTokens(run.line, g.label);
				const fits = t ? Math.min(g.count, Math.floor((budget - used) / t)) : g.count;
				for (let i = 0; i < Math.max(0, fits); i++) out.push(lineText(run.line, g.label === undefined ? undefined : g.label + i));
				used += Math.max(0, fits) * t;
				if (fits < g.count) {
					if (t > budget) {
						const head = cutLine(run.line, g.label === undefined ? undefined : g.label + Math.max(0, fits), budget - used);
						if (head) out.push(head);
						partial = true;
					}
					break outer;
				}
			}
		}
		while (out.length && !out.at(-1)?.trim()) out.pop();
		if (out.filter((l) => l.startsWith("```")).length % 2) out.push("```");
		return { text: out.join("\n"), lastLine: partial ? "" : (out.at(-1) ?? ""), partial };
	}

	// Whether any value or extra line matches, as a test of the whole text would. No match spans a tab or a line.
	test(re: RegExp): boolean {
		return this.grid.rows.some(([, , cells]) => cells.some(([, , v]) => re.test(v))) || this.grid.extra.some((l) => re.test(l));
	}
}

// tokens(`${line}\n`) for a line on its own.
function lineTokens(line: Line, label?: number): number {
	if ("text" in line) return weigh(tokenFeatures(`${line.text}\n`));
	if (label === undefined && !line.segs.length) return weigh(tokenFeatures("\n"));
	const { f, tail } = lineFeatures(line, label);
	return weigh(add(f, contrib(tail, "\n")));
}

// cutLine for a line that may be too long to build: the longest start that fits with "…", ending at a word break
// when one is near.
function cutLine(line: Line, label: number | undefined, budget: number): string {
	const len = lineLength(line, label);
	const prefixTokens = (m: number): number => {
		if ("text" in line) return weigh(add(tokenFeatures(line.text.slice(0, m)), ELLIPSIS));
		const f = zero();
		let left = m;
		let tail = LINE;
		if (label !== undefined) {
			const s = String(label);
			add(f, tokenFeatures(s.slice(0, left)));
			left -= Math.min(left, s.length);
			tail = s;
		}
		for (const g of line.segs) {
			if (left <= 0) break;
			const gl = segLength(g);
			add(f, segFeatures(g, tail, Math.min(left, gl)));
			left -= Math.min(left, gl);
			tail = segTail(g);
		}
		return weigh(add(f, ELLIPSIS));
	};
	let lo = 0;
	let hi = len;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (prefixTokens(mid) <= budget) lo = mid;
		else hi = mid - 1;
	}
	if (!lo) return "";
	const head = prefix(line, label, Math.min(len, lo + 1));
	const space = head.lastIndexOf(" ", lo);
	return `${head.slice(0, space > lo - 40 && space > 0 ? space : lo)}…`;
}

function prefix(line: Line, label: number | undefined, m: number): string {
	if ("text" in line) return line.text.slice(0, m);
	let out = String(label ?? "").slice(0, m);
	for (const g of line.segs) {
		if (out.length >= m) break;
		out += segPrefix(g, Math.min(m - out.length, segLength(g)));
	}
	return out;
}

// The grid a sheet unit's md holds, for sheets read without runs: the header gives the columns, each numbered row its
// cells, and the lines after the rows are extra. undefined when md has no header.
export function parseGrid(md: string): Grid | undefined {
	const lines = md.split("\n");
	if (!lines[0]?.startsWith("\t")) return undefined;
	const names = lines[0].split("\t").slice(1);
	const c0 = colIndex(names[0] ?? "A");
	const rows: RowRun[] = [];
	let i = 1;
	for (; i < lines.length && /^\d+(\t|$)/.test(lines[i] as string); i++) {
		const [label, ...vals] = (lines[i] as string).split("\t");
		const cells: CellRun[] = [];
		vals.forEach((v, j) => {
			if (v) cells.push([c0 + j, 1, v]);
		});
		rows.push([Number(label) - 1, 1, cells]);
	}
	return { c0, c1: c0 + names.length - 1, rows, extra: lines.slice(i) };
}

// Every cell of a row as runs, the empty ones between values included, from the header's first column to the last value.
function rowCells(cells: CellRun[], c0: number): CellRun[] {
	const out: CellRun[] = [];
	let end = c0 - 1;
	for (const cell of cells) {
		if (cell[0] > end + 1) out.push([end + 1, cell[0] - end - 1, ""]);
		out.push(cell);
		end = cell[0] + cell[1] - 1;
	}
	return out;
}

// Cells whose value contains q (already lower case), as "B7: value" lines in reading order, and how many there are.
export function findCells(grid: Grid, q: string, show: (v: string) => string): { hits: number; lines: Iterable<string> } {
	const memo = new Map<string, boolean>();
	const match = (v: string) => {
		let m = memo.get(v);
		if (m === undefined) {
			m = v.toLowerCase().includes(q);
			memo.set(v, m);
		}
		return m;
	};
	const found: { r: number; n: number; cells: CellRun[] }[] = [];
	let hits = 0;
	for (const [r, n, cells] of grid.rows) {
		const hit = rowCells(cells, grid.c0).filter(([, , v]) => match(v));
		if (!hit.length) continue;
		found.push({ r, n, cells: hit });
		hits += n * hit.reduce((s, [, span]) => s + span, 0);
	}
	const extra = grid.extra.flatMap((l) => l.split("\n")).filter((l) => l.toLowerCase().includes(q));
	hits += extra.length;
	function* lines(): Generator<string> {
		for (const { r, n, cells } of found)
			for (let i = 0; i < n; i++) for (const [c, span, v] of cells) for (let j = 0; j < span; j++) yield `${colName(c + j)}${r + i + 1}: ${show(v)}`;
		for (const l of extra) yield show(l);
	}
	return { hits, lines: { [Symbol.iterator]: lines } };
}

// The part of a grid inside a range (zero-based, inclusive), with the cells it holds.
export function sliceGrid(grid: Grid, g: { c0: number; c1: number; r0: number; r1: number }, extra: string[]): { grid: Grid; cells: number } {
	const c0 = Math.max(grid.c0, g.c0);
	const c1 = Math.min(grid.c1, g.c1);
	const rows: RowRun[] = [];
	let count = 0;
	for (const [r, n, cells] of grid.rows) {
		const from = Math.max(r, g.r0);
		const to = Math.min(r + n - 1, g.r1);
		if (from > to) continue;
		const kept: CellRun[] = [];
		for (const [c, span, v] of cells) {
			const a = Math.max(c, c0);
			const b = Math.min(c + span - 1, c1);
			if (a <= b) kept.push([a, b - a + 1, v]);
		}
		if (!kept.length) continue;
		rows.push([from, to - from + 1, kept]);
		count += (to - from + 1) * kept.reduce((s, [, span]) => s + span, 0);
	}
	return { grid: { c0, c1, rows, extra }, cells: count };
}

// The grid written with each run once, by range: what the full text file holds for a sheet too large to write out.
export function runLines(grid: Grid): string[] {
	const at = (c: number, r: number) => `${colName(c)}${r + 1}`;
	const cells = grid.rows.flatMap(([r, n, cs]) => cs.map(([c, span, v]) => `${at(c, r)}${n > 1 || span > 1 ? `:${at(c + span - 1, r + n - 1)}` : ""}\t${v}`));
	return [...(cells.length ? ["cells by range:", ...cells] : []), ...grid.extra];
}
