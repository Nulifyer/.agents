// PDF text, headings, OCR of scanned pages, and page images, through the MuPDF WASM package.
import * as mupdf from "mupdf";
import { type Doc, newDoc, type OutlineItem, type Unit } from "./doc.ts";
import { closeOcr, ocr } from "./ocr.ts";

type Line = { text: string; size: number; x: number; y: number; w: number };
type Block = { lines: Line[]; x: number; w: number; image?: boolean; area?: number };
type StextJson = {
	blocks?: {
		type: string;
		bbox: { x: number; y: number; w: number; h: number };
		lines?: { bbox: { x: number; y: number; w: number; h: number }; font?: { size?: number }; text?: string }[];
	}[];
};

const WEAK_PAGE_CHARS = 30;
const OCR_DPI = 200;
// Claude 4.7 and later keep images up to 2576 px on the long edge and 4,784 image tokens.
export const MAX_EDGE = 2576;
export const MAX_IMAGE_TOKENS = 4784;
const imageTokens = (w: number, h: number) => Math.ceil(w / 28) * Math.ceil(h / 28);

const repairNotes: string[] = [];
mupdf.setLog({
	error: (m: string) => repairNotes.push(m),
	warning: (m: string) => {
		if (/repair|broken xref|object out of range/i.test(m)) repairNotes.push(m);
	},
});

export function open(bytes: Uint8Array, magic = "application/pdf"): mupdf.Document {
	const doc = mupdf.Document.openDocument(bytes, magic);
	if (doc.needsPassword()) throw new Error("the PDF is password-protected");
	return doc;
}

function pageBlocks(page: mupdf.Page): Block[] {
	const st = JSON.parse(page.toStructuredText("preserve-whitespace,preserve-images").asJSON()) as StextJson;
	return (st.blocks ?? []).map((b) =>
		b.type === "image"
			? { lines: [], x: b.bbox.x, w: b.bbox.w, image: true, area: b.bbox.w * b.bbox.h }
			: {
					x: b.bbox.x,
					w: b.bbox.w,
					lines: (b.lines ?? []).map((l) => ({ text: (l.text ?? "").replace(/\s+$/, ""), size: Math.round((l.font?.size ?? 0) * 2) / 2, x: l.bbox.x, y: l.bbox.y, w: l.bbox.w })).filter((l) => l.text.trim()),
				},
	);
}

// A running header or footer repeats its exact text, or is a page number that keeps the same offset from the page index.
const PAGE_NUMBER = /^(?:page\s+)?[-–(\s]*(\d{1,5})[-–)\s]*(?:(?:of|\/)\s*\d{1,5})?$/i;
const edgeKey = (s: string, page: number) => {
	const t = s.replace(/\s+/g, " ").trim();
	const n = PAGE_NUMBER.exec(t)?.[1];
	return n === undefined ? t.toLowerCase() : `\0page ${Number(n) - page}`;
};
const chars = (blocks: Block[]) => blocks.reduce((n, b) => n + b.lines.reduce((m, l) => m + l.text.replace(/\s/g, "").length, 0), 0);

