import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const template = readFileSync(new URL("../../skills/sql-schema-explorer/assets/template.html", import.meta.url), "utf8");
const oracle: { recordedWith: string; lines: string[]; cases: { query: string; expected: string[] }[] } =
  JSON.parse(readFileSync(new URL("./fixtures/fzf-oracle.json", import.meta.url), "utf8"));

describe("head and theme", () => {
  test("the no-flash theme script is the first element of <head>", () => {
    expect(template).toMatch(/<head>\s*<script>[^<]*localStorage\.getItem\('sql-schema-explorer-theme'\)[^<]*<\/script>/);
    expect(template.match(/<head>\s*<(\w+)/)![1]).toBe("script");
  });

  test("the head script applies only a stored light or dark value", () => {
    const body = template.match(/<head>\s*<script>([^<]*)<\/script>/)![1];
    const run = (stored: string | null, throws = false) => {
      const root = { dataset: {} as Record<string, string> };
      const storage = { getItem: () => { if (throws) throw new Error("denied"); return stored; } };
      new Function("localStorage", "document", body!)(storage, { documentElement: root });
      return root.dataset["theme"];
    };
    expect(run("light")).toBe("light");
    expect(run("dark")).toBe("dark");
    expect(run(null)).toBeUndefined();
    expect(run("purple")).toBeUndefined();
    expect(run(null, true)).toBeUndefined();
  });

  test("toggle: system dark, first click stores light, second click clears and follows the system", () => {
    const src = template.match(/\/\*theme-logic\*\/([\s\S]*?)\/\*end-theme-logic\*\//)![1];
    const nextTheme = new Function(`${src};return nextTheme`)() as (current: string | undefined, system: string) => string | null;
    let stored = null as string | null;
    const click = (system: string) => { stored = nextTheme(stored ?? undefined, system); };
    click("dark");
    expect(stored).toBe("light");
    click("dark");
    expect(stored).toBeNull();
    click("light");
    expect(stored).toBe("dark");
    click("light");
    expect(stored).toBeNull();
  });

  test("forced themes set color-scheme, print forces light, and the toggle has an accessible name", () => {
    expect(template).toContain(":root[data-theme=light] { color-scheme: light }");
    expect(template).toContain(":root[data-theme=dark] { color-scheme: dark }");
    expect(template).toMatch(/@media print \{\s*:root,:root\[data-theme\] \{ color-scheme: light \}/);
    expect(template).toMatch(/<button type="button" class="theme-toggle" id="theme-toggle" aria-label="[^"]+" title="[^"]+">/);
    expect(template).toContain('<meta name="color-scheme" content="light dark">');
  });
});

describe("theme token contrast (WCAG AA)", () => {
  const tokens = Object.fromEntries([...template.matchAll(/--([\w-]+): light-dark\((#[0-9a-f]{6}),(#[0-9a-f]{6})\)/g)].map((m) => [m[1]!, [m[2]!, m[3]!] as const]));
  const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const lum = (h: string) => { const [r, g, b] = hex(h).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
  const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
  const mix = (a: string, b: string, p: number) => `#${hex(a).map((v, i) => Math.round((v * p + hex(b)[i]! * (1 - p)) * 255).toString(16).padStart(2, "0")).join("")}`;

  test("light and dark theme tokens match the palette", () => {
    expect(Object.fromEntries(Object.entries(tokens).map(([k, v]) => [k, v[0]]))).toEqual({
      chrome: "#e8e7e6", background: "#f2f2f2", foreground: "#3c3836", "muted-foreground": "#665c54", card: "#f9f9f8", secondary: "#e1dfdd",
      border: "#dcdad7", "input-border": "#8c7d6f", primary: "#88580f", type: "#076678", green: "#67630c",
    });
    expect(Object.fromEntries(Object.entries(tokens).map(([k, v]) => [k, v[1]]))).toEqual({
      chrome: "#1b1b1b", background: "#202020", foreground: "#ddc7a1", "muted-foreground": "#a89984", card: "#2a2827", secondary: "#3c3836",
      border: "#45403d", "input-border": "#746a62", primary: "#d8a657", type: "#7daea3", green: "#a9b665",
    });
  });

  for (const [mode, i] of [["light", 0], ["dark", 1]] as const) {
    test(`${mode}: text >= 4.5 and control cues >= 3 on the surfaces where they are used`, () => {
      const t = (name: string) => tokens[name]![i];
      const surfaces: Record<string, string> = {
        background: t("background"), chrome: t("chrome"), card: t("card"), secondary: t("secondary"),
        "accent on card": mix(t("primary"), t("card"), 0.13), "match on card": mix(t("green"), t("card"), 0.12),
      };
      const text: [string, string[]][] = [
        ["foreground", Object.keys(surfaces)],
        ["muted-foreground", ["background", "chrome", "card"]],
        ["primary", ["background", "chrome", "card", "accent on card", "match on card"]],
        ["type", ["card", "accent on card", "match on card"]],
      ];
      const failures: string[] = [];
      for (const [fg, on] of text) for (const s of on) { const r = ratio(t(fg), surfaces[s]!); if (r < 4.5) failures.push(`${fg} on ${s} ${r.toFixed(2)}`); }
      const cues: [string, string[]][] = [["input-border", ["background", "chrome"]], ["primary", ["background", "chrome", "card"]], ["muted-foreground", ["card"]]];
      for (const [fg, on] of cues) for (const s of on) { const r = ratio(t(fg), surfaces[s]!); if (r < 3) failures.push(`${fg} cue on ${s} ${r.toFixed(2)}`); }
      expect(failures).toEqual([]);
    });
  }

  test("selection and match tints use the composited surfaces checked above", () => {
    expect(template).toContain("--selected: color-mix(in srgb,var(--primary) 13%,var(--card));");
    expect(template).toContain("--match: color-mix(in srgb,var(--green) 12%,transparent);");
    expect(template).toContain(".table-button[aria-current=true] { background: var(--selected);");
    expect(template).toContain(".table-button[aria-current=true] .count { font-weight: 400; color: inherit }");
    expect(template).toContain(".option[aria-selected=true] .meta,.option[aria-selected=true] .note { color: var(--foreground) }");
  });

  test("muted text never sits on the secondary surface (dark 4.17:1)", () => {
    expect(template).toContain(".group summary:hover { background: var(--card) }");
    expect(template).toContain(".table-button:hover { background: var(--card) }");
  });
});

describe("layout chrome", () => {
  test("provenance sits at the top of the content area, not in the header, and is never truncated", () => {
    const header = template.match(/<header class="app-header">([\s\S]*?)<\/header>/)![1];
    expect(header).not.toContain('id="provenance"');
    expect(template).toMatch(/<div class="content-inner">\s*<p class="provenance" id="provenance"><\/p>\s*<div class="mobile-picker">/);
    expect(template).toContain(".provenance { color: var(--muted-foreground); font-size: 12px }");
  });

  test("the map SVG is drawn at natural size and scrolls inside the card when wider", () => {
    expect(template).not.toContain("860px");
    expect(template).toContain(".map-scroll { margin-top: 8px; overflow-x: auto;");
    expect(template).toContain("svg.setAttribute('width',width);");
    expect(template).toContain("svg.setAttribute('height',height);");
    expect(template).toMatch(/@media \(max-width: 900px\) \{\s*\.map-scroll \{ display: none \}\s*\.map-paths \{ display: grid \}/);
    expect(template).toContain("map.edges.filter(edge=>!edge.hideLabel)");
  });

  test("sidebar names break only after _ or -, keep the full name in title, and the count never wraps", () => {
    const escapeHTML = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
    const breakable = new Function("escapeHTML", `${template.match(/const breakable=(name=>[^;]+);/)![0]};return breakable`)(escapeHTML);
    expect(breakable("tblTripForms_OLD_2025-06-16copyKEEP-Part101"))
      .toBe("tblTripForms_<wbr>OLD_<wbr>2025-<wbr>06-<wbr>16copyKEEP-<wbr>Part101");
    expect(breakable("a<b")).toBe("a&lt;b");
    expect(template).toContain(`title="'+escapeHTML(table.name)+'"`);
    expect(template).toMatch(/\.count \{ flex: none;[^}]*white-space: nowrap \}/);
    expect(template).toContain(".table-button .name { min-width: 0; overflow: hidden; overflow-wrap: normal; word-break: normal }");
    expect(template).not.toMatch(/\.table-button \{[^}]*overflow-wrap: anywhere/);
  });
});

describe("fzf parity", () => {
  const fzf = new Function(`${template.match(/const fzf=\(\(\)=>\{[\s\S]*?\n\}\)\(\);/)![0]};return fzf;`)();
  for (const c of oracle.cases) {
    test(`query ${JSON.stringify(c.query)} matches ${oracle.recordedWith}`, () => {
      const groups = fzf.parse(c.query);
      const actual = oracle.lines.map((text, order) => ({ text, order, ...(fzf.match(text, groups) ?? {}) }))
        .filter((h: { positions?: Set<number> }) => h.positions)
        .sort((a: { score: number; text: string; order: number }, b: { score: number; text: string; order: number }) => b.score - a.score || a.text.length - b.text.length || a.order - b.order)
        .map((h) => h.text);
      expect(actual).toEqual(c.expected);
    });
  }
});

describe("composite notes", () => {
  const src = template.match(/\/\*composite-logic\*\/([\s\S]*?)\/\*end-composite-logic\*\//)![1];
  const withText = new Function(`${src};return withText`)() as (pairs: [string, string][] | undefined, esc: (s: string) => string) => string;
  const esc = (s: string) => s.replace(/</g, "&lt;");

  test("same-name companions read 'with Region'; different names read 'with userID = AgentID'", () => {
    expect(withText([["Region", "Region"]], esc)).toBe("with Region");
    expect(withText([["region", "Region"]], esc)).toBe("with region");
    expect(withText([["userID", "AgentID"]], esc)).toBe("with userID = AgentID");
    expect(withText([["Region", "Region"], ["userID", "AgentID"]], esc)).toBe("with Region and userID = AgentID");
    expect(withText([["a", "a"], ["b", "c"], ["d", "d"]], esc)).toBe("with a, b = c, and d");
    expect(withText([["<x>", "y"]], esc)).toBe("with &lt;x> = y");
    expect(withText(undefined, esc)).toBe("");
  });

  test("the note cell adds companions after the link, marks companion rows, and tags only inferred refs", () => {
    expect(template).toContain(`(ref.with&&ref.with.length?' <span class="with">'+withText(ref.with,escapeHTML)+'</span>':'')`);
    expect(template).toContain(`'<span class="with">part of the '+listJoin([...new Set(partOf)].map(escapeHTML),'and')+' join</span>'`);
    expect(template).toContain(`(ref.kind==='inferred'?'<span class="tag" title="Inferred from the column name">inferred</span>':'')`);
    expect(template).not.toMatch(/kind===['"]code['"]/);
  });
});
