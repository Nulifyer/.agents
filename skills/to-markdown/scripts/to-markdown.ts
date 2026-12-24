#!/usr/bin/env bun
// Reads a local document and prints it as token-lean Markdown. Conversions are cached by content hash.
import { constants } from "node:buffer";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { Doc } from "./lib/doc.ts";
import type { Crop } from "./lib/pdf.ts";
import { DEFAULT_BUDGET, fullText, parsePart, render } from "./lib/output.ts";
import { skillTempDir } from "../../../lib/temp.ts";
import { openZip, openZipFile, type Zip } from "../../../lib/zip.ts";

const READER_VERSION = "2.3";
const CACHE_ENTRIES = 100;
const MIN_BUDGET = 200;
// A sheet kept as runs is written out in full in document.md up to this many times the input's size plus a million
// characters, the zip guard's ratio. Past that its runs are written once each, so a tiny file cannot fill the disk.
const FULL_TEXT_RATIO = 200;

const USAGE = `Usage: bun scripts/to-markdown.ts <file> [options]
  --part SPEC     pages, slides, sections or sheets: 3, 2-5, 1,4, 7- or a sheet name (alias --pages)
  --range A1:H50  cells of a sheet (with --part NAME, or the first sheet)
  --find TEXT     matching lines or cells, case-insensitive
  --budget N      approximate token limit for the output (default ${DEFAULT_BUDGET}, at least ${MIN_BUDGET})
  --ocr MODE      auto (weak PDF pages and scans), force (every PDF page), off
  --render SPEC   save page images (PDF, EPUB, scans other than WebP) sized to the model's image limit; not with --part, --range or --find
  --crop L,T,R,B  with --render: a region as page fractions, e.g. 0,0.5,1,1 for the bottom half
  --contents      print only the header and the outline (bookmarks, chapters, headings, slides or sheets) with sizes
  --thumbnails    save one contact sheet of the pages (or --part) to choose pages to view
  --refresh       convert again instead of using the cache`;

export type Options = {
	file: string;
	part?: string;
	range?: string;
	find?: string;
	budget?: number;
	ocr: "auto" | "off" | "force";
	render?: string;
	crop?: Crop;
	contents?: boolean;
	thumbnails?: boolean;
	refresh: boolean;
};

export function parseArgs(argv: string[]): Options | "help" {
	const o: Partial<Options> & { ocr: Options["ocr"]; refresh: boolean } = { ocr: "auto", refresh: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i] as string;
		const value = () => {
			const v = argv[++i];
			if (v === undefined) throw new Error(`${a} needs a value`);
			return v;
		};
		if (a === "-h" || a === "--help") return "help";
		else if (a === "--part" || a === "--pages") o.part = value();
		else if (a === "--range") o.range = value();
		else if (a === "--find") o.find = value();
		else if (a === "--budget") {
			o.budget = Number(value());
			if (!Number.isInteger(o.budget) || o.budget < MIN_BUDGET) throw new Error(`--budget must be a whole number of at least ${MIN_BUDGET}`);
		} else if (a === "--ocr") {
			const v = value();
			if (v !== "auto" && v !== "off" && v !== "force") throw new Error("--ocr must be auto, off or force");
			o.ocr = v;
		} else if (a === "--render") o.render = value();
		else if (a === "--crop") {
			const c = value().split(",").map(Number);
			const [l, t, r, b] = c;
			if (c.length !== 4 || c.some((n) => !(n >= 0 && n <= 1)) || !((l as number) < (r as number) && (t as number) < (b as number))) throw new Error("--crop needs four fractions L,T,R,B between 0 and 1, with L < R and T < B");
			o.crop = c as Crop;
		} else if (a === "--contents") o.contents = true;
		else if (a === "--thumbnails") o.thumbnails = true;
		else if (a === "--refresh") o.refresh = true;
		else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
		else if (o.file) throw new Error(`unexpected argument ${a}`);
		else o.file = a;
	}
	if (!o.file) throw new Error("no file given");
	if (o.crop && !o.render) throw new Error("--crop needs --render");
	if (o.contents && (o.part || o.range || o.find || o.render || o.thumbnails)) throw new Error("--contents lists the whole document; use it alone or with --budget");
	if (o.render && (o.part || o.range || o.find)) throw new Error("--render takes its own page list, such as --render 2-5; drop --part, --range and --find, or run them as a separate call");
	if (o.thumbnails && (o.range || o.find)) throw new Error("--thumbnails takes pages with --part only; drop --range and --find");
	return o as Options;
}

