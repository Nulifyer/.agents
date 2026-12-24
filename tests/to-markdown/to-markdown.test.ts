import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { truncateSync } from "node:fs";
import { cacheKey, detect, hashFile, inspect, parseArgs, run } from "../../skills/to-markdown/scripts/to-markdown.ts";
import { decodeCommand } from "../../skills/to-markdown/scripts/lib/media.ts";
import { readOdf } from "../../skills/to-markdown/scripts/lib/odf.ts";
import { readFileSync } from "node:fs";
import type { Zip } from "../../lib/zip.ts";
import { readOffice } from "../../skills/to-markdown/scripts/lib/office.ts";
import { outlineItems } from "../../skills/to-markdown/scripts/lib/pdf.ts";
import { estimateTokens as tokens } from "../../lib/tokens.ts";

const cache = mkdtempSync(join(tmpdir(), "to-markdown-test-"));
process.env["TO_MARKDOWN_CACHE_DIR"] = cache;
afterAll(() => rmSync(cache, { recursive: true, force: true }));
const fixture = (name: string) => join(import.meta.dir, "fixtures", name);
const work = mkdtempSync(join(tmpdir(), "to-markdown-inputs-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
// Writes a test input and returns its path.
async function input(name: string, data: string | Uint8Array): Promise<string> {
	const file = join(work, name);
	await Bun.write(file, data);
	return file;
}

// Builds a stored (uncompressed) zip so tests can describe Office parts inline.
function zip(files: Record<string, string>): Uint8Array {
	const local: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const [name, text] of Object.entries(files)) {
		const data = Buffer.from(text);
		const n = Buffer.from(name);
		const crc = Bun.hash.crc32(data);
		const h = Buffer.alloc(30);
		h.writeUInt32LE(0x04034b50, 0);
		h.writeUInt16LE(20, 4);
		h.writeUInt32LE(crc, 14);
		h.writeUInt32LE(data.length, 18);
		h.writeUInt32LE(data.length, 22);
		h.writeUInt16LE(n.length, 26);
		const c = Buffer.alloc(46);
		c.writeUInt32LE(0x02014b50, 0);
		c.writeUInt16LE(20, 6);
		c.writeUInt32LE(crc, 16);
		c.writeUInt32LE(data.length, 20);
		c.writeUInt32LE(data.length, 24);
		c.writeUInt16LE(n.length, 28);
		c.writeUInt32LE(offset, 42);
		local.push(h, n, data);
		central.push(c, n);
		offset += 30 + n.length + data.length;
	}
	const dir = Buffer.concat(central);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(Object.keys(files).length, 8);
	end.writeUInt16LE(Object.keys(files).length, 10);
	end.writeUInt32LE(dir.length, 12);
	end.writeUInt32LE(offset, 16);
	return new Uint8Array(Buffer.concat([...local, dir, end]));
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="r"';
const rels = (items: [string, string, string][]) =>
	`<Relationships>${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="http://x/${type}" Target="${target}"/>`).join("")}</Relationships>`;

describe("arguments", () => {
	test("parses options and rejects bad ones", () => {
		expect(parseArgs(["a.pdf", "--part", "2-3", "--budget", "900"])).toMatchObject({ file: "a.pdf", part: "2-3", budget: 900, ocr: "auto" });
		expect(parseArgs(["--help"])).toBe("help");
		expect(() => parseArgs([])).toThrow("no file");
		expect(() => parseArgs(["a.pdf", "--ocr", "maybe"])).toThrow("--ocr");
		expect(() => parseArgs(["a.pdf", "--crop", "0,0,1,1"])).toThrow("--crop needs --render");
		expect(() => parseArgs(["a.pdf", "--render", "1", "--crop", "0.5,0,0.2,1"])).toThrow("L < R");
	});

	test("detects formats from content, not names", async () => {
		const bytes = new Uint8Array(await Bun.file(fixture("tables.xlsx")).arrayBuffer());
		expect(detect(bytes, "bin")).toEqual({ format: "office", ext: "xlsx" });
		expect(detect(new Uint8Array(Buffer.from("%PDF-1.7\n")), "")).toMatchObject({ format: "pdf" });
		expect(() => detect(new Uint8Array(Buffer.from("hello")), "md")).toThrow("read it directly");
		expect(detect(new Uint8Array(Buffer.from("<!doctype html>")), "htm")).toEqual({ format: "html", ext: "htm" });
	});
});

describe("Office", () => {
	test("Word headings, lists, tracked changes, comments and footnotes", () => {
		const doc = readOffice(
			zip({
				"_rels/.rels": rels([["d", "officeDocument", "word/document.xml"]]),
				"word/_rels/document.xml.rels": rels([
					["s", "styles", "styles.xml"],
					["c", "comments", "comments.xml"],
					["f", "footnotes", "footnotes.xml"],
				]),
				"word/styles.xml": `<w:styles ${W}><w:style w:styleId="H1"><w:name w:val="heading 1"/></w:style></w:styles>`,
				"word/comments.xml": `<w:comments ${W}><w:comment w:id="0" w:author="Ana"><w:p><w:r><w:t>Check this</w:t></w:r></w:p></w:comment></w:comments>`,
				"word/footnotes.xml": `<w:footnotes ${W}><w:footnote w:id="2"><w:p><w:r><w:t>A note</w:t></w:r></w:p></w:footnote></w:footnotes>`,
				"word/document.xml": `<w:document ${W}><w:body>
					<w:p><w:pPr><w:pStyle w:val="H1"/></w:pPr><w:r><w:t>Intro</w:t></w:r></w:p>
					<w:p><w:r><w:t xml:space="preserve">Kept </w:t></w:r><w:ins><w:r><w:t>added</w:t></w:r></w:ins><w:del><w:r><w:delText>gone</w:delText></w:r></w:del><w:r><w:commentReference w:id="0"/><w:footnoteReference w:id="2"/></w:r></w:p>
					<w:p><w:pPr><w:pStyle w:val="H1"/></w:pPr><w:r><w:t>Next</w:t></w:r></w:p>
					<w:tbl><w:tr><w:tc><w:p><w:r><w:t>a</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>b</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
				</w:body></w:document>`,
			}),
			"docx",
		);
		expect(doc.units.map((u) => u.title)).toEqual(["Intro", "Next"]);
		expect(doc.units[0]?.md).toBe("# Intro\n\nKept {++added++}{--gone--}[^c0][^f2]\n\n[^c0]: Ana: Check this\n[^f2]: A note");
		expect(doc.units[1]?.md).toContain("| a | b |\n|---|---|");
		expect(doc.meta).toContain("! 2 tracked changes, shown as {++inserted++} and {--deleted--}");
	});

	test("sheet grid, dates, filled formulas and comments", () => {
		const cells = [2, 3, 4].map((r) => `<row r="${r}"><c r="A${r}"><v>${r}</v></c><c r="B${r}"><f${r === 2 ? ' t="shared" si="0" ref="B2:B4"' : ' t="shared" si="0"'}>${r === 2 ? "A2*2" : ""}</f><v>${r * 2}</v></c></row>`);
		const doc = readOffice(
			zip({
				"_rels/.rels": rels([["d", "officeDocument", "xl/workbook.xml"]]),
				"xl/_rels/workbook.xml.rels": rels([
					["s1", "worksheet", "worksheets/sheet1.xml"],
					["st", "styles", "styles.xml"],
				]),
				"xl/workbook.xml": '<workbook xmlns:r="r"><sheets><sheet name="Data" r:id="s1"/></sheets></workbook>',
				"xl/styles.xml": '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
				"xl/worksheets/_rels/sheet1.xml.rels": rels([["c", "comments", "../comments1.xml"]]),
				"xl/comments1.xml": '<comments><authors><author>Bo</author></authors><commentList><comment ref="A2" authorId="0"><text><t>first</t></text></comment></commentList></comments>',
				"xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>n</t></is></c><c r="C1" s="1"><v>45000</v></c></row>${cells.join("")}</sheetData></worksheet>`,
			}),
			"xlsx",
		);
		expect(doc.units[0]).toMatchObject({ kind: "sheet", title: "Data", range: "A1:C4", cells: 8 });
		expect(doc.units[0]?.md).toBe("\tA\tB\tC\n1\tn\t\t2023-03-15\n2\t2\t4\n3\t3\t6\n4\t4\t8\nformulas:\nB2:B4 =A2*2\ncomments:\nA2 Bo: first");
	});

	test("PowerPoint slides, notes and pictures from fixtures", async () => {
		const out = await run([fixture("slides.pptx")]);
		expect(out).toMatch(/^slides\.pptx · 2 slides · ~\d+ tokens\n/);
		expect(out).toContain("[slide 1]\n# ");
		const pics = await run([fixture("pictures.docx")]);
		const dir = /^files: (.+)$/m.exec(pics)?.[1] as string;
		expect(pics).toContain("![](images/image1.png)");
		expect(existsSync(join(dir, "images", "image1.png"))).toBe(true);
	});
});

