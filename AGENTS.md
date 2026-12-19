# Repository agent instructions

- Commit on the current branch, which is normally `main`. Do not create a branch before committing unless asked or user agrees.
- Skills with code are Bun scripts that share the repository's one `package.json` and `bun.lock`. Add a skill's packages there, pinned to exact versions; don't give a skill its own `package.json`. Don't use containers or Python packages. Write the code in TypeScript unless it's a codec, renderer or model; for those, use one proven npm package, preferably WASM. Use a host tool such as `ffmpeg` only when no package does the job, and print a one-line install hint when it's missing.
- A skill's code goes in fixed places. A skill without scripts needs none of them:
  - `skills/<name>/scripts/`: the scripts SKILL.md tells the agent to run, with their internals in subfolders such as `scripts/lib/`. No tests or fixtures.
  - `skills/<name>/scripts/check-setup.ts`: only when the skill needs a package, a host tool or a downloaded file. `bun run setup` finds and runs every one.
  - `tests/<name>/`: the skill's tests, with fixtures in `tests/<name>/fixtures/`.
- A skill script writes what it generates (caches, work files, anything not asked for by path) under `skillTempDir("<name>")` from `lib/temp.ts`, never under the home folder. A file that setup downloads goes in `downloads/<name>/` at the repository root, which git ignores.
- Add a size, count, depth or duration limit to a skill script only when the code is wrong or unsafe without it, such as a zip-bomb ratio guard, a recursion or cycle guard, or a subprocess timeout. Don't refuse or cut short a real input because it is large, slow or uses a lot of memory. Token budgets on output that goes back to an agent are separate and wanted.
- Run `bun run setup` before `bun run check`. Typecheck and tests fail with missing packages such as `web-tree-sitter` until then. The README's Setup and Development sections have the details.
- Code that more than one skill uses goes in `lib/` at the repository root, imported by relative path. Its tests live in `tests/lib/`. Bound output that goes back to an agent in tokens, with `estimateTokens` from `lib/tokens.ts`, not in characters or lines. `bun lib/tokens.ts FILE...` counts a file's tokens; `--exact` asks the API.
- Guidance that more than one skill reads goes in `references/` at the repository root. Link it by relative path from the skill, such as `../../references/<file>.md`.
- `tests/routing/` and `tests/project-continuity/behavior/` start real agents. Don't run them on your own after changing a skill: say which cases would check the change and wait for the user's yes. Once the user asks for these checks, rerunning the affected cases within that request is fine. `bun run check` needs no ask.

## Project records

This project keeps its plan, decisions, status, and task ledgers in `.agents/`. Before substantial work, read `.agents/README.md` when it exists and the ledgers in `.agents/work/` for your task. Before changing an area, search `.agents/` for it. Check `.agents/UPKEEP.md`, when present, before a release and before changing a path it lists. Keep these records current as `.agents/README.md` describes.
