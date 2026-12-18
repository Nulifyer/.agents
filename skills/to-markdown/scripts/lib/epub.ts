// EPUB: the spine's XHTML chapters in reading order, one section each.
import { posix } from "node:path";
import { type Doc, newDoc, VIEWABLE } from "./doc.ts";
import { decodePercent } from "./email.ts";
import { htmlToMd } from "./html.ts";
import { allLocal, parseXml } from "../../../../lib/xml.ts";
import { openZip, type Zip } from "../../../../lib/zip.ts";

// Takes the file's bytes, or a zip already open on a file too large to hold in memory.
export function readEpub(src: Uint8Array | Zip): Doc {
	const zip = src instanceof Uint8Array ? openZip(Buffer.from(src.buffer, src.byteOffset, src.byteLength)) : src;
	const doc = newDoc();
	const container = zip.text("META-INF/container.xml");
	const opfPath = container ? allLocal(parseXml(container), "rootfile")[0]?.a["full-path"] : zip.names.find((n) => n.endsWith(".opf"));
	const opfText = opfPath ? zip.text(opfPath) : undefined;
	if (!opfPath || !opfText) throw new Error("EPUB has no package document");
	const opf = parseXml(opfText);
	const base = posix.dirname(opfPath);
	const resolve = (from: string, href: string) => posix.normalize(posix.join(posix.dirname(from), decodePercent(href.split("#")[0] ?? "")));
	const manifest = new Map(allLocal(opf, "item").map((i) => [i.a["id"] ?? "", { href: posix.normalize(posix.join(base, decodePercent(i.a["href"] ?? ""))), type: i.a["media-type"] ?? "" }]));
	const title = allLocal(opf, "title")[0]?.c.join("").trim();
	if (title) doc.meta.push(`title: ${title}`);
	for (const ref of allLocal(opf, "itemref")) {
		const item = manifest.get(ref.a["idref"] ?? "");
		if (!item || !/html|xml/.test(item.type)) continue;
		const html = zip.text(item.href);
		if (!html) continue;
		const md = htmlToMd(html, (src, alt) => {
			const path = resolve(item.href, src);
			const name = posix.basename(path);
			if (!zip.has(path) || !VIEWABLE.test(name)) return alt ? `[image: ${alt}]` : "";
			doc.files.set(name, zip.read(path) ?? new Uint8Array());
			return `![${alt}](images/${name})`;
		});
		// A chapter that is only a picture, such as a cover or a scanned page, stays as its image reference.
		if (!md.trim()) continue;
		doc.units.push({ kind: "section", n: doc.units.length + 1, title: /^#{1,6} (.+)$/m.exec(md)?.[1], md });
	}
	if (!doc.units.length) doc.units.push({ kind: "section", n: 1, md: "" });
	if (!doc.units.some((u) => u.md.replace(/!\[[^\]]*\]\([^)]*\)/g, "").trim()))
		doc.meta.push(doc.files.size ? "! no text: the pages are images; open the files listed, or view a page with --render N" : "! no text found in the EPUB");
	return doc;
}