describe("output", () => {
	test("narrowing prints only the requested body", async () => {
		const sheet = await run([fixture("tables.xlsx"), "--range", "A1:B2"]);
		expect(sheet.startsWith("[sheet ")).toBe(true);
		expect(sheet).toContain("Anton\t44");
		expect(await run([fixture("tables.xlsx"), "--find", "anton"])).toMatch(/^\[sheet [^\]]+\]\nA\d: Anton$/);
		expect(await run([fixture("tables.xlsx"), "--find", "zebra"])).toBe('no match for "zebra"');
		await expect(run([fixture("slides.pptx"), "--part", "9"])).rejects.toThrow("out of range");
	});

	test("a long document stops at the budget and says how to continue", async () => {
		const paras = Array.from({ length: 30 }, (_, i) => `<w:p><w:pPr><w:pStyle w:val="H1"/></w:pPr><w:r><w:t>Part ${i + 1}</w:t></w:r></w:p><w:p><w:r><w:t>${"Plain words fill this section. ".repeat(20)}</w:t></w:r></w:p>`);
		const dir = mkdtempSync(join(tmpdir(), "to-markdown-long-"));
		const file = join(dir, "long.docx");
		await Bun.write(
			file,
			zip({
				"_rels/.rels": rels([["d", "officeDocument", "word/document.xml"]]),
				"word/_rels/document.xml.rels": rels([["s", "styles", "styles.xml"]]),
				"word/styles.xml": `<w:styles ${W}><w:style w:styleId="H1"><w:name w:val="heading 1"/></w:style></w:styles>`,
				"word/document.xml": `<w:document ${W}><w:body>${paras.join("")}</w:body></w:document>`,
			}),
		);
		const out = await run([file, "--budget", "1500"]);
		rmSync(dir, { recursive: true });
		expect(tokens(out)).toBeLessThan(1700);
		expect(out).toMatch(/^long\.docx · 30 sections · ~\d+(\.\d)?k tokens\ncontents \(--part\):\n1 Part 1 ~\d+\n/);
		expect(out).toMatch(/\n\[more: --part \d+-30 \| --find TEXT \| full text: .+document\.md\]$/);
	});

	test("--contents lists the outline with sizes and drops deep levels to fit", async () => {
		const para = (style: string, text: string) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t>${text}</w:t></w:r></w:p>`;
		const body = Array.from({ length: 12 }, (_, i) => para("H1", `Chapter ${i + 1}`) + [1, 2].map((j) => para("H2", `Topic ${i + 1}.${j}`) + para("", "Words in a topic. ".repeat(30))).join("")).join("");
		const dir = mkdtempSync(join(tmpdir(), "to-markdown-outline-"));
		const file = join(dir, "outline.docx");
		await Bun.write(
			file,
			zip({
				"_rels/.rels": rels([["d", "officeDocument", "word/document.xml"]]),
				"word/_rels/document.xml.rels": rels([["s", "styles", "styles.xml"]]),
				"word/styles.xml": `<w:styles ${W}><w:style w:styleId="H1"><w:name w:val="heading 1"/></w:style><w:style w:styleId="H2"><w:name w:val="heading 2"/></w:style></w:styles>`,
				"word/document.xml": `<w:document ${W}><w:body>${body}</w:body></w:document>`,
			}),
		);
		const full = await run([file, "--contents"]);
		const small = await run([file, "--contents", "--budget", "200"]);
		rmSync(dir, { recursive: true });
		expect(full).toMatch(/^outline\.docx · 12 sections · ~\d+(\.\d)?k tokens\ncontents \(--part\):\n1 Chapter 1 ~\d+\n {2}Topic 1\.1 ~\d+\n {2}Topic 1\.2 ~\d+\n2 Chapter 2/);
		expect(full).not.toContain("Words in a topic");
		expect(small).toContain("\n12 Chapter 12 ~");
		expect(small).not.toContain("Topic");
		await expect(run([file, "--contents", "--part", "2"])).rejects.toThrow("--contents lists the whole document");
	});

	test("the estimator stays close to Claude's counts for prose", () => {
		// Measured with count_tokens on Claude Opus 5.5: 7,013 tokens for 20,721 bytes of PDF output.
		const prose = "This document describes the use of the WavPack library from a programmer's viewpoint. ".repeat(40);
		expect(tokens(prose) / (Buffer.byteLength(prose) / 2.95)).toBeGreaterThan(0.85);
		expect(tokens(prose) / (Buffer.byteLength(prose) / 2.95)).toBeLessThan(1.25);
	});
});

describe("PDF and scans", () => {
	test("native text, figures and OCR of the scanned page", async () => {
		const out = await run([fixture("mixed.pdf")]);
		expect(out).toContain("[page 1]\nNative document heading");
		expect(out).toContain("[image]");
		expect(out).toMatch(/\[page 2, OCR\]\nDocument read recognizes this sentence/);
		expect(await run([fixture("mixed.pdf"), "--ocr", "off", "--refresh"])).toContain("! no text on pages 2; try --ocr auto");
	}, 30000);

	test("a standalone scan is read with OCR", async () => {
		expect(await run([fixture("scan.png")])).toContain("Document read recognizes this sentence.");
	}, 30000);

	test("page images fit the model's limit", async () => {
		const out = await run([fixture("mixed.pdf"), "--render", "1", "--crop", "0,0,1,0.5"]);
		const file = /^page 1: (.+\.png)$/.exec(out)?.[1] as string;
		const png = Buffer.from(await Bun.file(file).arrayBuffer());
		const [w, h] = [png.readUInt32BE(16), png.readUInt32BE(20)];
		expect(w).toBeLessThanOrEqual(2576);
		expect(Math.ceil(w / 28) * Math.ceil(h / 28)).toBeLessThanOrEqual(4784);
		const sheet = await run([fixture("mixed.pdf"), "--thumbnails"]);
		expect(sheet).toMatch(/thumbnails-1-2\.png\npages 1-2, \d per row, left to right$/);
	}, 30000);
});

describe("other formats", () => {
	test("OpenDocument text, sheets and slides", async () => {
		expect(await run([fixture("notes.odt")])).toContain("# Container heading\n\nOffline OpenDocument paragraph.");
		expect(await run([fixture("notes.ods")])).toContain("[sheet Sheet1] A1:A1, 1 cells\n\tA\n1\tOffline cell");
		expect(await run([fixture("notes.odp")])).toContain("[slide 1]\nOffline presentation slide");
	});

	test("EPUB chapters, RTF and legacy binary Office files", async () => {
		expect(await run([fixture("book.epub")])).toContain("title: Offline book\n\n# Offline book\n\nAn EPUB chapter survives conversion.");
		expect(await run([fixture("notes.rtf")])).toContain("Container qualification text in RTF.");
		expect(await run([fixture("sample.doc")])).toContain("I am a test document");
		expect(await run([fixture("slides.ppt")])).toContain("[slide 1]\n# This is a test title\n\n- This is a test subtitle\n- This is on page 1\n\nnotes: These are the notes for page 1");
		expect(await run([fixture("dates.xls")])).toContain("1\t2000-01-01\t2000-01-01");
		expect(await run([fixture("mail.msg")])).toContain("From: Travis Ferguson <travis@overwrittenstack.com>\nTo: travis@overwrittenstack.com\nDate: 2007-07-06 05:27\nSubject: test message\n\nThis is a test message.");
	});

	test("RTF code pages, headings, tables and Unicode escapes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "to-markdown-rtf-"));
		const file = join(dir, "t.rtf");
		await Bun.write(
			file,
			Buffer.from(
				"{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0 Arial;}{\\f1\\fcharset204 Times;}}{\\stylesheet{\\s1 heading 1;}}{\\info{\\title Hidden}}" +
					"\\pard\\s1 Intro\\par\\pard Caf\\'e9 \\u8364? and {\\f1 \\'cf\\'f0\\'e8}\\par" +
					"\\trowd\\intbl a\\cell b\\cell\\row\\trowd\\intbl c\\cell d\\cell\\row\\pard After}",
				"latin1",
			),
		);
		const out = await run([file]);
		rmSync(dir, { recursive: true });
		expect(out).toContain("# Intro\n\nCafé € and При\n\n| a | b |\n|---|---|\n| c | d |\n\nAfter");
		expect(out).not.toContain("Hidden");
	});

	test("MIME mail: encoded headers, quoted-printable, HTML-only parts and attachments", async () => {
		const dir = mkdtempSync(join(tmpdir(), "to-markdown-eml-"));
		const file = join(dir, "m.eml");
		await Bun.write(
			file,
			[
				"From: =?utf-8?B?SsO8cmdlbg==?= <j@example.test>",
				"To: team@example.test",
				"Subject: =?iso-8859-1?Q?R=E9sum=E9?= draft",
				'Content-Type: multipart/mixed; boundary="b1"',
				"",
				"--b1",
				'Content-Type: multipart/alternative; boundary="b2"',
				"",
				"--b2",
				"Content-Type: text/html; charset=utf-8",
				"Content-Transfer-Encoding: quoted-printable",
				"",
				"<html><head><style>p{}</style></head><body><h2>Plan</h2><p>Cost =E2=82=AC5 &amp; <a href=3D\"https://x.test\">link</a></p><ul><li>one</li><li>two</li></ul></body></html>",
				"--b2--",
				"--b1",
				'Content-Type: application/pdf; name="r.pdf"',
				"Content-Disposition: attachment; filename=\"r.pdf\"",
				"Content-Transfer-Encoding: base64",
				"",
				Buffer.from("%PDF-1.4 tiny").toString("base64"),
				"--b1--",
			].join("\r\n"),
		);
		const out = await run([file]);
		rmSync(dir, { recursive: true });
		expect(out).toMatch(/^m\.eml · ~\d+ tokens\nfiles: .+\n\nFrom: Jürgen <j@example\.test>\nTo: team@example\.test\nSubject: Résumé draft\nattachments: attachments\/r\.pdf \(13 B\)\n\n## Plan\n\nCost €5 & \[link\]\(https:\/\/x\.test\)\n\n- one\n- two$/);
	});
});

describe("saved HTML page", () => {
	test("visible text as Markdown sections, without scripts, styles, menus or hidden anchors", async () => {
		const dir = mkdtempSync(join(tmpdir(), "to-markdown-html-"));
		const file = join(dir, "page.html");
		await Bun.write(
			file,
			Buffer.from(
				'<!DOCTYPE html><html><head><meta charset="windows-1252"><title>Caf\xe9 guide</title><style>h1{color:red}</style><script>var SECRET_SCRIPT = 1;</script></head><body>' +
					'<nav><a href="/">Home</a> <a href="/about">About</a></nav><main><h1>Caf\xe9 guide<a href="#top" aria-hidden="true">#</a></h1><p>Intro with <a href="https://example.test/menu">the menu</a> and <a href="#hours">hours</a>.</p>' +
					'<h2 id="hours">Hours</h2><ul><li>Mon<ul><li>early</li></ul></li><li>Tue</li></ul><table><tr><th>Day</th><th>Open</th></tr><tr><td>Mon</td><td>8</td></tr></table>' +
					'<h2>Prices</h2><p hidden>Draft prices</p><p>Coffee \x80 2</p><button>Order</button></main><footer>Contact us</footer></body></html>',
				"latin1",
			),
		);
		const out = await run([file]);
		const contents = await run([file, "--contents"]);
		await expect(run(["https://example.test/page.html"])).rejects.toThrow();
		rmSync(dir, { recursive: true });
		expect(out).toContain(
			"title: Café guide\n\n# Café guide\n\nIntro with [the menu](https://example.test/menu) and hours.\n\n## Hours\n\n- Mon\n  - early\n- Tue\n\n| Day | Open |\n|---|---|\n| Mon | 8 |\n\n## Prices\n\nCoffee € 2\n\nContact us",
		);
		for (const hidden of ["SECRET_SCRIPT", "color:red", "Home", "About", "Draft", "Order", "guide#"]) expect(out.split("\n").slice(1).join("\n")).not.toContain(hidden);
		expect(contents).toMatch(/^page\.html · 3 sections · ~\d+ tokens\ntitle: Café guide\ncontents \(--part\):\n1 Café guide ~\d+\n2 Hours ~\d+\n3 Prices ~\d+$/);
	});
});

test("HTML code blocks keep their lines, and a paragraph in a list item stays on the marker's line", async () => {
	const file = await input("code.html", "<p>Run:</p><pre><code>if x:\n    go()\n# done\n</code></pre><ul>\n <li>\n <p>one <code>a</code></p>\n </li><li><p>two</p></li></ul><ol><li><p>first</p></li></ol>");
	expect(await run([file])).toContain("Run:\n\n```\nif x:\n    go()\n# done\n```\n\n- one `a`\n\n- two\n\n1. first");
});

const speechReady = !!(Bun.which("ffmpeg") && (Bun.which("whisper-cli") || Bun.which("whisper-cpp")));
test.skipIf(!speechReady)("audio is transcribed with timestamps", async () => {
	const out = await run([fixture("speech.wav")]).catch((e: Error) => e.message);
	if (out.includes("speech model is missing")) return;
	expect(out).toMatch(/\n\[0:00\] And so,? my fellow Americans, ask not what your country can do for you/);
}, 60000);

// A DOCX whose body is the given paragraphs; "#" before a paragraph's text makes it a Heading 1.
const docx = (paras: string[]) =>
	zip({
		"_rels/.rels": rels([["d", "officeDocument", "word/document.xml"]]),
		"word/_rels/document.xml.rels": rels([["s", "styles", "styles.xml"]]),
		"word/styles.xml": `<w:styles ${W}><w:style w:styleId="H1"><w:name w:val="heading 1"/></w:style></w:styles>`,
		"word/document.xml": `<w:document ${W}><w:body>${paras.map((p) => (p.startsWith("#") ? `<w:p><w:pPr><w:pStyle w:val="H1"/></w:pPr><w:r><w:t>${p.slice(1)}</w:t></w:r></w:p>` : `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`)).join("")}</w:body></w:document>`,
	});

// An XLSX with the given sheet names, each holding a 3x3 grid of name-prefixed values.
const workbook = (names: string[], cell = (sheet: string, ref: string) => `<c r="${ref}" t="inlineStr"><is><t>${sheet}${ref}</t></is></c>`) =>
	zip({
		"[Content_Types].xml": "<Types/>",
		"_rels/.rels": rels([["d", "officeDocument", "xl/workbook.xml"]]),
		"xl/_rels/workbook.xml.rels": rels(names.map((_, i) => [`s${i}`, "worksheet", `worksheets/sheet${i}.xml`])),
		"xl/workbook.xml": `<workbook xmlns:r="r"><sheets>${names.map((n, i) => `<sheet name="${n}" r:id="s${i}"/>`).join("")}</sheets></workbook>`,
		...Object.fromEntries(names.map((n, i) => [`xl/worksheets/sheet${i}.xml`, `<worksheet><sheetData>${[1, 2, 3].map((r) => `<row r="${r}">${["A", "B", "C"].map((c) => cell(n, `${c}${r}`)).join("")}</row>`).join("")}</sheetData></worksheet>`])),
	});

describe("budget and pointers", () => {
	const words = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag}${i}`).join(" ");

	test("a unit cut inside points to a larger budget and the full text, never to itself", async () => {
		const file = await input("plain.docx", docx(Array.from({ length: 200 }, (_, i) => `Paragraph ${i} ${words(20, "w")}`)));
		for (const args of [[], ["--part", "1"]]) {
			const out = await run([file, "--budget", "1000", ...args]);
			expect(out).toMatch(/\n\[more: --budget 2000 \| --find TEXT \| full text: .+document\.md\]$/);
			expect(out).not.toContain("--part 1");
			expect(tokens(`${out}\n`)).toBeLessThanOrEqual(1000);
		}
	});

	test("a line longer than the whole budget is printed as far as it fits", async () => {
		const file = await input("oneline.html", `<h1>Title</h1><p>${words(5000, "giant")}</p><h1>Next</h1><p>after</p>`);
		const out = await run([file, "--part", "1", "--budget", "500"]);
		expect(out).toMatch(/^# Title\n\ngiant0 giant1 .+…\n\n\[more: --budget 1000 \| --find TEXT \| full text: /);
		expect(tokens(`${out}\n`)).toBeLessThanOrEqual(500);
	});

	test("a section that does not fit is left out whole and pointed to, within the budget", async () => {
		const paras = [1, 2, 3, 4].flatMap((n) => [`#Section ${n}`, ...Array.from({ length: 12 }, () => words(40, `s${n}x`))]);
		const file = await input("sections.docx", docx(paras));
		const out = await run([file, "--budget", "4000"]);
		expect(out).toContain("s1x0");
		expect(out).not.toContain("s2x0");
		expect(out).toMatch(/\n\[more: --part 2-4 \| --find TEXT \| full text: .+\]$/);
		expect(tokens(`${out}\n`)).toBeLessThanOrEqual(4000);
		const part = await run([file, "--part", "1,3-4", "--budget", "4000"]);
		expect(part).toMatch(/\[more: --part 3-4 \|/);
	});

	test("the smallest budget is kept, dropping the contents list first", async () => {
		const paras = Array.from({ length: 30 }, (_, i) => [`#Part ${i + 1}`, words(200, "p")]).flat();
		const out = await run([await input("small.docx", docx(paras)), "--budget", "200"]);
		expect(tokens(`${out}\n`)).toBeLessThanOrEqual(200);
		expect(out).toMatch(/^small\.docx · 30 sections · ~\d+k tokens\n\n# Part 1\n\np0 p1 .+…\n\n\[more: --budget 400 \| --part 2-30 \| --find TEXT \| full text: .+\]$/);
		expect(await run(["--help"])).toContain("at least 200");
	});
});

