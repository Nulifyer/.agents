// RTF: text, headings, tables and embedded PNG or JPEG pictures. Formatting is dropped.
import { type Doc, mdTable, newDoc, sections } from "./doc.ts";

const CHARSETS: Record<number, string> = { 0: "windows-1252", 77: "macintosh", 128: "shift_jis", 129: "euc-kr", 134: "gbk", 136: "big5", 161: "windows-1253", 162: "windows-1254", 163: "windows-1258", 177: "windows-1255", 178: "windows-1256", 186: "windows-1257", 204: "windows-1251", 222: "windows-874", 238: "windows-1250" };
const CODEPAGES: Record<number, string> = { 437: "ibm866", 850: "windows-1252", 932: "shift_jis", 936: "gbk", 949: "euc-kr", 950: "big5", 10000: "macintosh", 65001: "utf-8" };
const encodingOf = (cp: number) => CODEPAGES[cp] ?? (cp >= 874 && cp <= 1258 ? `windows-${cp}` : "windows-1252");
// Destinations whose text is not document content.
const SKIP = new Set(["colortbl", "info", "header", "headerl", "headerr", "headerf", "footer", "footerl", "footerr", "footerf", "fldinst", "themedata", "colorschememapping", "latentstyles", "datastore", "xmlnstbl", "listtable", "listoverridetable", "rsidtbl", "generator", "filetbl", "revtbl", "object", "objdata", "xe", "tc", "bkmkstart", "bkmkend", "nonshppict", "pnseclvl", "userprops", "docvar", "picprop", "fldtype", "listtext", "pntext"]);
const SYMBOLS: Record<string, string> = { emdash: "—", endash: "–", bullet: "•", lquote: "‘", rquote: "’", ldblquote: "“", rdblquote: "”", line: "\n", tab: "\t", emspace: " ", enspace: " ", qmspace: " " };

type Dest = "text" | "skip" | "fonttbl" | "stylesheet" | "pict";
type State = { dest: Dest; uc: number; enc: string; id?: number; pict?: string };

