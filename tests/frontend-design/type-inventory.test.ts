import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(
	join(import.meta.dir, "../../skills/frontend-design/scripts/type-inventory.mjs"),
	"utf8",
);

type Style = {
	fontSize: string;
	fontWeight?: string;
	lineHeight?: string;
	fontFamily?: string;
	textTransform?: string;
	visibility?: string;
	opacity?: string;
	position?: string;
};

type FakeElement = {
	tagName: string;
	id: string;
	className: string;
	childNodes: Array<{ nodeType: number; nodeValue: string }>;
	style: Required<Style>;
	shadowRoot?: FakeRoot;
	type?: string;
	value?: string;
	placeholder?: string;
	isContentEditable?: boolean;
	checkVisibility?: (options?: Record<string, boolean>) => boolean;
	getClientRects: () => Array<{
		width: number;
		height: number;
		right?: number;
		bottom?: number;
	}>;
	getScreenCTM?: () => { a: number; b: number; c: number; d: number };
};

type FakeRoot = { querySelectorAll: (selector: string) => FakeElement[] };

type Report = {
	viewport: string;
	truncated: boolean;
	textElements: number;
	distinctSizes: number;
	sizes: Array<{
		px: number;
		count: number;
		weights: Array<number | string>;
		lineHeights: Array<number | string>;
		example: string;
		where: string;
	}>;
	sizesOmitted: number;
	weights: Record<string, number>;
	weightsOmitted: number;
	families: Record<string, number>;
	familiesOmitted: number;
	uppercase: Array<{ text: string; px: number; via: string; where: string }>;
	uppercaseOmitted: number;
};

function element(
	tag: string,
	text: string,
	style: Style,
	extra: Partial<FakeElement> = {},
): FakeElement {
	return {
		tagName: tag.toUpperCase(),
		id: "",
		className: "",
		childNodes: text ? [{ nodeType: 3, nodeValue: text }] : [],
		style: {
			fontWeight: "400",
			lineHeight: "normal",
			fontFamily: '"Inter", sans-serif',
			textTransform: "none",
			visibility: "visible",
			opacity: "1",
			position: "static",
			...style,
		},
		getClientRects: () => [{ width: 120, height: 20 }],
		...extra,
	};
}

function root(elements: FakeElement[]): FakeRoot {
	return { querySelectorAll: () => elements };
}

function run(
	elements: FakeElement[],
	expression = source,
	scrollY = 0,
): Report {
	const evaluate = new Function(
		"document",
		"getComputedStyle",
		"innerWidth",
		"innerHeight",
		"scrollX",
		"scrollY",
		`return ${expression}`,
	);
	return evaluate(
		root(elements),
		(target: FakeElement) => target.style,
		390,
		844,
		0,
		scrollY,
	) as Report;
}