describe("sheet selection", () => {
	test("--find searches only the chosen sheet or range", async () => {
		const file = await input("num.xlsx", workbook(["Summary", "2024", "2"]));
		expect(await run([file, "--part", "Summary", "--find", "2024B2"])).toBe('no match for "2024B2" in --part Summary; drop --part to search the whole file');
		expect(await run([file, "--part", "2024", "--find", "B2"])).toBe("[sheet 2024]\nB2: 2024B2");
		expect(await run([file, "--range", "A1:A3", "--find", "B"])).toStartWith('no match for "B"');
	});

	test("a sheet named with digits is chosen by name before position", async () => {
		const file = await input("num2.xlsx", workbook(["2", "1", "2024"]));
		expect(await run([file, "--part", "2024"])).toStartWith("[sheet 2024]");
		expect(await run([file, "--part", "1"])).toStartWith("[sheet 1] A1:C3, 9 cells\n\tA\tB\tC\n1\t1A1");
		expect(await run([file, "--part", "3"])).toContain("2024A1");
		expect(await run([file, "--range", "A1:B2"])).toBe("[sheet 2] A1:B2, 4 cells\n\tA\tB\n1\t2A1\t2B1\n2\t2A2\t2B2");
	});

	test("a date cell outside the calendar prints its number instead of failing the workbook", () => {
		const doc = readOffice(
			zip({
				"_rels/.rels": rels([["d", "officeDocument", "xl/workbook.xml"]]),
				"xl/_rels/workbook.xml.rels": rels([
					["s1", "worksheet", "worksheets/sheet1.xml"],
					["st", "styles", "styles.xml"],
				]),
				"xl/workbook.xml": '<workbook xmlns:r="r"><sheets><sheet name="D" r:id="s1"/></sheets></workbook>',
				"xl/styles.xml": '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
				"xl/worksheets/sheet1.xml": '<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>45000</v></c><c r="B1" s="1"><v>5551234567890</v></c></row></sheetData></worksheet>',
			}),
			"xlsx",
		);
		expect(doc.units[0]?.md).toBe("\tA\tB\n1\t2023-03-15\t5551234567890");
	});
});

