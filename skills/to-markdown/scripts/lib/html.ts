// Tolerant HTML to Markdown for e-book chapters, mail bodies and saved pages.
import { type Doc, mdTable, newDoc, sections } from "./doc.ts";
import { decodeBytes } from "./email.ts";

type H = { tag: string; attrs: Record<string, string>; kids: (H | string)[] };
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
// The head holds only void or skipped elements (and Outlook's <xml>), so it is not skipped itself: a missing </head> must not hide the body.
// MathML prints its text; its annotations repeat the formula in another notation.
const SKIP = new Set(["script", "style", "title", "xml", "noscript", "template", "svg", "annotation", "annotation-xml", "button", "select", "iframe"]);
// Start tags that close an open element of the listed kinds, as browsers do.
const CLOSES: Record<string, string[]> = { p: ["p"], li: ["li"], tr: ["tr", "td", "th"], td: ["td", "th"], th: ["td", "th"], dt: ["dt", "dd"], dd: ["dt", "dd"], option: ["option"] };
const ENTITIES: Record<string, string> = {
	amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", shy: "", zwnj: "", zwj: "",
	copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", sbquo: "‚", bdquo: "„",
	laquo: "«", raquo: "»", bull: "•", middot: "·", deg: "°", plusmn: "±", times: "×", divide: "÷", euro: "€", pound: "£", yen: "¥", cent: "¢",
	sect: "§", para: "¶", dagger: "†", Dagger: "‡", larr: "←", rarr: "→", uarr: "↑", darr: "↓", frac12: "½", frac14: "¼", frac34: "¾", micro: "µ",
	iexcl: "¡", iquest: "¿", szlig: "ß", auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", eacute: "é", egrave: "è", aacute: "á", agrave: "à", ccedil: "ç", ntilde: "ñ",
};
// In attribute values a named reference needs its semicolon, so "&reg=2" in a URL stays as written.
export const decodeHtml = (s: string, attribute = false): string =>
	s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]\w*)(;?)/gi, (m, e: string, semi: string) => {
		if (e[0] !== "#") return (attribute && !semi) || ENTITIES[e] === undefined ? m : (ENTITIES[e] as string);
		const code = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
		return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
	});

