// The reader result every format produces, and the helpers readers share.
export type UnitKind = "page" | "slide" | "sheet" | "section";
export type Unit = {
	kind: UnitKind;
	n: number;
	title?: string;
	// Sheet units: used range and non-empty cell count.
	range?: string;
	cells?: number;
	hidden?: boolean;
	// Page text came from OCR.
	ocr?: boolean;
	// A sheet with repeated rows or cells keeps them as runs here and leaves md empty. The text it stands for is the
	// grid md would hold with every repeat written out.
	grid?: Grid;
	md: string;
};
// Zero-based. A row run is [first row, rows, cells] and a cell run [first column, columns, value], the value in TSV
// form. c0 to c1 are the columns the header line lists, and extra holds the lines after the grid.
export type CellRun = [c: number, span: number, v: string];
export type RowRun = [r: number, n: number, cells: CellRun[]];
export type Grid = { c0: number; c1: number; rows: RowRun[]; extra: string[] };
export type OutlineItem = { level: number; title: string; page: number };
export type Doc = {
	units: Unit[];
	// Document-level lines shown once in the header: warnings start with "!".
	meta: string[];
	outline?: OutlineItem[];
	// Saved files by relative path; a bare name goes under images/.
	files: Map<string, Uint8Array>;
};

export const newDoc = (): Doc => ({ units: [], meta: [], files: new Map() });

// Splits flowing Markdown into sections at the shallowest heading level that occurs at least twice.
export function sections(md: string): Unit[] {
	const lines = md.split("\n");
	const levels: number[] = [];
	let fence = false;
	for (const line of lines) {
		if (line.startsWith("```")) fence = !fence;
		const m = !fence && /^(#{1,6}) /.exec(line);
		if (m) levels.push((m[1] as string).length);
	}
	const counts = new Map<number, number>();
	for (const l of levels) counts.set(l, (counts.get(l) ?? 0) + 1);
	const split = [...counts.keys()].sort().find((l) => (counts.get(l) ?? 0) >= 2) ?? 0;
	const units: Unit[] = [];
	let cur: string[] = [];
	let title: string | undefined;
	const flush = () => {
		const body = cur.join("\n").trim();
		if (body) units.push({ kind: "section", n: units.length + 1, title, md: body });
		cur = [];
	};
	fence = false;
	for (const line of lines) {
		if (line.startsWith("```")) fence = !fence;
		const m = !fence && split ? /^(#{1,6}) (.*)/.exec(line) : null;
		if (m && (m[1] as string).length <= split) {
			flush();
			title = (m[2] as string).trim();
		}
		cur.push(line);
	}
	flush();
	return units.length ? units : [{ kind: "section", n: 1, md: "" }];
}

const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, "<br>").trim();
export function mdTable(rows: string[][]): string {
	let width = 0;
	for (const r of rows) width = Math.max(width, r.length);
	if (!width) return "";
	const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => cell(r[i] ?? "")).join(" | ")} |`;
	return [line(rows[0] ?? []), `|${"---|".repeat(width)}`, ...rows.slice(1).map(line)].join("\n");
}

// Rounds binary float noise such as 0.30000000000000004.
export const tidy = (v: string): string => (/^-?\d*\.\d{15,}/.test(v) ? String(Number(Number(v).toPrecision(15))) : v);
export const tsvCell = (s: string): string => s.replace(/\t/g, " ").replace(/\r?\n/g, "\\n");
export const VIEWABLE = /\.(png|jpe?g|gif|webp)$/i;