describe("review fixes by format", () => {
	test("PDF running lines go only when their text repeats or they are page numbers", async () => {
		const mupdf = await import("mupdf");
		const pdf = new mupdf.PDFDocument();
		const font = pdf.addSimpleFont(new mupdf.Font("Helvetica"));
		const balances = ["1,204.50", "8,771.00", "3,019.99", "4,500.25"];
		balances.forEach((b, i) => {
			const lines: [string, number][] = [["Monthly statement", 270], [`Utilities for week ${i + 1}`, 230], [`Carried forward balance ${b}`, 40], [`Page ${i + 1} of 4`, 20]];
			const ops = lines.map(([t, y]) => `1 0 0 1 20 ${y} Tm (${t}) Tj`).join(" ");
			pdf.insertPage(-1, pdf.addPage([0, 0, 400, 300], 0, { Font: { F1: font } }, `BT /F1 12 Tf ${ops} ET`));
		});
		const out = await run([await input("stmt.pdf", pdf.saveToBuffer("").asUint8Array())]);
		for (const b of balances) expect(out).toContain(`Carried forward balance ${b}`);
		expect(out).toContain("Utilities for week 4");
		expect(out).not.toContain("Page 2 of 4");
		expect(out).not.toContain("Monthly statement");
	});

	test("hidden, aria-hidden and nav elements hide their nested content", async () => {
		const out = await run([
			await input(
				"hid.html",
				'<html><head><title>t</title></head><body><h1>Visible</h1><div hidden><div>one</div><div>two secret</div></div><div aria-hidden="true"><div>modal a</div>modal text b</div><nav><nav>x</nav>menu leak</nav><p>end</p></body></html>',
			),
		]);
		expect(out).toBe("hid.html · ~10 tokens\ntitle: t\n\n# Visible\n\nend");
	});

	test("a page without </head> keeps its body, and URLs keep &name= parameters", async () => {
		expect(await run([await input("nohead.html", "<!doctype html><title>x</title><head><meta charset=utf-8><body><h1>Hello</h1><p>World text</p>")])).toContain("# Hello\n\nWorld text");
		expect(await run([await input("ent.html", '<p><a href="https://x.com/?a=1&reg=2&para=3&amp;b=&copy;">link</a> AT&T &reg</p>')])).toContain("[link](https://x.com/?a=1&reg=2&para=3&b=©) AT&T ®");
	});

	test("a text box in mc:AlternateContent prints once", () => {
		const doc = readOffice(
			zip({
				"_rels/.rels": rels([["d", "officeDocument", "word/document.xml"]]),
				"word/document.xml": `<w:document ${W} xmlns:mc="mc"><w:body><w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><w:txbxContent><w:p><w:r><w:t>BOXED</w:t></w:r></w:p></w:txbxContent></w:drawing></mc:Choice><mc:Fallback><w:pict><w:txbxContent><w:p><w:r><w:t>BOXED</w:t></w:r></w:p></w:txbxContent></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p></w:body></w:document>`,
			}),
			"docx",
		);
		expect(doc.units[0]?.md).toBe("BOXED");
	});

	test("EPUB keeps image-only chapters and MathML text, and warns when there is no text", async () => {
		const opf = (spine: string[]) =>
			`<package xmlns="http://www.idpf.org/2007/opf"><metadata><dc:title xmlns:dc="dc">T</dc:title></metadata><manifest>${spine.map((id) => `<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`).join("")}</manifest><spine>${spine.map((id) => `<itemref idref="${id}"/>`).join("")}</spine></package>`;
		const epub = (chapters: Record<string, string>) =>
			zip({
				mimetype: "application/epub+zip",
				"META-INF/container.xml": '<container><rootfiles><rootfile full-path="OEBPS/c.opf"/></rootfiles></container>',
				"OEBPS/c.opf": opf(Object.keys(chapters)),
				"OEBPS/img/page.png": "png bytes",
				...Object.fromEntries(Object.entries(chapters).map(([id, body]) => [`OEBPS/${id}.xhtml`, `<html xmlns="http://www.w3.org/1999/xhtml"><body>${body}</body></html>`])),
			});
		const book = await run([await input("cover.epub", epub({ cover: '<img src="img/page.png"/>', ch1: '<h1>Chapter</h1><p>Text <img src="img/100%.png" alt="pct"/> here.</p><math><mi>x</mi><mo>=</mo><mn>5</mn><annotation>x=5</annotation></math><svg><text>drawn</text></svg>' }))]);
		expect(book).toContain("![](images/page.png)\n\n# Chapter\n\nText [image: pct] here.\n\nx=5");
		expect(book).not.toContain("drawn");
		const pictures = await run([await input("picbook.epub", epub({ p1: '<img src="img/page.png"/>', p2: '<img src="img/page.png"/>' }))]);
		expect(pictures).toContain("! no text: the pages are images; open the files listed, or view a page with --render N");
	});

	test("attachment names decode in their charset and never name a folder or leave it", async () => {
		const mail = (disposition: string) =>
			["From: a@x.test", "Subject: hi", 'Content-Type: multipart/mixed; boundary="B"', "", "--B", "Content-Type: text/plain", "", "body", "--B", "Content-Type: application/octet-stream", `Content-Disposition: attachment; ${disposition}`, "Content-Transfer-Encoding: base64", "", "aGVsbG8=", "--B--"].join("\r\n");
		const cases: [string, string][] = [
			["filename*=iso-8859-1''caf%E9.txt", "café.txt"],
			["filename*=UTF-8''%E6%97%A5%E6%9C%AC.txt", "日本.txt"],
			["filename*=utf-8''100%.txt", "100%.txt"],
			["filename*=utf-8''bad%FF.txt", "bad%FF.txt"],
			['filename=".."', "attachment"],
			['filename="../../evil.txt"', ".._.._evil.txt"],
		];
		for (const [i, [disposition, name]] of cases.entries()) {
			const out = await run([await input(`m${i}.eml`, mail(disposition))]);
			expect(out).toContain(`attachments: attachments/${name} (5 B)`);
			const dir = /^files: (.+)$/m.exec(out)?.[1] as string;
			expect(existsSync(join(dir, "attachments", name))).toBe(true);
		}
	});

	test("the cache key of a recording names the speech model; other formats ignore it", async () => {
		const before = process.env["TO_MARKDOWN_WHISPER_MODEL"];
		process.env["TO_MARKDOWN_WHISPER_MODEL"] = "/models/ggml-small-q5_1.bin";
		const small = [await cacheKey("h", "media", "auto"), await cacheKey("h", "pdf", "auto")];
		process.env["TO_MARKDOWN_WHISPER_MODEL"] = "/models/ggml-large-v3-turbo-q5_0.bin";
		const turbo = [await cacheKey("h", "media", "auto"), await cacheKey("h", "pdf", "auto")];
		if (before === undefined) delete process.env["TO_MARKDOWN_WHISPER_MODEL"];
		else process.env["TO_MARKDOWN_WHISPER_MODEL"] = before;
		expect(small[0]).not.toBe(turbo[0]);
		expect(small[1]).toBe(turbo[1]);
	});
});