export type Format = "office" | "odf" | "epub" | "pdf" | "cfb" | "rtf" | "email" | "html" | "image" | "media";
const MEDIA = /^(wav|mp3|m4a|aac|flac|ogg|oga|opus|wma|mp4|m4v|mkv|mov|webm|avi|wmv|mpeg|mpg)$/;
const VIDEO = /^(mp4|m4v|mkv|mov|webm|avi|wmv|mpeg|mpg)$/;
const TEXTLIKE = /^(txt|md|markdown|csv|tsv|json|jsonl|xml|yaml|yml|toml|ini|log|svg|[ch](pp)?|cs|go|rs|py|js|ts|tsx|jsx|java|kt|rb|php|sh|ps1|sql)$/;

export function detect(bytes: Uint8Array, ext: string): { format: Format; ext: string } {
	if (!bytes.length) throw new Error("the file is empty (0 bytes): check that it was saved or copied completely");
	// Padded so short files can be read past their end without a bounds error.
	const head = Buffer.alloc(64);
	head.set(bytes.subarray(0, 64));
	const ascii = head.toString("latin1", 0, Math.min(64, bytes.length));
	if (ascii.startsWith("%PDF") || (ascii.includes("%PDF-") && ext === "pdf")) return { format: "pdf", ext: "pdf" };
	if (head.readUInt32BE(0) === 0xd0cf11e0) return { format: "cfb", ext };
	if (ascii.startsWith("{\\rtf")) return { format: "rtf", ext: "rtf" };
	if (head.readUInt32BE(0) === 0x504b0304) return detectZip(zipNames(bytes), ascii, ext);
	const hex = head.toString("hex", 0, Math.min(64, bytes.length));
	if (/^(89504e47|ffd8ff|47494638|49492a00|4d4d002a)/.test(hex) || /^RIFF.{4}WEBP/s.test(ascii)) return { format: "image", ext };
	if (MEDIA.test(ext) || /^(RIFF.{4}WAVE|fLaC|OggS|.{4}ftyp)/s.test(ascii) || hex.startsWith("1a45dfa3")) return { format: "media", ext };
	// Below here the signatures are weak (two letters, a header-like first line), so a text extension wins.
	if (TEXTLIKE.test(ext)) throw new Error(`.${ext} is a text format: read it directly`);
	if (hex.startsWith("424d") && bytes.length >= 26) return { format: "image", ext };
	if (ascii.startsWith("ID3")) return { format: "media", ext };
	if (ext === "eml" || ext === "mht" || ext === "mhtml" || /^(Received|Return-Path|From|MIME-Version|Delivered-To|Message-ID|X-[\w-]+|Date|Subject|To):/i.test(ascii)) return { format: "email", ext };
	if (/^(html?|xhtml)$/.test(ext)) return { format: "html", ext };
	if (bytes.length < 16) throw new Error(`the file is too short (${bytes.length} byte${bytes.length === 1 ? "" : "s"}) to be a document: check that it was saved or copied completely`);
	throw new Error(`unrecognised file type${ext ? ` .${ext}` : ""}`);
}

// A zip's format from its entry names and its first bytes (ascii).
function detectZip(names: string[], ascii: string, ext: string): { format: Format; ext: string } {
	if (names.includes("[Content_Types].xml") || names.includes("_rels/.rels")) {
		const kind = names.some((n) => n.startsWith("word/")) ? "docx" : names.some((n) => n.startsWith("ppt/")) ? "pptx" : names.some((n) => n.startsWith("xl/")) ? "xlsx" : "";
		if (kind) return { format: "office", ext: ext.startsWith(kind.slice(0, 3)) ? ext : kind };
	}
	const mime = ascii.slice(30, 64);
	if (mime.startsWith("mimetypeapplication/epub+zip")) return { format: "epub", ext: "epub" };
	if (mime.startsWith("mimetypeapplication/vnd.oasis.opendocument")) return { format: "odf", ext };
	if (names.includes("META-INF/container.xml")) return { format: "epub", ext: "epub" };
	if (names.includes("content.xml")) return { format: "odf", ext };
	throw new Error("this zip archive is not an Office, OpenDocument or EPUB file");
}

// Lists entry names from the zip central directory without inflating anything.
function zipNames(bytes: Uint8Array): string[] {
	return openZip(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).names;
}

