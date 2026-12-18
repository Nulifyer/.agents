---
name: code-symbol-search
description: Use to outline source files or folders, find where a symbol is declared, get a declaration's line range, or find which declaration encloses a line, in about 40 languages. Prefer it to text search when you need declarations, not every mention. Do not use for a data file's fields and types, API contracts, databases or binaries.
compatibility: Requires Bun. Run bun run setup once at the repository root. -m also needs ripgrep (rg).
---

# Code symbol search

If the harness has an LSP tool, use it for definitions through imports, references, types and hover. Use this skill for outlines, line ranges, finding declarations by name, and code with no language server or that does not build.

Run from this skill's directory:

```bash
bun scripts/code-symbol-search.ts <file|folder> [glob] [-m <regex> | -s <name> | -l <line>] [-k <kinds>] [-o <tokens>]
```

- No option: outline. Folders rank implementation files first.
- `-m`: declarations whose name or body matches. Case-insensitive unless the regex has an uppercase letter.
- `-s`: one declaration's line range.
- `-l`: the declaration enclosing a line, such as a stack-trace line.
- `-k`: only these kinds, in an outline or for `-s`: `-k type` (classes, structs, enums, interfaces), `-k fn`, or a list such as `fn,var`. A declaration of another kind stays when one of these is nested in it.

For JSON or YAML, use this skill to get key line ranges for editing, and `schema-peek` to list fields and types without values.

Lines read `kind name :start-end`, indented by nesting. Read only that range next. `--docs` adds doc-comment summaries and `-p` parameter names. `[more]` means some did not fit. Narrow with a glob, `-k` or `-s`, or raise `-o`, an estimated-token budget (default 400). `[incomplete]` means a parse error may hide declarations. A folder scan names the build-output folders it skipped; name one in the glob to include it.