// A baseline TIFF with one 8-bit grey strip per page.
function tiff(pages: { w: number; h: number; pixels: Uint8Array }[]): Uint8Array {
	const parts: Buffer[] = [];
	let offset = 8;
	const header = Buffer.alloc(8);
	header.write("II*\0", 0, "latin1");
	header.writeUInt32LE(8, 4);
	parts.push(header);
	pages.forEach((p, i) => {
		const tags: [number, number, number][] = [[256, 4, p.w], [257, 4, p.h], [258, 3, 8], [259, 3, 1], [262, 3, 1], [273, 4, 0], [277, 3, 1], [278, 4, p.h], [279, 4, p.w * p.h]];
		const ifd = Buffer.alloc(2 + tags.length * 12 + 4);
		const data = offset + ifd.length;
		ifd.writeUInt16LE(tags.length, 0);
		tags.forEach(([tag, type, value], j) => {
			ifd.writeUInt16LE(tag, 2 + j * 12);
			ifd.writeUInt16LE(type, 4 + j * 12);
			ifd.writeUInt32LE(1, 6 + j * 12);
			if (type === 3) ifd.writeUInt16LE(value, 10 + j * 12);
			else ifd.writeUInt32LE(tag === 273 ? data : value, 10 + j * 12);
		});
		const next = i + 1 < pages.length ? data + p.pixels.length : 0;
		ifd.writeUInt32LE(next, 2 + tags.length * 12);
		parts.push(ifd, Buffer.from(p.pixels));
		offset = data + p.pixels.length;
	});
	return new Uint8Array(Buffer.concat(parts));
}

