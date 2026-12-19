# Shared agent skills

Reusable instructions and command-line helpers for coding agents, shared across
Codex, GitHub Copilot, and OpenCode. Each skill lives in `skills/<name>/`, with a
`SKILL.md` that describes when and how to use it.

## Skills

| Skill | Summary |
| --- | --- |
| [binary-peek](skills/binary-peek/SKILL.md) | List a binary's header, sections, symbols, imports, exports, strings and archive members. |
| [clear-technical-writing](skills/clear-technical-writing/SKILL.md) | Make technical explanations and instructions easy to follow. |
| [code-symbol-search](skills/code-symbol-search/SKILL.md) | Outline source code, list its types or functions, and find declarations and their line ranges with Tree-sitter. |
| [codebase-design](skills/codebase-design/SKILL.md) | Decide behavior ownership, module boundaries, interfaces, and testability. |
| [dotnet](skills/dotnet/SKILL.md) | Design, implement, refactor, and review C#/.NET code with clear ownership and configuration. |
| [evidence-discipline](skills/evidence-discipline/SKILL.md) | Keep findings and completion claims grounded in evidence. |
| [frontend-design](skills/frontend-design/SKILL.md) | Build and audit frontend layouts, user flows, styling, and interaction states. |
| [git](skills/git/SKILL.md) | Prepare commits and manage pull requests. |
| [guget](skills/guget/SKILL.md) | Inspect, add, upgrade, and remove NuGet, npm, Go, Cargo, Python, and Maven dependencies with guget. |
| [oracle-lab](skills/oracle-lab/SKILL.md) | Establish undocumented behavior through repeatable experiments. |
| [powershell](skills/powershell/SKILL.md) | Write and run PowerShell commands and scripts that parse and report failures. |
| [project-continuity](skills/project-continuity/SKILL.md) | Keep, clean up, and resume project records, task ledgers, and an upkeep table of what to recheck over time that package tools miss. |
| [project-inception](skills/project-inception/SKILL.md) | Agree on the goals, scope, design, and proof of completion for a new project or a large feature, rework, or redesign, and write them as project-continuity records. |
| [repo-docs](skills/repo-docs/SKILL.md) | Write and place repository documentation: README, docs/, CONTRIBUTING, AGENTS.md, or a changelog. |
| [repo-map](skills/repo-map/SKILL.md) | Find entrypoints, owners, tests, and conventions in an unfamiliar repository. |
| [reverse-engineering](skills/reverse-engineering/SKILL.md) | Analyze artifacts, recover source, and reconstruct behavior using decompilation and compatibility evidence. |
| [schema-peek](skills/schema-peek/SKILL.md) | List the fields, types, operations, tables and keys of data files, API contracts and databases without printing values. |
| [skill-authoring](skills/skill-authoring/SKILL.md) | Create, revise, and validate agent skills. |
| [sql-schema-explorer](skills/sql-schema-explorer/SKILL.md) | Build a self-contained HTML explorer of a SQL Server, PostgreSQL, MySQL, MariaDB, or SQLite schema. |
| [sqlgo](skills/sqlgo/SKILL.md) | Run SQL queries and export their results, on databases and local SQLite, CSV, TSV, and JSONL files, with sqlgo. |
| [stale-code-cleanup](skills/stale-code-cleanup/SKILL.md) | Remove superseded implementations and task-created disk usage. |
| [subagent-handoff](skills/subagent-handoff/SKILL.md) | Define delegated tasks and integrate agent results. |
| [to-markdown](skills/to-markdown/SKILL.md) | Read local PDFs, Office and OpenDocument files, saved web pages, email, scans, and recordings as compact Markdown. |
| [unslop](skills/unslop/SKILL.md) | Remove formulaic AI writing and use concrete language. |
| [worker-supervision](skills/worker-supervision/SKILL.md) | Review ongoing agent work, resolve authorized feedback, and verify follow-through. |
| [workflow-miner](skills/workflow-miner/SKILL.md) | Find reusable improvements in completed work and repeated corrections. |
| [youtube-transcript](skills/youtube-transcript/SKILL.md) | Retrieve, search, and summarize public YouTube captions. |
| [zig](skills/zig/SKILL.md) | Develop and debug Zig systems code. |

## Setup

