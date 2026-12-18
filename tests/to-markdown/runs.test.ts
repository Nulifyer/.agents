import { describe, expect, test } from "bun:test";
import { newDoc, type Doc } from "../../skills/to-markdown/scripts/lib/doc.ts";
import { fullText, render } from "../../skills/to-markdown/scripts/lib/output.ts";
import { colName, Sheet } from "../../skills/to-markdown/scripts/lib/sheet.ts";

// A small seeded generator, so a failure repeats.
function rng(seed: number) {
	let s = seed;
	return (n: number) => {
		s = (s * 1103515245 + 12345) % 2147483648;
		return s % n;
	};
}

const VALUES = ["x", "alpha beta", "42", "3.5", "Zürich", "a,b;c", "─", "💡 idea", "CamelCaseWordsHere", "  lead", "anton", "end."];
type Block = { r: number; n: number; c: number; s: number; v: string; f?: string };

// The same sheets two ways: as runs, and with every repeat written out cell by cell.
function docs(seed: number): { runs: Doc; flat: Doc } {
	const rand = rng(seed);
	const runs = newDoc();
	const flat = newDoc();
	for (let k = 0; k < 1 + rand(3); k++) {
		const blocks: Block[] = [];
		let r = rand(3);
		for (let i = 0; i < 2 + rand(6); i++) {
			const n = [1, 1, 2, 3, 15, 120][rand(6)] as number;
			let c = rand(3);
			for (let j = 0; j < 1 + rand(4); j++) {
				const s = [1, 1, 2, 5, 30, 400][rand(6)] as number;
				const v = VALUES[rand(VALUES.length)] as string;
				// A repeated formula has the same text in every cell, absolute along the axes it repeats on.
				blocks.push({ r, n, c, s, v, f: rand(4) === 0 ? `${s > 1 ? "$" : ""}${colName(c + 1)}${n > 1 ? "$" : ""}${r + 1}*2+$A$1+${s > 1 ? "$" : ""}B${n > 1 ? "$" : ""}${r + 1}` : undefined });
				c += s + rand(3);
			}
			r += n + rand(3);
		}
		const a = new Sheet();
		const b = new Sheet();
		for (const x of blocks) {
			a.set(x.r, x.c, x.v, x.n, x.s);
			if (x.f) a.formula(x.r, x.c, x.f, x.n, x.s);
			for (let i = 0; i < x.n; i++)
				for (let j = 0; j < x.s; j++) {
					b.set(x.r + i, x.c + j, x.v);
					if (x.f) b.formula(x.r + i, x.c + j, x.f);
				}
		}
		const extra = rand(2) ? ["comments:", `${colName(blocks[0]?.c ?? 0)}${(blocks[0]?.r ?? 0) + 1} Bo: see anton`] : [];
		for (const [doc, sheet] of [[runs, a], [flat, b]] as const) {
			const unit = { kind: "sheet" as const, n: k + 1, title: `S${k + 1}`, md: "" };
			sheet.finish(unit, extra);
			doc.units.push(unit);
		}
	}
	return { runs, flat };
}

describe("a sheet kept as runs prints what the written-out sheet prints", () => {
	test("every view, over many generated sheets", () => {
		const view = { name: "t.ods", fullPath: "/c/document.md", filesDir: "/c" };
		let compared = 0;
		for (let seed = 1; seed <= 60; seed++) {
			const { runs, flat } = docs(seed);
			expect(runs.units.some((u) => u.grid)).toBe(true);
			expect(flat.units.some((u) => u.grid)).toBe(false);
			expect(runs.units.map((u) => [u.range, u.cells])).toEqual(flat.units.map((u) => [u.range, u.cells]));
			expect(fullText(runs)).toBe(fullText(flat));
			const rand = rng(seed * 7);
			const views = [
				{},
				{ contents: true },
				...[200, 350, 700, 1500, 6000].map((budget) => ({ budget })),
				...runs.units.map((u) => ({ part: u.title, budget: 300 + rand(900) })),
				...Array.from({ length: 4 }, () => {
					const c = rand(40);
					const r = 1 + rand(150);
					return { range: `${colName(c)}${r}:${colName(c + rand(20))}${r + rand(200)}`, budget: 200 + rand(800) };
				}),
				{ range: "ZZ900:ZZ901" },
				...["anton", "x", "a", "2", "─", "zz", "S1"].map((find) => ({ find, budget: 200 + rand(600) })),
				{ part: "S1", find: "alpha" },
			];
			for (const v of views) {
				const one = (doc: Doc) => {
					try {
						return render(doc, { ...view, ...v });
					} catch (error) {
						return `error: ${(error as Error).message}`;
					}
				};
				expect(one(runs)).toBe(one(flat));
				compared++;
			}
		}
		expect(compared).toBeGreaterThan(1000);
	});
});