describe("scans and errors", () => {
	test("every page of a multi-page TIFF is read", async () => {
		const mupdf = await import("mupdf");
		const page = (text: string) => {
			const pdf = new mupdf.PDFDocument();
			const font = pdf.addSimpleFont(new mupdf.Font("Helvetica"));
			pdf.insertPage(-1, pdf.addPage([0, 0, 400, 100], 0, { Font: { F1: font } }, `BT /F1 24 Tf 20 40 Td (${text}) Tj ET`));
			const pix = pdf.loadPage(0).toPixmap(mupdf.Matrix.scale(3, 3), mupdf.ColorSpace.DeviceGray, false, true);
			const w = pix.getWidth();
			const h = pix.getHeight();
			const stride = pix.getStride();
			const src = pix.getPixels();
			const pixels = new Uint8Array(w * h);
			for (let y = 0; y < h; y++) pixels.set(src.subarray(y * stride, y * stride + w), y * w);
			return { w, h, pixels };
		};
		const out = await run([await input("multi.tif", tiff([page("The first page says hello."), page("Another page follows here.")]))]);
		expect(out).toMatch(/^multi\.tif · 2 pages/);
		expect(out).toMatch(/\[page 1, OCR\]\nThe first page says hello/);
		expect(out).toMatch(/\[page 2, OCR\]\nAnother page follows here/);
	}, 60000);

	test("empty, short and damaged files fail with one line that says what to try", async () => {
		await expect(run([await input("empty.pdf", "")])).rejects.toThrow("the file is empty (0 bytes): check that it was saved or copied completely");
		await expect(run([await input("tiny.docx", "x")])).rejects.toThrow("the file is too short (1 byte) to be a document");
		const png = new Uint8Array(await Bun.file(fixture("scan.png")).arrayBuffer());
		await expect(run([await input("trunc.png", png.subarray(0, 3000))])).rejects.toThrow(/^OCR could not read the image \(.+\); the file may be damaged or not a \.png file: open it in an image viewer, or re-export it as PNG$/);
	});

	test("a text extension wins over weak signatures", () => {
		expect(() => detect(new Uint8Array(Buffer.from("Date: 2024-01-02\nbuy milk\n")), "txt")).toThrow("read it directly");
		expect(() => detect(new Uint8Array(Buffer.from("BM25 results\n")), "txt")).toThrow("read it directly");
		expect(detect(new Uint8Array(Buffer.from("Date: 2024-01-02\nSubject: x\n\nbody")), "")).toMatchObject({ format: "email" });
	});

	test("--render rejects options it would ignore, and WebP is not rendered", async () => {
		expect(() => parseArgs(["a.pdf", "--render", "1", "--part", "2"])).toThrow("--render takes its own page list, such as --render 2-5; drop --part, --range and --find");
		expect(() => parseArgs(["a.pdf", "--render", "1", "--find", "x"])).toThrow("--render takes its own page list");
		expect(await run(["--help"])).not.toContain("Office images");
		await expect(run([await input("x.webp", Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8 "), Buffer.alloc(40)])), "--render", "1"])).rejects.toThrow("--render does not read WebP images");
	});
});

test.skipIf(!speechReady)("a video without an audio track says so", async () => {
	const file = join(work, "silent.mp4");
	const made = Bun.spawnSync(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=1", "-an", "-y", file]);
	if (made.exitCode !== 0) return;
	const before = process.env["TO_MARKDOWN_WHISPER_MODEL"];
	// Any existing file passes the model check; ffmpeg fails before whisper runs.
	process.env["TO_MARKDOWN_WHISPER_MODEL"] = file;
	const out = await run([file]).catch((e: Error) => e.message);
	if (before === undefined) delete process.env["TO_MARKDOWN_WHISPER_MODEL"];
	else process.env["TO_MARKDOWN_WHISPER_MODEL"] = before;
	expect(out).toBe("the video has no audio track, so there is no speech to transcribe");
}, 30000);

describe("inputs of any size", () => {
	test("a recording is hashed as a stream and never read whole", async () => {
		const wav = Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVEfmt "), Buffer.alloc(200_000, 3)]);
		const file = await input("long.wav", wav);
		const input0 = await inspect(file, () => {
			throw new Error("read whole");
		});
		expect(input0.format).toBe("media");
		expect(input0.bytes.length).toBe(0);
		expect(input0.hash).toBe(createHash("sha256").update(wav).digest("hex"));
	});

	test("a recording past the old 512 MiB limit is accepted without reading it into memory", async () => {
		// A sparse file: 600 MiB long but it takes no disk space.
		const file = await input("huge.wav", "RIFF\0\0\0\0WAVEfmt ");
		truncateSync(file, 600 * 1024 * 1024);
		const found = await inspect(file, () => {
			throw new Error("read whole");
		});
		expect(found.format).toBe("media");
		expect(found.hash).toBe(await hashFile(file));
	});

	test("ffmpeg decodes the whole recording, with no time cut", () => {
		const command = decodeCommand("ffmpeg", "talk.mp3", "out.wav");
		expect(command).not.toContain("-t");
		expect(command.slice(-2)).toEqual(["wav", "out.wav"]);
	});

	test("PDF bookmarks keep every level", () => {
		type Bookmark = { title: string; page: number; down?: Bookmark[] };
		let node: Bookmark = { title: "Level 5", page: 4 };
		for (let level = 4; level >= 1; level--) node = { title: `Level ${level}`, page: level - 1, down: [node] };
		const items = outlineItems([node, { title: "Linked", uri: "#x" }], () => 6);
		expect(items.map((i) => [i.level, i.title, i.page])).toEqual([
			[1, "Level 1", 1], [2, "Level 2", 2], [3, "Level 3", 3], [4, "Level 4", 4], [5, "Level 5", 5], [1, "Linked", 7],
		]);
	});

	test("OpenDocument repeats with content are expanded in full and empty filler is not built", () => {
		const content = (body: string) => zip({ "mimetype": "application/vnd.oasis.opendocument.spreadsheet", "content.xml": `<office:document-content><office:body>${body}</office:body></office:document-content>` });
		const cell = (text: string, repeat = 1) => `<table:table-cell office:value-type="string" table:number-columns-repeated="${repeat}"><text:p>${text}</text:p></table:table-cell>`;
		const filler = '<table:table-row table:number-rows-repeated="1048000"><table:table-cell table:number-columns-repeated="16384"/></table:table-row>';
		// Past the old caps of 10,000 rows and 1,024 columns.
		const rows = `<table:table-row table:number-rows-repeated="10001">${cell("x")}</table:table-row><table:table-row>${cell("y", 1100)}<table:table-cell table:number-columns-repeated="15000"/></table:table-row>`;
		const sheet = readOdf(content(`<office:spreadsheet><table:table table:name="S">${rows}${filler}</table:table></office:spreadsheet>`));
		expect(sheet.units[0]?.range).toBe("A1:APH10002");
		expect(sheet.units[0]?.cells).toBe(10001 + 1100);

		const text = readOdf(content(`<office:text><table:table><table:table-row table:number-rows-repeated="3">${cell("a", 70)}<table:table-cell table:number-columns-repeated="16000"/></table:table-row>${filler}</table:table></office:text>`));
		const table = text.units.map((u) => u.md).join("\n").split("\n").filter((l) => l.startsWith("|"));
		expect(table).toHaveLength(4);
		expect(table[0]?.split("|").length).toBe(72);
	});
});

describe("OpenDocument repeats kept as runs", () => {
	const ods = (rows: string) => zip({ "mimetype": "application/vnd.oasis.opendocument.spreadsheet", "content.xml": `<office:document-content><office:body><office:spreadsheet><table:table table:name="S">${rows}</table:table></office:spreadsheet></office:body></office:document-content>` });
	const str = (text: string, attrs = "") => `<table:table-cell office:value-type="string"${attrs}><text:p>${text}</text:p></table:table-cell>`;
	const num = (v: number, attrs = "") => `<table:table-cell office:value-type="float" office:value="${v}"${attrs}/>`;
	const row = (cells: string, repeat = 1) => `<table:table-row table:number-rows-repeated="${repeat}">${cells}</table:table-row>`;

	test("one cell repeated across every column and row prints a budgeted table and its pointer at once", async () => {
		const file = await input("bomb.ods", ods(row(str("x", ' table:number-columns-repeated="16384"'), 1048576)));
		const start = performance.now();
		const out = await run([file]);
		expect(performance.now() - start).toBeLessThan(2000);
		expect(out).toMatch(/^bomb\.ods · 1 sheet · ~\d+k tokens\n\n\[sheet S\] A1:XFD1048576, 17179869184 cells\n\tA\tB\tC\t/);
		expect(out).toMatch(/…\n\n\[more: --budget 12000 \| --find TEXT \| full text: .+document\.md\]$/);
		expect(tokens(`${out}\n`)).toBeLessThanOrEqual(6000);
		// The full text file writes each run once instead of seventeen billion cells.
		const full = readFileSync(/full text: (.+)\]$/.exec(out)?.[1] as string, "utf8");
		expect(full).toBe("[sheet S] A1:XFD1048576, 17179869184 cells\ncells by range:\nA1:XFD1048576\tx\n");
		expect(await run([file, "--range", "XFC1048575:XFD1048576"])).toBe("[sheet S] XFC1048575:XFD1048576, 4 cells\n\tXFC\tXFD\n1048575\tx\tx\n1048576\tx\tx");
		const found = await run([file, "--find", "x", "--budget", "200"]);
		expect(found).toStartWith("[sheet S]\nA1: x\nB1: x\n");
		expect(found).toMatch(/\n\[171798\d+ more matches: grep .+\]$/);
	});

	test("a value filled down a whole column prints its dimension, first rows, far end and formula", async () => {
		const rows = row(str("n") + str("double")) + row(num(7) + num(14, ' table:formula="of:=[.A2]*2"'), 1048575);
		const file = await input("fill.ods", ods(rows));
		const start = performance.now();
		const out = await run([file]);
		expect(performance.now() - start).toBeLessThan(2000);
		expect(out).toContain("[sheet S] A1:B1048576, 2097152 cells\n\tA\tB\n1\tn\tdouble\n2\t7\t14\n3\t7\t14\n");
		expect(out).toMatch(/\[more: --part "S" --range A\d+:B1048576 \| --find TEXT \| full text: /);
		// Every repeat of the row holds the same text, which reads A2 wherever it sits, so A2 prints as A$2.
		expect(await run([file, "--range", "A1048575:B1048576"])).toBe("[sheet S] A1048575:B1048576, 4 cells\n\tA\tB\n1048575\t7\t14\n1048576\t7\t14\nformulas:\nB2:B1048576 =A$2*2");
	});

	test("a repeated formula is not shifted: its references are made absolute along the repeated axes", () => {
		const f = (text: string, attrs = "") => num(2, ` table:formula="${text}"${attrs}`);
		const rows =
			row(num(1) + f("of:=[.A1]*2")) +
			row(num(1) + f("of:=[.A2]*2", ' table:number-columns-repeated="2"'), 1000000) +
			row(f("of:=[.A1]+[.$C$1]+SUM([.A2:.B9])+[$Other.A3]+SUM([.A:.A])+MyName", ' table:number-columns-repeated="3"')) +
			row(f("of:=[.D1]+[.$C$1]+SUM([.A2:.B9])", ""), 3) +
			row(f("msoxl:=A2*2"), 2);
		const sheet = readOdf(ods(rows)).units[0];
		expect(sheet?.range).toBe("A1:C1000007");
		expect(sheet?.grid?.extra).toEqual([
			"formulas:",
			"B1 =A1*2",
			"B2:C1000001 =$A$2*2",
			"A1000002:C1000002 =$A1+$C$1+SUM($A2:$B9)+Other!$A3+SUM([.$A:.$A])+MyName",
			"A1000003:A1000005 =D$1+$C$1+SUM(A$2:B$9)",
			"same formula in each cell:",
			"A1000006:A1000007 =A2*2",
		]);
	});

	test("--find reaches a value after a long run", async () => {
		const file = await input("needle.ods", ods(row(num(7), 1048575) + row(str("needle"))));
		const start = performance.now();
		expect(await run([file, "--find", "needle"])).toBe("[sheet S]\nA1048576: needle");
		expect(performance.now() - start).toBeLessThan(2000);
	});

	test("a text table too large to write out prints each run once and lists the repeats", () => {
		const content = `<office:document-content><office:body><office:text><table:table>${row(`<table:table-cell table:number-columns-repeated="16384"><text:p>x</text:p></table:table-cell>`, 1048576)}</table:table></office:text></office:body></office:document-content>`;
		const start = performance.now();
		const doc = readOdf(zip({ "mimetype": "application/vnd.oasis.opendocument.text", "content.xml": content }));
		expect(performance.now() - start).toBeLessThan(2000);
		expect(doc.units[0]?.md).toBe("| x |\n|---|\n\nrepeated: row 1 1048576 times, row 1 cell 1 16384 times");
	});
});

describe("ZIP64 inputs", () => {
	test("an XLSX re-zipped as ZIP64 reads the same as the original", async () => {
		for (const args of [[], ["--range", "A1:B2"], ["--find", "anton"]]) {
			const a = await run([fixture("tables.xlsx"), ...args]);
			const b = await run([fixture("tables-zip64.xlsx"), ...args]);
			expect(b.replace("tables-zip64.xlsx", "tables.xlsx").replace(/full text: \S+/g, "")).toBe(a.replace(/full text: \S+/g, ""));
		}
	});

	test("a zip over the in-memory limit is read from the file by offset", async () => {
		const file = fixture("tables-zip64.xlsx");
		const found = await inspect(file, () => {
			throw new Error("read whole");
		}, 100);
		expect(found).toMatchObject({ format: "office", ext: "xlsx" });
		expect(found.bytes.length).toBe(0);
		expect(found.hash).toBe(await hashFile(file));
		expect(readOffice(found.zip as Zip, "xlsx")).toEqual(readOffice(readFileSync(file), "xlsx"));
	});
});