1. Install Bun and ripgrep. Install Git if you plan to clone the repository.
   On Windows:

   ```powershell
   winget install Oven-sh.Bun BurntSushi.ripgrep.MSVC Git.Git
   ```

   Open a new terminal afterwards so the new commands are on `PATH`. Windows
   LTSC and Server editions have no winget. There, install Bun with
   `irm bun.sh/install.ps1 | iex` and put the `rg.exe` from a
   [ripgrep release](https://github.com/BurntSushi/ripgrep/releases) on `PATH`.
2. Clone [nulifyer/.agents](https://github.com/nulifyer/.agents) into `~/.agents`:

   ```bash
   git clone https://github.com/nulifyer/.agents.git ~/.agents
   cd ~/.agents
   ```

   In PowerShell, use `$HOME` in place of `~`:

   ```powershell
   git clone https://github.com/nulifyer/.agents.git $HOME\.agents
   cd $HOME\.agents
   ```

   Alternatively, use **Code > Download ZIP** on the repository page and extract
   its contents into `~/.agents`.

   Codex, GitHub Copilot, and OpenCode read personal skills from
   `~/.agents/skills`. Claude Code reads `~/.claude/skills`, so link the folder
   there:

   ```bash
   ln -s ~/.agents/skills ~/.claude/skills
   ```

   On Windows, a junction does the same and needs no administrator rights:

   ```powershell
   New-Item -ItemType Directory -Force $HOME\.claude | Out-Null
   New-Item -ItemType Junction -Path $HOME\.claude\skills -Target $HOME\.agents\skills
   ```

   Claude Code reports a skill's folder under `~/.claude/skills`, so a link
   such as `../../references/` would resolve to `~/.claude/references/`. Add
   this line to `~/.claude/CLAUDE.md` so Claude resolves skill paths from the
   repository:

   ```markdown
   - `~/.claude/skills` links to `~/.agents/skills`. Resolve paths in a skill from `~/.agents/skills/<name>/`, not from `~/.claude/skills/<name>/`.
   ```
3. Run setup from that directory:

   ```bash
   bun run setup
   ```

Setup installs every locked package once at the repository root, without
install scripts, then checks each skill that has code:

- `code-symbol-search` checks its Tree-sitter grammars and queries, and notes
  a missing ripgrep.
- `schema-peek` checks Bun's SQL and YAML support.
- `to-markdown` checks MuPDF and tesseract.js, both WebAssembly packages, on a
  PDF with text and OCR.
- `youtube-transcript` checks its caption client.

No global Tree-sitter installation or WASM compiler is needed. First
installation needs network access.

Reading audio and video with to-markdown is optional. It needs `ffmpeg` and
`whisper-cli` from whisper.cpp on PATH, and a speech model that
`bun run setup:speech` downloads once (190 MB) into `downloads/`, which Git
ignores. YouTube URLs use the YouTube transcript skill to retrieve captions
online.

Skills keep what they generate, such as to-markdown's conversion cache, in a
folder of their own under the system temp folder, so nothing builds up in your
home folder.

Skills with code resolve their packages from the root `node_modules`, so keep
them inside this repository.

Other skills declare runtime and system-tool requirements in their `SKILL.md`
and references. The reverse-engineering CLI needs Ghidra, Java or LLVM only
for the native-analysis commands that use them. Read its
[tool requirements](skills/reverse-engineering/references/tools.md) before use.
The root setup script does not install these tools.

`bun setup.ts --check` checks the installation without downloads. Pass skill
names to check only those, for example `bun setup.ts --check schema-peek`. The
script also works when invoked from another directory.

## Development

[AGENTS.md](AGENTS.md) holds the rules a change must follow. The layout is:

| Path | Holds |
| --- | --- |
| `skills/<name>/` | One skill: `SKILL.md`, `agents/openai.yaml`, and optional `references/` and `scripts/` |
| `skills/<name>/scripts/check-setup.ts` | The check that `bun run setup` runs for a skill that needs a package, a host tool, or a downloaded file |
| `tests/<name>/` | The skill's tests, with fixtures in `tests/<name>/fixtures/` |
| `lib/`, `tests/lib/` | Code that several skills import (token counts, ZIP and XML readers) and its tests |
| `references/` | Guidance that several skills read, such as prompt compression |
| `package.json`, `bun.lock` | Every skill's packages and the development tools, pinned to exact versions |
| `downloads/<name>/` | Files a skill's setup downloads, such as the speech model. Git ignores the folder |
| `.agents/README.md` | How to read and keep this collection's records, for agents without project-continuity |
| `.agents/DECISIONS.md` | Design choices later changes to these skills must keep, one dated line each |
| `.agents/UPKEEP.md` | What to recheck over time that no package tool reports, such as the speech models and the copied guget skill |
| `.agents/work/` | Ledgers for work in progress on this collection |
| `.agents/archive/` | Closed ledgers, read only for a question about past work |

After setup, run the type check, the lint, and every test from the repository
root:

```bash
bun run check
```

On Windows, the lint needs the Microsoft Visual C++ Redistributable, which a
new Windows install lacks. Without it, Biome exits with code 53 and prints
nothing. Install it with `winget install Microsoft.VCRedist.2015+.x64` or from
[aka.ms/vs/17/release/vc_redist.x64.exe](https://aka.ms/vs/17/release/vc_redist.x64.exe).
The skills themselves don't need it.

Two test folders start real agents, so `bun run check` does not run them. Each
has a README that says when and how to run it:

- [tests/routing/](tests/routing/README.md) checks that a request loads the
  right skill and that the agent then uses the skill's scripts correctly. Run
  it after changing a skill's description.
- [tests/project-continuity/behavior/](tests/project-continuity/behavior/README.md)
  checks that an agent keeps project records the way project-continuity says.

Skill scripts bound what they print in estimated tokens.
`bun lib/tokens.ts FILE...` prints a file's estimate, and `--exact` asks
Anthropic's token-counting endpoint. The
[calibration README](tests/lib/tokens-calibration/README.md) says how the
estimate was fitted and when to fit it again.

Use [skill-authoring](skills/skill-authoring/SKILL.md) when adding or changing
a skill. Its script reports what a skill costs to load, before and after a
change:

```bash
bun skills/skill-authoring/scripts/skill-tokens.ts skills/<name> --expect occasional --base HEAD
```

To update dependencies, list what is behind, then check each row of
`.agents/UPKEEP.md`:

```bash
bun outdated
bun audit
```

With [guget](skills/guget/SKILL.md) installed, `guget list --project . --outdated`
and `--vulnerable` give the same lists.
