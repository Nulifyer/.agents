// The sheet form shared by XLSX, ODS and XLS: a TSV grid addressed by column letters and row numbers,
// then formulas grouped by fill range.
import { tsvCell, type Unit } from "./doc.ts";

export const colName = (n: number): string => {
	let s = "";
	for (let i = n + 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
	return s;
};
export const colIndex = (s: string): number => [...s.toUpperCase()].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
const REF = /(?<![A-Za-z_\d$."'!])(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\d(A-Za-z_])/g;
export const shiftFormula = (f: string, dr: number, dc: number): string =>
	f.replace(REF, (_m, ca: string, c: string, ra: string, r: string) => `${ca}${ca ? c : colName(colIndex(c) + dc)}${ra}${ra ? r : Number(r) + dr}`);
// The same formula filled across cells has the same relative form.
const relative = (f: string, row: number, col: number) =>
	f.replace(REF, (_m, ca: string, c: string, ra: string, r: string) => `${ca ? c : `C[${colIndex(c) - col}]`}${ra ? r : `R[${Number(r) - 1 - row}]`}`);

// A serial outside the dates Excel can show (before 1900, after 9999) prints as the raw number.
export function serialDate(v: number, d1904 = false): string {
	const date = new Date(Math.round((v + (d1904 ? 1462 : 0) - 25569) * 86400000));
	if (!(v >= 0) || Number.isNaN(date.getTime()) || date.getUTCFullYear() > 9999) return String(v);
	const iso = date.toISOString();
	return Number.isInteger(v) ? iso.slice(0, 10) : v < 1 ? iso.slice(11, 19) : iso.slice(0, 19).replace("T", " ");
}

type Rect = { r: number; n: number; c: number; s: number; f: string; key: string };
// A run of formula cells down one or more columns: columns a to b, rows r0 to r1, with the same relative form.
// src is the block that starts it. A block's formula has the same text in every cell, so src.f is the text at the top left.
type Fill = { a: number; b: number; r0: number; r1: number; key: string; src: Rect };

export class Sheet {
	private grid = new Map<number, { n: number; cells: Map<number, [number, string]> }>();
	private formulas: Rect[] = [];
	private minC = Number.POSITIVE_INFINITY;
	private maxC = -1;
	private count = 0;
	private runs = false;

	// Rows and columns are zero-based. rows and cols repeat the value down and across, as ODS repeats do.
	set(r: number, c: number, value: string, rows = 1, cols = 1): void {
		if (value === "") return;
		this.count += rows * cols;
		if (rows > 1 || cols > 1) this.runs = true;
		let line = this.grid.get(r);
		if (!line) {
			line = { n: rows, cells: new Map() };
			this.grid.set(r, line);
		}
		line.cells.set(c, [cols, tsvCell(value)]);
		this.minC = Math.min(this.minC, c);
		this.maxC = Math.max(this.maxC, c + cols - 1);
	}

	// f is the formula at r, c. A block of rows by cols holds f in every cell, so its references must already be absolute
	// along the axes it repeats on (as the ODS reader makes them): then the block is one fill of the same relative form.
	formula(r: number, c: number, f: string, rows = 1, cols = 1): void {
		if (f) this.formulas.push({ r, n: rows, c, s: cols, f, key: relative(f, r, c) });
	}

	// Fills the unit's grid, range and cell count; extra lines (comments, merges, charts) follow the formulas.
	finish(unit: Unit, extra: string[] = []): void {
		const rows = [...this.grid.keys()].sort((a, b) => a - b);
		const { minC, maxC } = this;
		unit.cells = this.count;
		const flines = this.formulaLines();
		const notes = [...(flines.length ? ["formulas:", ...flines] : []), ...extra].filter(Boolean);
		const lines: string[] = [];
		if (rows.length) {
			const last = rows.at(-1) as number;
			unit.range = `${colName(minC)}${(rows[0] as number) + 1}:${colName(maxC)}${last + (this.grid.get(last)?.n ?? 1)}`;
			if (this.runs) {
				unit.grid = {
					c0: minC,
					c1: maxC,
					rows: rows.map((r) => {
						const line = this.grid.get(r) ?? { n: 1, cells: new Map() };
						return [r, line.n, [...line.cells].sort((a, b) => a[0] - b[0]).map(([c, [span, v]]) => [c, span, v])];
					}),
					extra: notes,
				};
				unit.md = "";
				return;
			}
			lines.push(["", ...Array.from({ length: maxC - minC + 1 }, (_, i) => colName(minC + i))].join("\t"));
			for (const r of rows) {
				const cells = this.grid.get(r)?.cells ?? new Map<number, [number, string]>();
				const vals = Array.from({ length: maxC - minC + 1 }, (_, i) => cells.get(minC + i)?.[1] ?? "");
				while (vals.length && vals.at(-1) === "") vals.pop();
				lines.push([String(r + 1), ...vals].join("\t"));
			}
		}
		unit.md = [...lines, ...notes].join("\n");
	}

	// Formulas filled down a column are grouped, then runs of the same shape across columns. The blocks are swept in
	// row order with the open runs kept as column intervals, so a repeated block costs one step, not one per cell.
	private formulaLines(): string[] {
		const rects = this.formulas.sort((x, y) => x.r - y.r || x.c - y.c);
		let open: Fill[] = [];
		const done: Fill[] = [];
		for (const q of rects) {
			const e = q.c + q.s - 1;
			const fresh = (a: number, b: number): Fill => ({ a, b, r0: q.r, r1: q.r + q.n - 1, key: q.key, src: q });
			let lo = 0;
			let hi = open.length;
			while (lo < hi) {
				const mid = (lo + hi) >> 1;
				if ((open[mid] as Fill).b < q.c) lo = mid + 1;
				else hi = mid;
			}
			let end = lo;
			while (end < open.length && (open[end] as Fill).a <= e) end++;
			const out: Fill[] = [];
			let col = q.c;
			let tail: Fill | undefined;
			for (let i = lo; i < end; i++) {
				const p = open[i] as Fill;
				if (p.a < q.c) out.push({ ...p, b: q.c - 1 });
				const a = Math.max(p.a, q.c);
				const b = Math.min(p.b, e);
				if (a > col) out.push(fresh(col, a - 1));
				if (p.key === q.key && p.r1 === q.r - 1) out.push({ ...p, a, b, r1: q.r + q.n - 1 });
				else {
					done.push({ ...p, a, b });
					out.push(fresh(a, b));
				}
				col = b + 1;
				if (p.b > e) tail = { ...p, a: e + 1 };
			}
			if (col <= e) out.push(fresh(col, e));
			if (tail) out.push(tail);
			open = [...open.slice(0, lo), ...out, ...open.slice(end)];
		}
		done.push(...open);
		const merged: Fill[] = [];
		for (const run of done.sort((x, y) => x.r0 - y.r0 || x.r1 - y.r1 || x.a - y.a)) {
			const prev = merged.at(-1);
			if (prev && prev.r0 === run.r0 && prev.r1 === run.r1 && prev.key === run.key && prev.b === run.a - 1) prev.b = run.b;
			else merged.push({ ...run });
		}
		merged.sort((x, y) => x.r0 - y.r0 || x.a - y.a);
		const at = (c: number, r: number) => `${colName(c)}${r + 1}`;
		return merged.map((m) => {
			const f = m.src.f;
			return `${at(m.a, m.r0)}${m.b !== m.a || m.r1 !== m.r0 ? `:${at(m.b, m.r1)}` : ""} =${f}`;
		});
	}
}
