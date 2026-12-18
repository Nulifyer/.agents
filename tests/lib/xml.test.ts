import { describe, expect, test } from "bun:test";
import { all, decode, kid, MAX_XML, ownText, parseXml } from "../../lib/xml.ts";

describe("parseXml", () => {
	test("builds elements, attributes and text, and decodes predefined and numeric entities", () => {
		const root = parseXml('<?xml version="1.0"?><a x="1 &amp; 2"><b>T&lt;&#65;&#x42;</b><c/><![CDATA[<raw>]]></a>');
		const a = kid(root, "a");
		expect(a?.a).toEqual({ x: "1 & 2" });
		expect(ownText(kid(a, "b") as NonNullable<typeof a>)).toBe("T<AB");
		expect(kid(a, "c")?.c).toEqual([]);
		expect(a?.c.at(-1)).toBe("<raw>");
		expect(all(root, "b")).toHaveLength(1);
	});

	test("leaves other named entities as written", () => {
		expect(decode("&copy; &unknown; &amp;")).toBe("&copy; &unknown; &");
	});

	test("rejects an internal DTD, which could define expanding entities", () => {
		expect(() => parseXml('<!DOCTYPE x [<!ENTITY a "aaaa">]><x>&a;</x>')).toThrow("internal DTD is not supported");
	});

	test("stops at the nesting limit", () => {
		expect(() => parseXml("<a>".repeat(300))).toThrow("XML nesting too deep");
		expect(() => parseXml("<a>".repeat(200))).not.toThrow();
	});

	test("refuses a part over the size limit and names it, the size and the limit", () => {
		const big = `<a>${"x".repeat(MAX_XML)}</a>`;
		expect(() => parseXml(big, "word/document.xml")).toThrow(/^word\/document\.xml is 64\.0 MiB of XML, over the 64 MiB that can be read in memory: split the file, or export/);
	});
});
