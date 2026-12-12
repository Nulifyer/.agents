import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const skillsRoot = resolve("skills");

// Linked and dot-prefixed folders belong to other tools, not this collection.
const skills = readdirSync(skillsRoot).filter((name) => {
  const dir = join(skillsRoot, name);
  return !name.startsWith(".") && !lstatSync(dir).isSymbolicLink() && existsSync(join(dir, "SKILL.md"));
});

type Sidecar = {
  interface?: { display_name?: unknown; short_description?: unknown; default_prompt?: unknown };
  policy?: { allow_implicit_invocation?: unknown };
};

describe("agents/openai.yaml", () => {
  test("finds the collection's skills", () => {
    expect(skills.length).toBeGreaterThan(0);
  });

  for (const name of skills) {
    test(name, () => {
      const file = join(skillsRoot, name, "agents", "openai.yaml");
      expect(existsSync(file)).toBe(true);
      const sidecar = Bun.YAML.parse(readFileSync(file, "utf8")) as Sidecar;
      const ui = sidecar.interface ?? {};

      expect(typeof ui.display_name).toBe("string");
      expect((ui.display_name as string).trim()).not.toBe("");

      expect(typeof ui.short_description).toBe("string");
      const short = ui.short_description as string;
      expect(short.length).toBeGreaterThanOrEqual(25);
      expect(short.length).toBeLessThanOrEqual(64);

      if (ui.default_prompt !== undefined) expect(ui.default_prompt).toContain(`$${name}`);

      // true is the default, so only false carries information.
      if (sidecar.policy?.allow_implicit_invocation !== undefined) {
        expect(sidecar.policy.allow_implicit_invocation).toBe(false);
      }
    });
  }
});
