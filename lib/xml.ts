// A small XML reader for well-formed office and e-book parts. It never resolves entities beyond the predefined five and numeric references.
export type El = { n: string; a: Record<string, string>; c: Node[] };
export type Node = El | string;

const MAX_DEPTH = 256;
// Converting a part peaks at about 40 times its size in memory, so 64 MiB of XML peaks near 2.5 GB.
export const MAX_XML = 64 * 1024 * 1024;
const NONE: Node[] = Object.freeze([]) as unknown as Node[];
const NO_ATTRS: Record<string, string> = Object.freeze({});
const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };

export const decode = (s: string): string =>
	s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
		if (e[0] !== "#") return ENTITIES[e] ?? m;
		const code = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
		return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
	});

// name labels the part in errors, such as "word/document.xml".
export function parseXml(src: string, name = "an XML part"): El {
	if (src.length > MAX_XML)
		throw new Error(
			`${name} is ${(src.length / 1048576).toFixed(1)} MiB of XML, over the ${MAX_XML / 1048576} MiB that can be read in memory: split the file, or export what you need in another form (a sheet as CSV, a document as PDF) and read that`,
		);
	if (/<!DOCTYPE[^>]*\[/i.test(src)) throw new Error("XML with an internal DTD is not supported");
	const root: El = { n: "#root", a: {}, c: [] };
	const stack: El[] = [root];
	// Leaf elements share one empty child list and elements without attributes one empty record, and tag names
	// are interned: large parts hold millions of elements, and this roughly halves a large document tree.
	const names = new Map<string, string>();
	const add = (to: El, node: Node) => {
		if (to.c === NONE) to.c = [node];
		else to.c.push(node);
	};
	const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/gi;
	for (let m = re.exec(src); m; m = re.exec(src)) {
		const top = stack[stack.length - 1] as El;
		if (m[1] !== undefined) add(top, m[1]);
		else if (m[6] !== undefined) {
			if (top !== root) add(top, decode(m[6]));
		} else if (m[3]) {
			if (m[2]) {
				if (stack.length > 1) stack.pop();
				continue;
			}
			let a: Record<string, string> = NO_ATTRS;
			if (m[4]) {
				a = {};
				for (const am of m[4].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) a[am[1] as string] = decode(am[2] ?? am[3] ?? "");
			}
			let n = names.get(m[3]);
			if (n === undefined) {
				n = m[3];
				names.set(n, n);
			}
			const el: El = { n, a, c: NONE };
			add(top, el);
			if (!m[5]) {
				stack.push(el);
				if (stack.length > MAX_DEPTH) throw new Error("XML nesting too deep");
			}
		}
	}
	return root;
}

export const local = (n: string): string => n.slice(n.indexOf(":") + 1);
export const isEl = (x: Node): x is El => typeof x !== "string";
export const attr = (e: El | undefined, name: string): string | undefined => e?.a[name];
export const kids = (e: El | undefined, name?: string): El[] => (e ? e.c.filter(isEl).filter((k) => !name || k.n === name) : []);
export const kid = (e: El | undefined, name: string): El | undefined => kids(e, name)[0];
export function* walk(e: El): Generator<El> {
	for (const k of kids(e)) {
		yield k;
		yield* walk(k);
	}
}
export const all = (e: El | undefined, name: string): El[] => (e ? [...walk(e)].filter((k) => k.n === name) : []);
// Matches by local name, for parts whose prefixes vary (Strict OOXML, ODF, XHTML).
export const allLocal = (e: El | undefined, name: string): El[] => (e ? [...walk(e)].filter((k) => local(k.n) === name) : []);
export const first = (e: El | undefined, name: string): El | undefined => all(e, name)[0];
export const ownText = (e: El): string => e.c.filter((x): x is string => typeof x === "string").join("");
export const textOf = (e: El | undefined, tag: string): string => all(e, tag).map(ownText).join("");
