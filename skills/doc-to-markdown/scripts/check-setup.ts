#!/usr/bin/env bun
// Verifies the installed packages: PDF reading through MuPDF and OCR through tesseract.js.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { cacheRoot } from "./doc-to-markdown.ts";
import { modelPath } from "./lib/media.ts";

// Builds a two-page PDF in memory: page 1 has native text, page 2 is a picture of that text.
async function samplePdf(): Promise<Uint8Array> {
	const mupdf = await import("mupdf");
	const pdf = new mupdf.PDFDocument();
	const font = pdf.addSimpleFont(new mupdf.Font("Helvetica"));
	const box: [number, number, number, number] = [0, 0, 400, 100];
	const textPage = pdf.addPage(box, 0, { Font: { F1: font } }, "BT /F1 24 Tf 20 40 Td (Setup recognizes this sentence.) Tj ET");
	pdf.insertPage(-1, textPage);
	const picture = pdf.loadPage(0).toPixmap(mupdf.Matrix.scale(4, 4), mupdf.ColorSpace.DeviceGray, false, true);
	const image = pdf.addImage(new mupdf.Image(picture));
	pdf.insertPage(-1, pdf.addPage(box, 0, { XObject: { Im1: image } }, "q 400 0 0 100 0 0 cm /Im1 Do Q"));
	return new Uint8Array(pdf.saveToBuffer("").asUint8Array());
}

try {
	const { readPdf } = await import("./lib/pdf.ts");
	const doc = await readPdf(await samplePdf(), "auto");
	const native = doc.units.find((u) => !u.ocr)?.md ?? "";
	if (!/recognizes this sentence/.test(native)) throw new Error(`PDF text returned unexpected text: ${native.slice(0, 80)}`);
	const ocr = doc.units.find((u) => u.ocr)?.md ?? "";
	if (!/recognizes this sentence/.test(ocr)) throw new Error(`OCR returned unexpected text: ${ocr.slice(0, 80)}`);
	const data = join(dirname(require.resolve("@tesseract.js-data/eng/package.json")), "4.0.0_best_int", "eng.traineddata.gz");
	if (!existsSync(data)) throw new Error(`missing OCR data ${data}`);
	console.log("doc-to-markdown setup verified: PDF text and OCR work.");
	const speech = [Bun.which("ffmpeg") ? "" : "ffmpeg", Bun.which("whisper-cli") || Bun.which("whisper-cpp") ? "" : "whisper-cli", existsSync(modelPath(cacheRoot())) ? "" : "speech model (bun run setup:speech)"].filter(Boolean);
	if (speech.length) console.log(`Audio and video are optional and need: ${speech.join(", ")}.`);
} catch (error) {
	console.error(`doc-to-markdown setup failed: ${error instanceof Error ? error.message : String(error)}`);
	console.error("From the repository root, run bun run setup.");
	process.exitCode = 1;
}