async function convert(input: Input, o: Options): Promise<Doc> {
	const { bytes, format, ext } = input;
	const zip = input.zip ?? bytes;
	switch (format) {
		case "office":
			return (await import("./lib/office.ts")).readOffice(zip, ext);
		case "odf":
			return (await import("./lib/odf.ts")).readOdf(zip);
		case "epub":
			return (await import("./lib/epub.ts")).readEpub(zip);
		case "cfb":
			return (await import("./lib/legacy.ts")).readLegacy(bytes, ext);
		case "rtf":
			return (await import("./lib/rtf.ts")).readRtf(bytes);
		case "email":
			return (await import("./lib/email.ts")).readEml(bytes);
		case "html":
			return (await import("./lib/html.ts")).readHtmlPage(bytes);
		case "pdf":
			return (await import("./lib/pdf.ts")).readPdf(bytes, o.ocr);
		case "media":
			return (await import("./lib/media.ts")).readMedia(resolve(o.file), VIDEO.test(ext), modelRoot());
		case "image":
			return (await import("./lib/pdf.ts")).readScan(bytes, ext, o.ocr);
		default:
			throw new Error(`${format} files are not supported yet`);
	}
}

// Conversions are generated files, so they go under the system temp folder, which the system clears.
export function cacheRoot(): string {
	const env = process.env["TO_MARKDOWN_CACHE_DIR"];
	return env ? resolve(env) : skillTempDir("to-markdown");
}

// The speech model is a setup download, not a generated file: it stays with the repository, in a folder git ignores,
// so a restart does not cost a 190 MB download.
export function modelRoot(): string {
	return resolve(import.meta.dir, "../../../downloads/to-markdown");
}

// The cache folder name for one conversion. A transcript also depends on the speech model, so installing another model converts again.
export async function cacheKey(hash: string, format: Format, ocr: Options["ocr"]): Promise<string> {
	const model = format === "media" ? basename((await import("./lib/media.ts")).modelPath(modelRoot())) : "";
	return createHash("sha256").update(`${hash}\0${READER_VERSION}\0${ocr}${model ? `\0${model}` : ""}`).digest("hex").slice(0, 24);
}

// A recording is not held in memory: it is hashed as a stream and ffmpeg reads the file itself. Nor is a zip too
// large for one Buffer: zip reads its directory and entries from the file by offset, and bytes is empty.
type Input = { bytes: Uint8Array; format: Format; ext: string; hash: string; size: number; zip?: Zip };

const HEAD_BYTES = 64 * 1024;

export async function hashFile(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

// `readWhole` and `wholeLimit` are injectable so tests can prove a recording, or a zip over the limit, is never read whole.
export async function inspect(path: string, readWhole: (path: string) => Promise<Uint8Array> = readFile, wholeLimit = constants.MAX_LENGTH): Promise<Input> {
	const info = await stat(path);
	if (!info.isFile()) throw new Error(`${path} is not a file`);
	const ext = extname(path).slice(1).toLowerCase();
	const file = await open(path, "r");
	const head = new Uint8Array(Math.min(info.size, HEAD_BYTES));
	try {
		await file.read(head, 0, head.length, 0);
	} finally {
		await file.close();
	}
	// Only a zip needs the whole file to be recognised. Every other signature lies in the first bytes.
	const isZip = head.length >= 4 && Buffer.from(head).readUInt32BE(0) === 0x504b0304;
	if (!isZip) {
		const found = detect(head, ext);
		if (found.format === "media") return { bytes: new Uint8Array(), ...found, hash: await hashFile(path), size: info.size };
	} else if (info.size > wholeLimit) {
		const zip = openZipFile(path);
		const found = detectZip(zip.names, Buffer.from(head.subarray(0, 64)).toString("latin1"), ext);
		return { bytes: new Uint8Array(), ...found, hash: await hashFile(path), size: info.size, zip };
	}
	const bytes = new Uint8Array(await readWhole(path));
	const { format, ext: kind } = detect(bytes, ext);
	return { bytes, format, ext: kind, hash: createHash("sha256").update(bytes).digest("hex"), size: info.size };
}

async function load(input: Input, o: Options): Promise<{ doc: Doc; dir: string }> {
	const ocr = input.format === "office" && o.ocr !== "force" ? "auto" : o.ocr;
	const root = cacheRoot();
	const dir = join(root, await cacheKey(input.hash, input.format, ocr));
	if (!o.refresh && existsSync(join(dir, "doc.json"))) {
		const now = new Date();
		await utimes(dir, now, now).catch(() => {});
		const doc = JSON.parse(await readFile(join(dir, "doc.json"), "utf8")) as Doc;
		return { doc: { ...doc, files: new Map() }, dir };
	}
	const doc = await convert(input, { ...o, ocr });
	await mkdir(root, { recursive: true });
	const tmp = `${dir}.${process.pid}.tmp`;
	await rm(tmp, { recursive: true, force: true });
	await mkdir(join(tmp, "images"), { recursive: true });
	for (const [name, data] of doc.files) {
		const file = join(tmp, name.includes("/") ? name : join("images", name));
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, data);
	}
	await writeFile(join(tmp, "doc.json"), JSON.stringify({ ...doc, files: undefined }));
	await writeFile(join(tmp, "document.md"), `${fullText(doc, FULL_TEXT_RATIO * input.size + 1e6)}\n`);
	await rm(dir, { recursive: true, force: true });
	await rename(tmp, dir);
	await prune(root);
	return { doc, dir };
}