export async function readPdf(bytes: Uint8Array, mode: "auto" | "off" | "force"): Promise<Doc> {
	repairNotes.length = 0;
	const pdf = open(bytes);
	const out = newDoc();
	const count = pdf.countPages();
	const pages: { blocks: Block[]; area: number }[] = [];
	for (let i = 0; i < count; i++) {
		const page = pdf.loadPage(i);
		const [x0, y0, x1, y1] = page.getBounds();
		pages.push({ blocks: pageBlocks(page), area: (x1 - x0) * (y1 - y0) });
	}
	// Body text size is the size carrying the most characters; larger short blocks become headings.
	const bySize = new Map<number, number>();
	for (const p of pages) for (const b of p.blocks) for (const l of b.lines) bySize.set(l.size, (bySize.get(l.size) ?? 0) + l.text.length);
	const body = [...bySize].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
	const isHeading = (b: Block) => b.lines.length > 0 && b.lines.length <= 3 && b.lines.every((l) => l.size >= body * 1.12) && b.lines.map((l) => l.text).join(" ").length <= 150;
	const headingSizes = [...new Set(pages.flatMap((p) => p.blocks.filter(isHeading).map((b) => Math.max(...b.lines.map((l) => l.size)))))].sort((a, b) => b - a);
	const level = (size: number) => Math.min(headingSizes.indexOf(size) + 1, 3);
	// Running headers and footers repeat at the top or bottom of many pages.
	const edgeCount = new Map<string, number>();
	const edges = (p: { blocks: Block[] }, i: number) => {
		const lines = p.blocks.flatMap((b) => b.lines).sort((a, b) => a.y - b.y);
		return [...new Set([...lines.slice(0, 2), ...lines.slice(-2)].map((l) => edgeKey(l.text, i)))];
	};
	for (const [i, p] of pages.entries()) for (const e of edges(p, i)) edgeCount.set(e, (edgeCount.get(e) ?? 0) + 1);
	const running = new Set([...edgeCount].filter(([, n]) => count >= 4 && n >= Math.max(3, count * 0.4)).map(([s]) => s));
	const ocrPages: number[] = [];
	for (const [i, p] of pages.entries()) {
		const weak = chars(p.blocks) < WEAK_PAGE_CHARS;
		const unit: Unit = { kind: "page", n: i + 1, md: "" };
		out.units.push(unit);
		if (mode === "force" || (mode === "auto" && weak && p.blocks.some((b) => b.image))) {
			const text = (await ocr(renderPng(pdf.loadPage(i), OCR_DPI / 72))).text;
			if (text || mode === "force") {
				unit.md = text;
				unit.ocr = true;
				ocrPages.push(i + 1);
				continue;
			}
		}
		const parts: string[] = [];
		const lines = p.blocks.flatMap((b) => b.lines);
		const top = new Set(lines.sort((a, b) => a.y - b.y).filter((_, j, a) => j < 2 || j >= a.length - 2));
		for (const b of p.blocks) {
			if (b.image) {
				if ((b.area ?? 0) >= p.area * 0.1) parts.push("[image]");
				continue;
			}
			const kept = b.lines.filter((l) => !(top.has(l) && running.has(edgeKey(l.text, i))));
			if (!kept.length) continue;
			const text = joinLines(kept, b);
			if (isHeading({ ...b, lines: kept })) parts.push(`${"#".repeat(level(Math.max(...kept.map((l) => l.size))))} ${text.replace(/\s*\n\s*/g, " ")}`);
			else parts.push(text);
		}
		unit.md = parts.join("\n\n");
	}
	await closeOcr();
	const outline = pdf.loadOutline();
	if (outline) {
		const items = outlineItems(outline, (uri) => pdf.resolveLink(uri));
		if (items.length) out.outline = items;
	}
	if (ocrPages.length) out.meta.push(`OCR: ${ranges(ocrPages)}`);
	const empty = out.units.filter((u) => !u.md.replace(/\[image\]/g, "").trim()).map((u) => u.n);
	if (empty.length) out.meta.push(`! no text on pages ${ranges(empty)}${mode === "off" ? "; try --ocr auto" : ""}`);
	if (repairNotes.length) out.meta.push(`! damaged PDF: ${repairNotes[0]}`);
	return out;
}

type PdfOutline = { title?: string; page?: number; uri?: string; down?: PdfOutline[] };

// Every level of the bookmarks, in order. Each list is walked with its own stack, so a deep outline cannot overflow
// the call stack, and bookmarks are a tree in mupdf, so the walk ends.
export function outlineItems(outline: PdfOutline[], resolveLink: (uri: string) => number): OutlineItem[] {
	const items: OutlineItem[] = [];
	const stack: { list: PdfOutline[]; index: number }[] = [{ list: outline, index: 0 }];
	while (stack.length) {
		const top = stack.at(-1) as { list: PdfOutline[]; index: number };
		const o = top.list[top.index++];
		if (!o) {
			stack.pop();
			continue;
		}
		const page = o.page ?? (o.uri ? resolveLink(o.uri) : -1);
		if (o.title && page >= 0) items.push({ level: stack.length, title: o.title.trim(), page: page + 1 });
		if (o.down?.length) stack.push({ list: o.down, index: 0 });
	}
	return items;
}

