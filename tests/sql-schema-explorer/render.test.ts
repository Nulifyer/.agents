import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { render, scriptJson } from "../../skills/sql-schema-explorer/scripts/lib/render";
import { museumPayload } from "./helpers/museum-payload";

const dataBlock = (html: string) => html.match(/<script type="application\/json" id="schema-data">([\s\S]*?)<\/script>/)![1];
const template = readFileSync(new URL("../../skills/sql-schema-explorer/assets/template.html", import.meta.url), "utf8");

describe("render", () => {
  test("fills the single slot and round-trips the payload", async () => {
    const payload = await museumPayload();
    const html = render(payload);
    expect(html).not.toContain("__DATA__");
    expect(JSON.parse(dataBlock(html)!)).toEqual(payload);
  });

  test("is byte-identical for the same payload", async () => {
    const payload = await museumPayload();
    expect(render(payload)).toBe(render(structuredClone(payload)));
  });

  test("escapes </script>, <!--, U+2028 and U+2029 inside the data block", async () => {
    const payload = await museumPayload();
    payload.title = "Schema\u2028with\u2029separators";
    payload.tables[0]!.columns[1]![3] = "</script><script>alert(1)</script><!-- note";
    const html = render(payload);
    const block = dataBlock(html);
    expect(block).not.toContain("</script");
    expect(block).not.toContain("<!--");
    expect(block).not.toContain("\u2028");
    expect(block).not.toContain("\u2029");
    expect(html.match(/<script/g)!.length).toBe(template.match(/<script/g)!.length);
    expect(JSON.parse(block!)).toEqual(payload);
    expect(scriptJson({ a: "<b>" })).toBe('{"a":"\\u003cb>"}');
  });

  test("rejects a template without exactly one slot", async () => {
    const payload = await museumPayload();
    expect(() => render(payload, "<html></html>")).toThrow(/exactly once/);
    expect(() => render(payload, "__DATA__ __DATA__")).toThrow(/exactly once/);
  });

  test("keeps payload text that happens to contain the slot name", async () => {
    const payload = await museumPayload();
    payload.tables[0]!.description = "literal __DATA__ text";
    expect(JSON.parse(dataBlock(render(payload))!)).toEqual(payload);
  });

  test("every inline script compiles and the page has no external resources", async () => {
    const html = render(await museumPayload());
    const scripts = [...html.matchAll(/<script(?![^>]*application\/json)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts.length).toBe(2);
    for (const body of scripts) expect(() => new Function(body!)).not.toThrow();
    expect(html).not.toMatch(/\s(src|href)\s*=\s*["']?(https?:)?\/\//i);
    expect(html).not.toMatch(/@import|url\(\s*["']?https?:/i);
  });
});
