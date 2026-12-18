// Verifies the Tree-sitter runtime and every grammar with the queries code-symbol-search uses.
import { Parser, Query } from "web-tree-sitter";
import { LANGUAGE_SPECS, loadShapeLanguage } from "./lib/languages.ts";

const failures: string[] = [];
for (const spec of LANGUAGE_SPECS) {
  try {
    const language = await loadShapeLanguage(spec);
    const parser = new Parser();
    parser.setLanguage(language);
    const tree = parser.parse("");
    if (!tree) throw new Error("parser returned no tree");
    const query = new Query(language, spec.query);
    query.captures(tree.rootNode);
    query.delete();
    tree.delete();
    parser.delete();
  } catch (error) {
    failures.push(`${spec.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
if (failures.length) {
  console.error(`code-symbol-search setup failed:\n${failures.map((failure) => `- ${failure}`).join("\n")}\nRun \`bun run setup\` at the repository root.`);
  process.exitCode = 1;
} else {
  const ripgrep = Bun.which("rg") ? "" : " ripgrep not found: -m prints an install hint.";
  console.log(`code-symbol-search setup verified: ${LANGUAGE_SPECS.length} grammars.${ripgrep}`);
}