describe("type inventory", () => {
	test("gives the same result as an expression and inside a function wrapper", () => {
		const page = [element("p", "Body copy", { fontSize: "14px" })];

		const wrapped = run(page, `(() => (${source}))()`);

		expect(wrapped).toEqual(run(page));
		expect(wrapped.sizes[0]?.px).toBe(14);
	});

	test("groups text by size, largest first, with weights and line heights", () => {
		const report = run([
			element("p", "Body copy", { fontSize: "14px", lineHeight: "21px" }),
			element("h1", "Invoices", { fontSize: "24px", fontWeight: "600" }),
			element(
				"p",
				"More body",
				{ fontSize: "14px", fontWeight: "600" },
				{ id: "lead" },
			),
			element("span", "Close to body", { fontSize: "13.5px" }),
		]);

		expect(report.viewport).toBe("390x844");
		expect(report.textElements).toBe(4);
		expect(report.distinctSizes).toBe(3);
		expect(report.sizes.map((row) => row.px)).toEqual([24, 14, 13.5]);
		expect(report.sizes[1]).toMatchObject({
			count: 2,
			weights: [400, 600],
			lineHeights: [1.5, "normal"],
			example: "Body copy",
			where: "p",
		});
		expect(report.weights).toEqual({ "400": 2, "600": 2 });
		expect(report.families).toEqual({ Inter: 4 });
	});

	test("skips text that is not rendered", () => {
		const report = run([
			element("p", "No box", { fontSize: "14px" }, { getClientRects: () => [] }),
			element("p", "Hidden", { fontSize: "15px", visibility: "hidden" }),
			element(
				"span",
				"Screen reader only",
				{ fontSize: "16px" },
				{ getClientRects: () => [{ width: 1, height: 1 }] },
			),
			element("div", "", { fontSize: "17px" }),
			element(
				"p",
				"Inside a transparent parent",
				{ fontSize: "18px" },
				{ checkVisibility: () => false },
			),
			element("p", "Transparent", { fontSize: "19px", opacity: "0" }),
			element(
				"span",
				"Parked off the left edge",
				{ fontSize: "20px", position: "absolute" },
				{
					getClientRects: () => [
						{ width: 200, height: 20, right: -9800, bottom: 20 },
					],
				},
			),
		]);

		expect(report.textElements).toBe(0);
		expect(report.sizes).toEqual([]);
	});

	test("keeps text scrolled out of view", () => {
		const above = { width: 200, height: 20, right: 216, bottom: -500 };

		const insideScroller = run([
			element(
				"h2",
				"Scrolled above inside a panel",
				{ fontSize: "22px" },
				{ getClientRects: () => [above] },
			),
		]);
		const pageScrolled = run(
			[
				element(
					"h2",
					"Above the viewport on a scrolled page",
					{ fontSize: "22px", position: "absolute" },
					{ getClientRects: () => [above] },
				),
			],
			source,
			1000,
		);

		expect(insideScroller.textElements).toBe(1);
		expect(pageScrolled.textElements).toBe(1);
	});

	test("asks the browser to check opacity and visibility through ancestors", () => {
		let asked: Record<string, boolean> | undefined;

		run([
			element(
				"p",
				"Body copy",
				{ fontSize: "14px" },
				{
					checkVisibility: (options) => {
						asked = options;
						return true;
					},
				},
			),
		]);

		expect(asked).toMatchObject({
			opacityProperty: true,
			visibilityProperty: true,
		});
	});

	test("ignores fallback content of media and meter elements", () => {
		const report = run(
			["canvas", "video", "audio", "object", "iframe", "progress", "meter"].map(
				(tag) => element(tag, "Your browser cannot show this", { fontSize: "16px" }),
			),
		);

		expect(report.textElements).toBe(0);
	});

	test("names the element and clips long examples", () => {
		const report = run([
			element(
				"p",
				"Three invoices need review before Friday afternoon",
				{ fontSize: "14px" },
				{ id: "summary", className: "lead" },
			),
		]);

		expect(report.sizes[0]).toMatchObject({
			example: "Three invoices need review before Friday…",
			where: "p#summary",
		});
	});

	test("keeps text below the fold", () => {
		const report = run([
			element(
				"p",
				"Far down the page",
				{ fontSize: "14px" },
				{
					getClientRects: () => [
						{ width: 200, height: 20, right: 216, bottom: 5020 },
					],
				},
			),
		]);

		expect(report.textElements).toBe(1);
	});

	test("counts form controls without copying their values", () => {
		const report = run([
			element(
				"input",
				"",
				{ fontSize: "13.33px" },
				{ type: "text", value: "4111 1111 1111 1111", placeholder: "" },
			),
			element(
				"input",
				"",
				{ fontSize: "13.33px" },
				{ type: "search", value: "", placeholder: "Search invoices" },
			),
			element("input", "", { fontSize: "13.33px" }, { type: "checkbox" }),
			element("select", "", { fontSize: "13.33px" }),
			element(
				"input",
				"",
				{ fontSize: "13.33px" },
				{ type: "text", value: "4111 2222", placeholder: "Card number" },
			),
			element(
				"textarea",
				"4111 typed note",
				{ fontSize: "13.33px" },
				{ value: "4111 typed note", placeholder: "" },
			),
		]);

		expect(report.textElements).toBe(5);
		expect(report.sizes[0]?.px).toBe(13.33);
		expect(JSON.stringify(report)).not.toContain("4111");
	});

	test("counts editable text without copying it", () => {
		const report = run([
			element(
				"div",
				"PRIVATE UNSENT MESSAGE",
				{ fontSize: "15px" },
				{ isContentEditable: true },
			),
			element(
				"span",
				"Inherits editing from its parent",
				{ fontSize: "15px" },
				{ isContentEditable: true },
			),
		]);

		expect(report.sizes[0]).toMatchObject({
			px: 15,
			count: 2,
			example: "<editable text>",
		});
		expect(report.uppercase).toEqual([]);
		expect(JSON.stringify(report)).not.toMatch(/PRIVATE|Inherits/);
	});

	test("lists uppercase set by CSS or typed in capitals, not short acronyms", () => {
		const report = run([
			element(
				"span",
				"Recent activity",
				{ fontSize: "11px", textTransform: "uppercase" },
				{ className: "eyebrow muted" },
			),
			element("span", "SELECTED WORK", { fontSize: "11px" }),
			element("span", "API", { fontSize: "11px" }),
			element("span", "123", { fontSize: "11px", textTransform: "uppercase" }),
			element("span", "Recent activity", { fontSize: "11px" }),
		]);

		expect(report.uppercase).toEqual([
			{ text: "Recent activity", px: 11, via: "css", where: "span.eyebrow" },
			{ text: "SELECTED WORK", px: 11, via: "text", where: "span" },
		]);
		expect(report.uppercaseOmitted).toBe(0);
	});

	test("reads open shadow roots and scales SVG text to rendered size", () => {
		const host = element(
			"x-card",
			"",
			{ fontSize: "16px" },
			{ shadowRoot: root([element("p", "Inside shadow", { fontSize: "18px" })]) },
		);
		const label = element(
			"text",
			"Axis label",
			{ fontSize: "20px" },
			{ getScreenCTM: () => ({ a: 3, b: 0, c: 0, d: 0.5 }) },
		);

		const report = run([host, label]);

		expect(report.sizes.map((row) => row.px)).toEqual([18, 10]);
	});

	test("caps long lists and says how much it left out", () => {
		const many = Array.from({ length: 30 }, (_, index) =>
			element("span", `LABEL NUMBER ${index}`, { fontSize: `${10 + index}px` }),
		);

		const report = run(many);

		expect(report.distinctSizes).toBe(30);
		expect(report.sizes).toHaveLength(24);
		expect(report.sizes[0]?.px).toBe(39);
		expect(report.sizes.at(-1)?.px).toBe(10);
		expect(report.sizes.map((row) => row.px)).not.toContain(25);
		expect(report.sizesOmitted).toBe(6);
		expect(report.uppercase).toHaveLength(20);
		expect(report.uppercaseOmitted).toBe(10);
	});

	test("stays short when one size has thousands of families and line heights", () => {
		const many = Array.from({ length: 10000 }, (_, index) =>
			element(
				"span",
				`Row ${index}`,
				{
					fontSize: "14px",
					fontFamily: `Family ${index}`,
					fontWeight: String(1 + (index % 900)),
					lineHeight: `${14 + index / 100}px`,
				},
				{ id: "x".repeat(500) },
			),
		);

		const report = run(many);

		expect(report.textElements).toBe(10000);
		expect(report.sizes[0]?.lineHeights).toHaveLength(7);
		expect(report.sizes[0]?.lineHeights.at(-1)).toMatch(/^\+\d+ more$/);
		expect(report.sizes[0]?.weights.at(-1)).toBe("+894 more");
		expect(Object.keys(report.families)).toHaveLength(8);
		expect(report.familiesOmitted).toBe(9992);
		expect(Object.keys(report.weights)).toHaveLength(12);
		expect(report.weightsOmitted).toBe(888);
		expect(report.sizes[0]?.where.length).toBeLessThanOrEqual(41);
		expect(JSON.stringify(report).length).toBeLessThan(1500);
	});

	test("stops after a fixed number of elements and says so", () => {
		const page = Array.from({ length: 20001 }, () =>
			element("span", "Cell", { fontSize: "14px" }),
		);

		const report = run(page);

		expect(report.truncated).toBe(true);
		expect(report.textElements).toBe(20000);
		expect(run(page.slice(0, 20000)).truncated).toBe(false);
	});
});