// With page set, navigation menus and elements marked hidden are dropped too.
export function parseHtml(src: string, page = false): H {
	const root: H = { tag: "#root", attrs: {}, kids: [] };
	const stack: H[] = [root];
	const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<![^>]*>|<\?[\s\S]*?\?>|<(\/?)([a-zA-Z][\w:-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+|<)/g;
	// A skipped element ends at its matching close tag; nested elements of the same name are counted.
	let skipping = "";
	let depth = 0;
	for (let m = re.exec(src); m; m = re.exec(src)) {
		const top = stack[stack.length - 1] as H;
		const tag = (m[3] ?? "").toLowerCase().replace(/^\w+:/, "");
		if (skipping) {
			if (tag === skipping && !m[5]) {
				if (!m[2]) depth++;
				else if (--depth === 0) skipping = "";
			}
			continue;
		}
		if (m[1] !== undefined) top.kids.push(m[1]);
		else if (m[6] !== undefined) top.kids.push(decodeHtml(m[6]));
		else if (m[3]) {
			if (m[2]) {
				const at = stack.findLastIndex((h) => h.tag === tag);
				if (at > 0) stack.length = at;
				continue;
			}
			const skip = (): void => {
				if (!m?.[5] && !VOID.has(tag)) {
					skipping = tag;
					depth = 1;
				}
			};
			if (SKIP.has(tag) || (page && tag === "nav")) {
				skip();
				continue;
			}
			const closes = CLOSES[tag];
			if (closes) {
				const at = stack.findLastIndex((h) => closes.includes(h.tag) || h.tag === "table" || h.tag === "ul" || h.tag === "ol");
				if (at > 0 && closes.includes((stack[at] as H).tag)) stack.length = at;
			}
			const attrs: Record<string, string> = {};
			for (const a of (m[4] ?? "").matchAll(/([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[(a[1] as string).toLowerCase().replace(/^\w+:(?=href)/, "")] = decodeHtml(a[2] ?? a[3] ?? a[4] ?? "", true);
			if (page && ("hidden" in attrs || attrs["aria-hidden"] === "true") && !VOID.has(tag)) {
				skip();
				continue;
			}
			const el: H = { tag, attrs, kids: [] };
			(stack[stack.length - 1] as H).kids.push(el);
			if (!m[5] && !VOID.has(tag) && stack.length < 256) stack.push(el);
		}
	}
	return root;
}

export type ImageRef = (src: string, alt: string) => string;
const BLOCK = new Set(["p", "div", "section", "article", "header", "footer", "main", "aside", "nav", "figure", "figcaption", "blockquote", "address", "center", "form", "fieldset", "body", "html", "dl", "dt", "dd", "caption", "details", "summary"]);

// Converts parsed HTML to Markdown. Layout tables, common in mail, become plain lines.
export function htmlToMd(src: string, image: ImageRef = (_s, alt) => (alt ? `[image: ${alt}]` : ""), page = false): string {
	const out: string[] = [];
	let line = "";
	const flush = () => {
		// Keeps a nested list item's indent, which trim() would drop.
		const t = (/^( +)(?:-|\d+\.) /.exec(line)?.[1] ?? "") + line.replace(/[ \t ]+/g, " ").trim();
		// A text line starting with # is escaped so it is not read as a heading.
		if (t) out.push(/^#{1,6}(\s|$)/.test(t) ? `\\${t}` : t);
		line = "";
	};
	const gap = () => {
		flush();
		if (out.length && out.at(-1) !== "") out.push("");
	};
	// With pre set, line breaks and indentation stay, and code is not marked: the text goes inside a fence.
	const inline = (h: H, pre = false): string => {
		let s = "";
		for (const k of h.kids) {
			if (typeof k === "string") s += pre ? k : k.replace(/\s+/g, " ");
			else if (pre && k.tag !== "br" && k.tag !== "img") s += inline(k, true);
			else if (k.tag === "br") s += "\n";
			else if (k.tag === "img") s += image(k.attrs["src"] ?? "", k.attrs["alt"] ?? k.attrs["title"] ?? "");
			else if (k.tag === "a") {
				const t = inline(k).trim();
				const href = k.attrs["href"] ?? "";
				s += /^(https?:|mailto:)/i.test(href) && t && t !== href && `mailto:${t}` !== href ? `[${t}](${href})` : t;
			} else if (k.tag === "code" || k.tag === "kbd" || k.tag === "samp") s += `\`${inline(k)}\``;
			else s += inline(k);
		}
		return s;
	};
	const hasBlock = (h: H): boolean => h.kids.some((k) => typeof k !== "string" && (BLOCK.has(k.tag) || /^(h[1-6]|ul|ol|table|pre|hr|li|tr)$/.test(k.tag) || hasBlock(k)));
	const walk = (h: H, depth: number, list?: { ordered: boolean; n: number }) => {
		for (const k of h.kids) {
			if (typeof k === "string") {
				line += k.replace(/\s+/g, " ");
				continue;
			}
			const t = k.tag;
			if (/^h[1-6]$/.test(t)) {
				gap();
				const text = inline(k).replace(/\s+/g, " ").trim();
				if (text) out.push(`${"#".repeat(Number(t[1]))} ${text}`, "");
			} else if (t === "br") {
				flush();
			} else if (t === "hr") {
				gap();
				out.push("---", "");
			} else if (t === "pre") {
				gap();
				out.push("```", inline(k, true).replace(/^\r?\n|\s+$/g, ""), "```", "");
			} else if (t === "ul" || t === "ol") {
				if (!list) gap();
				else flush();
				walk(k, list ? depth + 1 : depth, { ordered: t === "ol", n: Number(k.attrs["start"] ?? 1) - 1 });
				if (!list) gap();
			} else if (t === "li") {
				flush();
				const n = list ? ++list.n : 1;
				line = `${"  ".repeat(depth)}${list?.ordered ? `${n}.` : "-"} `;
				walk(k, depth, list);
				flush();
			} else if (t === "table") {
				gap();
				table(k, depth);
				gap();
			} else if (t === "img") line += image(k.attrs["src"] ?? "", k.attrs["alt"] ?? "");
			else if (t === "a" || t === "code") line += inline({ ...k, kids: [k] });
			else if (BLOCK.has(t)) {
				if (t === "blockquote") {
					gap();
					const inner = htmlToMd(serialize(k), image);
					out.push(...inner.split("\n").map((l) => (l ? `> ${l}` : ">")), "");
				} else {
					// A paragraph that opens a list item stays on the marker's line.
					if (!/^ *(?:-|\d+\.) \s*$/.test(line)) gap();
					walk(k, depth, list);
					gap();
				}
			} else walk(k, depth, list);
		}
	};
	const table = (t: H, depth: number) => {
		const rows: H[] = [];
		const collect = (h: H) => {
			for (const k of h.kids) if (typeof k !== "string") k.tag === "tr" ? rows.push(k) : k.tag !== "table" && collect(k);
		};
		collect(t);
		const cells = rows.map((r) => r.kids.filter((c): c is H => typeof c !== "string" && (c.tag === "td" || c.tag === "th")));
		const width = Math.max(0, ...cells.map((c) => c.length));
		// Data tables have two or more columns and no nested blocks; anything else is layout.
		if (width >= 2 && !cells.flat().some(hasBlock)) {
			out.push(mdTable(cells.map((r) => r.map((c) => inline(c).trim()))));
			return;
		}
		for (const r of cells) for (const c of r) {
			walk(c, depth);
			flush();
		}
	};
	walk(parseHtml(src, page), 0);
	flush();
	return out
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

const serialize = (h: H): string =>
	h.kids.map((k) => (typeof k === "string" ? k.replace(/&/g, "&amp;").replace(/</g, "&lt;") : `<${k.tag}${Object.entries(k.attrs).map(([a, v]) => ` ${a}="${v.replace(/"/g, "&quot;")}"`).join("")}>${VOID.has(k.tag) ? "" : `${serialize(k)}</${k.tag}>`}`)).join("");

// A saved web page: visible text split into sections at headings. Nothing is fetched.
export function readHtmlPage(bytes: Uint8Array): Doc {
	const sniff = Buffer.from(bytes.subarray(0, 2048)).toString("latin1");
	const charset = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(sniff)?.[1];
	const src = decodeBytes(bytes, charset);
	const doc = newDoc();
	const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(src)?.[1];
	if (title?.trim()) doc.meta.push(`title: ${decodeHtml(title).replace(/\s+/g, " ").trim()}`);
	doc.units = sections(htmlToMd(src, undefined, true));
	return doc;
}