export function readRtf(bytes: Uint8Array): Doc {
	const src = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
	if (!src.startsWith("{\\rtf")) throw new Error("not an RTF file");
	const doc = newDoc();
	const fonts = new Map<number, string>();
	const styles = new Map<number, string>();
	let defaultEnc = "windows-1252";
	let st: State = { dest: "text", uc: 1, enc: defaultEnc };
	const stack: State[] = [];
	const paras: string[] = [];
	let text = "";
	let entry = "";
	let hex: string[] = [];
	let bytesOut: number[] = [];
	let level = 0;
	let inTable = false;
	let row: string[] = [];
	let rows: string[][] = [];
	let skip = 0;
	let star = false;
	let pictures = 0;
	const flush = () => {
		if (!bytesOut.length) return;
		const s = new TextDecoder(st.enc as Bun.Encoding).decode(new Uint8Array(bytesOut));
		bytesOut = [];
		if (st.dest === "text") text += s;
		else if (st.dest === "stylesheet") entry += s;
	};
	const put = (s: string) => {
		flush();
		if (st.dest === "text") text += s;
		else if (st.dest === "stylesheet" || st.dest === "fonttbl") entry += s;
	};
	const endTable = () => {
		if (rows.length) paras.push(mdTable(rows));
		rows = [];
	};
	const endPara = () => {
		flush();
		if (inTable) {
			text += "\n";
			return;
		}
		endTable();
		const t = text.replace(/[ \t]+$/gm, "").trim();
		text = "";
		if (t) paras.push(level ? `${"#".repeat(Math.min(level, 6))} ${t.replace(/\s*\n\s*/g, " ")}` : t);
	};
	const re = /\\([a-zA-Z]{1,32})(-?\d{1,10})? ?|\\'([0-9a-fA-F]{2})|\\([^a-zA-Z'])|([{}])|[\r\n]+|([^\\{}\r\n]+)/g;
	for (let m = re.exec(src); m; m = re.exec(src)) {
		const [, word, arg, hx, sym, brace] = m;
		let plain = m[6];
		if (skip > 0 && (hx || plain !== undefined)) {
			if (hx) {
				skip--;
				continue;
			}
			const n = Math.min(skip, (plain as string).length);
			skip -= n;
			plain = (plain as string).slice(n);
			if (!plain) continue;
		}
		if (brace === "{") {
			flush();
			stack.push(st);
			st = { ...st, dest: st.dest === "pict" ? "skip" : st.dest, id: undefined };
			if (stack.length > 256) throw new Error("RTF nesting too deep");
			continue;
		}
		if (brace === "}") {
			flush();
			if (st.dest === "pict" && st.pict && hex.length) {
				const name = `image${++pictures}.${st.pict}`;
				doc.files.set(name, Buffer.from(hex.join("").replace(/[^0-9a-f]/gi, ""), "hex"));
				const parent = stack.at(-1);
				if (parent?.dest === "text") text += `![](images/${name})`;
			}
			if (st.dest === "pict") hex = [];
			if (st.dest === "stylesheet" && st.id !== undefined) styles.set(st.id, entry.replace(/;\s*$/, "").trim());
			if (st.dest === "fonttbl" && st.id !== undefined) entry = "";
			st = stack.pop() ?? st;
			continue;
		}
		if (word) {
			const n = arg === undefined ? undefined : Number(arg);
			if (star) {
				star = false;
				if (word !== "shppict") {
					st.dest = "skip";
					continue;
				}
			}
			if (SKIP.has(word)) {
				st.dest = "skip";
				continue;
			}
			if (word === "fonttbl" || word === "stylesheet") {
				st.dest = word;
				entry = "";
				continue;
			}
			if (word === "pict") {
				st.dest = "pict";
				st.pict = undefined;
				hex = [];
				continue;
			}
			if (st.dest === "pict") {
				if (word === "pngblip") st.pict = "png";
				else if (word === "jpegblip") st.pict = "jpg";
				continue;
			}
			if (st.dest === "fonttbl") {
				if (word === "f" && n !== undefined) {
					st.id = n;
					fonts.set(n, defaultEnc);
				} else if (word === "fcharset" && st.id !== undefined) fonts.set(st.id, CHARSETS[n ?? 0] ?? defaultEnc);
				else if (word === "cpg" && st.id !== undefined) fonts.set(st.id, encodingOf(n ?? 1252));
				continue;
			}
			if (st.dest === "stylesheet") {
				if (word === "s" && n !== undefined) {
					st.id = n;
					entry = "";
				}
				continue;
			}
			switch (word) {
				case "ansicpg":
					defaultEnc = encodingOf(n ?? 1252);
					st.enc = defaultEnc;
					break;
				case "f":
					if (n !== undefined) st.enc = fonts.get(n) ?? defaultEnc;
					break;
				case "uc":
					st.uc = n ?? 1;
					break;
				case "u":
					put(String.fromCharCode(n !== undefined && n < 0 ? n + 65536 : (n ?? 63)));
					skip = st.uc;
					break;
				case "par":
				case "sect":
				case "page":
					if (st.dest === "text") endPara();
					break;
				case "pard":
					level = 0;
					inTable = false;
					break;
				case "intbl":
					inTable = true;
					break;
				case "cell":
				case "nestcell":
					flush();
					row.push(text.trim());
					text = "";
					break;
				case "row":
				case "nestrow":
					if (row.length) rows.push(row);
					row = [];
					text = "";
					inTable = false;
					break;
				case "outlinelevel":
					level = (n ?? 0) + 1;
					break;
				case "s": {
					const name = styles.get(n ?? 0) ?? "";
					const h = /^heading (\d)/i.exec(name);
					level = h ? Number(h[1]) : /^title$/i.test(name) ? 1 : level;
					break;
				}
				case "bin":
					re.lastIndex += n ?? 0;
					break;
				default: {
					const s = SYMBOLS[word];
					if (s !== undefined && st.dest === "text") put(s);
				}
			}
			continue;
		}
		if (sym === "*") {
			star = true;
			continue;
		}
		if (st.dest === "pict") {
			if (plain) hex.push(plain);
			continue;
		}
		if (st.dest === "skip") continue;
		if (hx) bytesOut.push(Number.parseInt(hx, 16));
		else if (sym === "~") put(" ");
		else if (sym === "_" || sym === "-") put(sym === "_" ? "-" : "");
		else if (sym === "\\" || sym === "{" || sym === "}") put(sym);
		else if (sym === "\n" || sym === "\r") endPara();
		else if (plain !== undefined) put(plain);
	}
	inTable = false;
	endPara();
	endTable();
	doc.units = sections(paras.join("\n\n"));
	return doc;
}