// Wrapped lines join into one paragraph; short lines such as list items and code keep their breaks.
function joinLines(lines: Line[], b: Block): string {
	let s = "";
	for (const [i, l] of lines.entries()) {
		const text = l.text.trim().replace(/(?:\s*\.){4,}\s*/g, " … ");
		if (i === 0) {
			s = text;
			continue;
		}
		const prev = lines[i - 1] as Line;
		const wrapped = prev.x + prev.w >= b.x + b.w * 0.8 && !/[:;]$/.test(s);
		if (wrapped && /\p{Ll}-$/u.test(s) && /^\p{Ll}/u.test(text)) s = s.slice(0, -1) + text;
		else s += (wrapped ? " " : "\n") + text;
	}
	return s;
}

export const ranges = (ns: number[]): string => {
	const out: string[] = [];
	for (let i = 0; i < ns.length; ) {
		let j = i;
		while (j + 1 < ns.length && (ns[j + 1] as number) === (ns[j] as number) + 1) j++;
		out.push(i === j ? `${ns[i]}` : `${ns[i]}-${ns[j]}`);
		i = j + 1;
	}
	return out.join(", ");
};

function renderPng(page: mupdf.Page, scale: number): Uint8Array {
	const [x0, y0, x1, y1] = page.getBounds();
	const s = Math.min(scale, 5000 / Math.max(x1 - x0, y1 - y0));
	return page.toPixmap(mupdf.Matrix.scale(s, s), mupdf.ColorSpace.DeviceGray, false, true).asPNG();
}

// The largest scale at which a w x h point region stays within the model's image limit.
export function fitScale(w: number, h: number): number {
	let s = MAX_EDGE / Math.max(w, h);
	while (imageTokens(Math.ceil(w * s), Math.ceil(h * s)) > MAX_IMAGE_TOKENS) s *= 0.99;
	return s;
}

export type Crop = [number, number, number, number];

// Renders a page, or a fractional region of it, at the largest size the model sees without downscaling.
export function renderPage(doc: mupdf.Document, n: number, crop?: Crop): { png: Uint8Array; w: number; h: number } {
	const page = doc.loadPage(n - 1);
	const [x0, y0, x1, y1] = page.getBounds();
	const [l, t, r, b] = crop ?? [0, 0, 1, 1];
	const region = [x0 + (x1 - x0) * l, y0 + (y1 - y0) * t, x0 + (x1 - x0) * r, y0 + (y1 - y0) * b] as const;
	const s = Math.min(fitScale(region[2] - region[0], region[3] - region[1]), 600 / 72);
	const box: [number, number, number, number] = [Math.floor(region[0] * s), Math.floor(region[1] * s), Math.ceil(region[2] * s), Math.ceil(region[3] * s)];
	const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, box, false);
	pix.clear(255);
	const dev = new mupdf.DrawDevice(mupdf.Matrix.scale(s, s), pix);
	page.run(dev, mupdf.Matrix.identity);
	dev.close();
	return { png: pix.asPNG(), w: pix.getWidth(), h: pix.getHeight() };
}

