# Repository agent instructions

- Commit on the current branch, which is normally `main`. Do not create a branch before committing unless asked or user agrees.
- Skills with code are Bun scripts that share the repository's one `package.json` and `bun.lock`. Add a skill's packages there, pinned to exact versions; don't give a skill its own `package.json`. Don't use containers or Python packages. Write the code in TypeScript unless it's a codec, renderer or model; for those, use one proven npm package, preferably WASM. Use a host tool such as `ffmpeg` only when no package does the job, and print a one-line install hint when it's missing.
- A skill's code goes in fixed places. A skill without scripts needs none of them:
  - `skills/<name>/scripts/`: the scripts SKILL.md tells the agent to run, with their internals in subfolders such as `scripts/lib/`. No tests or fixtures.
  - `skills/<name>/scripts/check-setup.ts`: only when the skill needs a package, a host tool or a downloaded file. `bun run setup` finds and runs every one.
  - `tests/<name>/`: the skill's tests, with fixtures in `tests/<name>/fixtures/`.
- A skill script writes what it generates (caches, work files, anything not asked for by path) under `skillTempDir("<name>")` from `lib/temp.ts`, never under the home folder. A file that setup downloads goes in `downloads/<name>/` at the repository root, which git ignores.
- Run `bun run setup` before `bun run check`. Typecheck and tests fail with missing packages such as `web-tree-sitter` until then. The README's Setup and Development sections have the details.
- Code that more than one skill uses goes in `lib/` at the repository root, imported by relative path. Its tests live in `tests/lib/`. Bound output that goes back to an agent in tokens, with `estimateTokens` from `lib/tokens.ts`, not in characters or lines. `bun lib/tokens.ts FILE...` counts a file's tokens; `--exact` asks the API.
