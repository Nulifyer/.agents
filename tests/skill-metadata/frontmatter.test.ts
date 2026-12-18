import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const skillsRoot = resolve("skills");

// Linked and dot-prefixed folders belong to other tools, not this collection.
const skills = readdirSync(skillsRoot).filter((name) => {
  const dir = join(skillsRoot, name);
  return !name.startsWith(".") && !lstatSync(dir).isSymbolicLink() && existsSync(join(dir, "SKILL.md"));
});

// The portable intersection in skill-authoring's cross-harness reference.
const portableFields = new Set(["name", "description", "license", "compatibility", "metadata"]);

type Frontmatter = {
  name?: unknown;
  description?: unknown;
  license?: unknown;
  compatibility?: unknown;
  metadata?: unknown;
};

/** Top-level keys that appear more than once. The YAML parser keeps the last silently. */
function duplicateKeys(yaml: string): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const line of yaml.split(/\r?\n/)) {
    const key = /^([^\s#:][^:]*?)\s*:(?:\s|$)/.exec(line)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");
    if (key === undefined) continue;
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return [...duplicates];
}

/**
 * The description as written after `description:`, without surrounding quotes. A block or folded scalar, or a plain
 * scalar continued on indented lines, is joined into one line.
 */
function rawDescription(yaml: string): string | undefined {
  const lines = yaml.split(/\r?\n/);
  const index = lines.findIndex((line) => /^description\s*:/.test(line));
  if (index < 0) return undefined;
  const first = (lines[index] as string).replace(/^description\s*:/, "").trim();
  const continued: string[] = [];
  for (const line of lines.slice(index + 1)) {
    if (!/^\s/.test(line) && line.trim() !== "") break;
    continued.push(line.trim());
  }
  const block = /^[|>][+-]?\d*$/.test(first);
  const raw = [...(block ? [] : [first]), ...continued].filter(Boolean).join(" ");
  if (/^".*"$/s.test(raw)) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  if (/^'.*'$/s.test(raw)) return raw.slice(1, -1).replaceAll("''", "'");
  return raw;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function parseFrontmatter(text: string): Frontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!match?.[1]) throw new Error("SKILL.md must start with a --- frontmatter block");
  const yaml = match[1];
  const duplicates = duplicateKeys(yaml);
  if (duplicates.length) throw new Error(`frontmatter repeats ${duplicates.join(", ")}; the parser keeps only the last`);
  // Strict YAML: some hosts repair malformed lines and others reject the skill.
  const parsed = Bun.YAML.parse(yaml);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("frontmatter must be a YAML mapping");
  }
  const description = (parsed as Frontmatter).description;
  const raw = rawDescription(yaml);
  // A " #" starts a YAML comment, so `Use when foo #bar` parses as `Use when foo`: quote such a description.
  if (typeof description === "string" && raw !== undefined && oneLine(description) !== oneLine(raw)) {
    throw new Error(`description parses as "${description}" but reads "${raw}"; quote it`);
  }
  return parsed as Frontmatter;
}

function frontmatter(name: string): Frontmatter {
  return parseFrontmatter(readFileSync(join(skillsRoot, name, "SKILL.md"), "utf8"));
}

describe("SKILL.md frontmatter", () => {
  test("finds the collection's skills", () => {
    expect(skills.length).toBeGreaterThan(0);
  });

  test("rejects frontmatter the YAML parser accepts but misreads", () => {
    const doc = (yaml: string) => `---\n${yaml}\n---\n\nBody.\n`;
    expect(() => parseFrontmatter(doc("name: a\ndescription: Use when a.\nname: b"))).toThrow("frontmatter repeats name");
    expect(() => parseFrontmatter(doc("name: a\ndescription: Use when foo #bar baz"))).toThrow(
      'description parses as "Use when foo"',
    );
    expect(() => parseFrontmatter(doc("name: a\ndescription: >\n  Use when foo\n  #bar baz"))).not.toThrow();
    expect(parseFrontmatter(doc('name: a\ndescription: "Use when foo #bar baz"')).description).toBe("Use when foo #bar baz");
    expect(parseFrontmatter(doc("name: a\ndescription: 'It''s for: a, b'")).description).toBe("It's for: a, b");
    expect(parseFrontmatter(doc("name: a\ndescription: |\n  Use when foo.\n  Not bar.\nlicense: MIT")).license).toBe("MIT");
    expect(parseFrontmatter(doc("name: a\ndescription: Use when foo\n  and bar.\nmetadata:\n  name: x")).name).toBe("a");
  });

  for (const name of skills) {
    test(name, () => {
      const fields = frontmatter(name);

      expect(Object.keys(fields).filter((key) => !portableFields.has(key))).toEqual([]);

      expect(fields.name).toBe(name);
      expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(name.length).toBeLessThanOrEqual(64);

      expect(typeof fields.description).toBe("string");
      const description = (fields.description as string).trim();
      expect(description).not.toBe("");
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(description).not.toMatch(/[<>]/);

      if (fields.license !== undefined) expect(typeof fields.license).toBe("string");
      if (fields.compatibility !== undefined) {
        expect(typeof fields.compatibility).toBe("string");
        expect((fields.compatibility as string).length).toBeLessThanOrEqual(500);
      }
      if (fields.metadata !== undefined) {
        expect(typeof fields.metadata).toBe("object");
        for (const value of Object.values(fields.metadata as object)) expect(typeof value).toBe("string");
      }
    });
  }
});