const MAGIC: Partial<Record<Format, string>> = { pdf: "application/pdf", epub: "application/epub+zip" };
const THUMBNAILS_MAX = 36;

// Saves page images and prints one line per file.
async function renderImages(input: Input, o: Options): Promise<string> {
	const pdf = await import("./lib/pdf.ts");
	const magic = MAGIC[input.format] ?? (input.format === "image" ? input.ext || "png" : undefined);
	if (!magic) throw new Error("--render and --thumbnails work on PDF, EPUB and image files; read Office files as text");
	if (input.zip) throw new Error("this file is too large to hold in memory, so --render and --thumbnails cannot open it; read it as text");
	if (magic === "webp" || /^RIFF.{4}WEBP/s.test(Buffer.from(input.bytes.subarray(0, 12)).toString("latin1"))) throw new Error("--render does not read WebP images; view the image file directly");
	const doc = pdf.open(input.bytes, magic);
	const count = doc.countPages();
	const dir = join(cacheRoot(), "renders", input.hash.slice(0, 24));
	await mkdir(dir, { recursive: true });
	const pages = (spec: string) => parsePart(spec, Array.from({ length: count }, (_, i) => ({ kind: "page" as const, n: i + 1, md: "" }))).map((u) => u.n);
	if (o.thumbnails) {
		const list = pages(o.part ?? `1-${count}`);
		if (list.length > THUMBNAILS_MAX) throw new Error(`--thumbnails takes at most ${THUMBNAILS_MAX} pages; choose them with --part`);
		const sheet = pdf.thumbnails(doc, list);
		const file = join(dir, `thumbnails-${list[0]}-${list.at(-1)}.png`);
		await writeFile(file, sheet.png);
		return `${file}\npages ${pdf.ranges(list)}, ${sheet.cols} per row, left to right`;
	}
	const lines: string[] = [];
	for (const n of pages(o.render as string)) {
		const img = pdf.renderPage(doc, n, o.crop);
		const file = join(dir, `p${n}${o.crop ? `-${o.crop.join("_")}` : ""}.png`);
		await writeFile(file, img.png);
		lines.push(`page ${n}: ${file}`);
	}
	return lines.join("\n");
}

// Keeps the most recently used conversions.
async function prune(root: string): Promise<void> {
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	const dirs = await Promise.all(entries.filter((e) => e.isDirectory() && /^[0-9a-f]{24}$/.test(e.name)).map(async (e) => ({ path: join(root, e.name), t: (await stat(join(root, e.name))).mtimeMs })));
	for (const d of dirs.sort((a, b) => b.t - a.t).slice(CACHE_ENTRIES)) await rm(d.path, { recursive: true, force: true });
}

export async function run(argv: string[]): Promise<string> {
	const o = parseArgs(argv);
	if (o === "help") return USAGE;
	const path = resolve(o.file);
	const input = await inspect(path);
	if (o.render || o.thumbnails) return renderImages(input, o);
	const { doc, dir } = await load(input, o);
	return render(doc, { budget: o.budget, part: o.part, range: o.range, find: o.find, contents: o.contents, name: basename(path), fullPath: join(dir, "document.md"), filesDir: dir });
}

if (import.meta.main) {
	try {
		console.log(await run(process.argv.slice(2)));
	} catch (error) {
		console.error(`to-markdown: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
