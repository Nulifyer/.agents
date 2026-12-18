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

export class Sheet {
	private grid = new Map<number, Map<number, string>>();
	private formulas: { r: number; c: number; f: string; key: string }[] = [];
	private minC = Number.POSITIVE_INFINITY;
	private maxC = -1;
	private count = 0;

	// Rows and columns are zero-based.
	set(r: number, c: number, value: string): void {
		if (value === "") return;
		this.count++;
		const line = this.grid.get(r) ?? new Map<number, string>();
		this.grid.set(r, line);
		line.set(c, tsvCell(value));
		this.minC = Math.min(this.minC, c);
		this.maxC = Math.max(this.maxC, c);
	}

	formula(r: number, c: number, f: string): void {
		if (f) this.formulas.push({ r, c, f, key: relative(f, r, c) });
	}

	// Fills the unit's grid, range and cell count; extra lines (comments, merges, charts) follow the formulas.
	finish(unit: Unit, extra: string[] = []): void {
		const rows = [...this.grid.keys()].sort((a, b) => a - b);
		const lines: string[] = [];
		const { minC, maxC } = this;
		if (rows.length) {
			unit.range = `${colName(minC)}${(rows[0] as number) + 1}:${colName(maxC)}${(rows.at(-1) as number) + 1}`;
			lines.push(["", ...Array.from({ length: maxC - minC + 1 }, (_, i) => colName(minC + i))].join("\t"));
			for (const r of rows) {
				const cells = this.grid.get(r) ?? new Map<number, string>();
				const vals = Array.from({ length: maxC - minC + 1 }, (_, i) => cells.get(minC + i) ?? "");
				while (vals.length && vals.at(-1) === "") vals.pop();
				lines.push([String(r + 1), ...vals].join("\t"));
			}
		}
		unit.cells = this.count;
		// Group formulas filled down a column, then runs of the same shape across columns.
		const formulas = this.formulas.sort((a, b) => a.c - b.c || a.r - b.r);
		const runs: { c0: number; c1: number; r0: number; r1: number; f: string; key: string }[] = [];
		for (const f of formulas) {
			const last = runs.at(-1);
			if (last && last.c0 === f.c && last.key === f.key && last.r1 === f.r - 1) last.r1 = f.r;
			else runs.push({ c0: f.c, c1: f.c, r0: f.r, r1: f.r, f: f.f, key: f.key });
		}
		const merged: typeof runs = [];
		for (const run of runs.sort((a, b) => a.r0 - b.r0 || a.r1 - b.r1 || a.c0 - b.c0)) {
			const prev = merged.at(-1);
			if (prev && prev.r0 === run.r0 && prev.r1 === run.r1 && prev.key === run.key && prev.c1 === run.c0 - 1) prev.c1 = run.c0;
			else merged.push({ ...run });
		}
		merged.sort((a, b) => a.r0 - b.r0 || a.c0 - b.c0);
		const at = (c: number, r: number) => `${colName(c)}${r + 1}`;
		const flines = merged.map((m) => `${at(m.c0, m.r0)}${m.c1 !== m.c0 || m.r1 !== m.r0 ? `:${at(m.c1, m.r1)}` : ""} =${m.f}`);
		unit.md = [...lines, ...(flines.length ? ["formulas:", ...flines] : []), ...extra].filter(Boolean).join("\n");
	}
}