// Tiles page thumbnails into one image within the model's limit, in reading order.
export function thumbnails(doc: mupdf.Document, pages: number[]): { png: Uint8Array; cols: number; w: number; h: number } {
	const [x0, y0, x1, y1] = doc.loadPage((pages[0] as number) - 1).getBounds();
	const aspect = (y1 - y0) / (x1 - x0);
	const gap = 6;
	let best = { cols: 1, tw: 0 };
	for (let cols = 1; cols <= pages.length; cols++) {
		const rows = Math.ceil(pages.length / cols);
		let tw = Math.floor((MAX_EDGE - gap * (cols - 1)) / cols);
		while (tw > 8) {
			const th = Math.ceil(tw * aspect);
			const W = cols * tw + gap * (cols - 1);
			const H = rows * th + gap * (rows - 1);
			if (H <= MAX_EDGE && imageTokens(W, H) <= MAX_IMAGE_TOKENS) break;
			tw--;
		}
		if (tw > best.tw) best = { cols, tw };
	}
	const { cols, tw } = best;
	const th = Math.ceil(tw * aspect);
	const rows = Math.ceil(pages.length / cols);
	const W = cols * tw + gap * (cols - 1);
	const H = rows * th + gap * (rows - 1);
	const sheet = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, W, H], false);
	sheet.clear(160);
	pages.forEach((n, i) => {
		const page = doc.loadPage(n - 1);
		const [px0, py0, px1, py1] = page.getBounds();
		const s = Math.min(tw / (px1 - px0), th / (py1 - py0));
		const ox = (i % cols) * (tw + gap);
		const oy = Math.floor(i / cols) * (th + gap);
		const tile = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [ox, oy, ox + tw, oy + th], false);
		tile.clear(255);
		const dev = new mupdf.DrawDevice(mupdf.Matrix.concat(mupdf.Matrix.translate(-px0, -py0), mupdf.Matrix.concat(mupdf.Matrix.scale(s, s), mupdf.Matrix.translate(ox, oy))), tile);
		page.run(dev, mupdf.Matrix.identity);
		dev.close();
		const src = tile.getPixels();
		const dst = sheet.getPixels();
		const ts = tile.getStride();
		const ss = sheet.getStride();
		for (let y = 0; y < th; y++) dst.set(src.subarray(y * ts, y * ts + tw * 3), (oy + y) * ss + ox * 3);
	});
	return { png: sheet.asPNG(), cols, w: W, h: H };
}

// A standalone scan or photo of a document: OCR the image as one page, or each page of a multi-page TIFF.
export async function readScan(bytes: Uint8Array, ext: string, mode: "auto" | "off" | "force"): Promise<Doc> {
	if (mode === "off") throw new Error("an image has text only through OCR; view the image directly or use --ocr auto");
	const webp = /^RIFF.{4}WEBP/s.test(Buffer.from(bytes.subarray(0, 12)).toString("latin1"));
	// MuPDF decodes the image first, so a damaged file fails with one clear line instead of inside the OCR worker.
	let pages: Uint8Array[] = [bytes];
	if (!webp) {
		try {
			const img = new mupdf.Image(bytes);
			const tiff = /^(49492a00|4d4d002a)/.test(Buffer.from(bytes.subarray(0, 4)).toString("hex"));
			const doc = tiff ? mupdf.Document.openDocument(bytes, "image/tiff") : undefined;
			const count = doc?.countPages() ?? 1;
			if (doc && count > 1) {
				const scale = (img.getXResolution() || 72) / 72;
				pages = Array.from({ length: count }, (_, i) => renderPng(doc.loadPage(i), scale));
			}
		} catch (error) {
			throw new Error(`OCR could not read the image (${error instanceof Error ? error.message : String(error)}); the file may be damaged or not a .${ext || "image"} file: open it in an image viewer, or re-export it as PNG`);
		}
	}
	const out = newDoc();
	const low: number[] = [];
	let worst = 100;
	try {
		for (const [i, page] of pages.entries()) {
			const r = await ocr(page);
			out.units.push({ kind: "page", n: i + 1, ocr: true, md: r.text });
			if (r.text && r.confidence < 60) {
				low.push(i + 1);
				worst = Math.min(worst, r.confidence);
			}
		}
	} finally {
		await closeOcr();
	}
	const empty = out.units.filter((u) => !u.md).map((u) => u.n);
	if (empty.length === pages.length) out.meta.push("! OCR found no text; view the image directly");
	else {
		if (empty.length) out.meta.push(`! OCR found no text on pages ${ranges(empty)}`);
		if (low.length) out.meta.push(`! low OCR confidence${pages.length > 1 ? ` on pages ${ranges(low)}` : ""} (${Math.round(worst)}%); check against the image`);
	}
	return out;
}
