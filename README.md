# Shared agent skills

Reusable instructions and command-line helpers for coding agents, shared across
Codex, GitHub Copilot, and OpenCode. Each skill lives in `skills/<name>/`, with a
`SKILL.md` that describes when and how to use it.

## Skills

| Skill | Summary |
| --- | --- |
| [binary-peek](skills/binary-peek/SKILL.md) | List a binary's header, sections, symbols, imports, exports, strings and archive members. |
| [caveman](skills/caveman/SKILL.md) | Use a compressed writing style when explicitly requested. |
| [clear-technical-writing](skills/clear-technical-writing/SKILL.md) | Make technical explanations and instructions easy to follow. |
| [code-symbol-search](skills/code-symbol-search/SKILL.md) | Outline source code and find declarations and their line ranges with Tree-sitter. |
| [codebase-design](skills/codebase-design/SKILL.md) | Decide behavior ownership, module boundaries, interfaces, and testability. |
| [doc-to-markdown](skills/doc-to-markdown/SKILL.md) | Read local documents, saved web pages, email, scans, and recordings as compact Markdown. |
| [dotnet](skills/dotnet/SKILL.md) | Design, implement, refactor, and review C#/.NET code with clear ownership and configuration. |
| [evidence-discipline](skills/evidence-discipline/SKILL.md) | Keep findings and completion claims grounded in evidence. |
| [frontend-design](skills/frontend-design/SKILL.md) | Build and audit frontend layouts, user flows, styling, and interaction states. |
| [git](skills/git/SKILL.md) | Prepare commits and manage pull requests. |
| [guget](skills/guget/SKILL.md) | Inspect, add, upgrade, and remove NuGet, npm, Go, Cargo, Python, and Maven dependencies with guget. |
| [oracle-lab](skills/oracle-lab/SKILL.md) | Establish undocumented behavior through repeatable experiments. |
| [powershell](skills/powershell/SKILL.md) | Write PowerShell commands that parse and report failures. |
| [project-continuity](skills/project-continuity/SKILL.md) | Keep, clean up, and resume project records, task ledgers, and an upkeep table of pinned versions. |
| [project-inception](skills/project-inception/SKILL.md) | Agree on a new project's goals, scope, architecture, and completion criteria. |
| [repo-docs](skills/repo-docs/SKILL.md) | Write and place repository documentation: README, docs/, CONTRIBUTING, AGENTS.md, or a changelog. |
| [repo-map](skills/repo-map/SKILL.md) | Find entrypoints, owners, tests, and conventions in an unfamiliar repository. |
| [reverse-engineering](skills/reverse-engineering/SKILL.md) | Analyze artifacts, recover source, and reconstruct behavior using decompilation and compatibility evidence. |
| [schema-peek](skills/schema-peek/SKILL.md) | List the fields, types, operations, tables and keys of data files, API contracts and databases without printing values. |
| [skill-authoring](skills/skill-authoring/SKILL.md) | Create, revise, and validate agent skills. |
| [sql-schema-explorer](skills/sql-schema-explorer/SKILL.md) | Build a self-contained HTML explorer of a SQL Server, PostgreSQL, MySQL, MariaDB, or SQLite schema. |
| [sqlgo](skills/sqlgo/SKILL.md) | Run and export SQL queries with sqlgo. |
| [stale-code-cleanup](skills/stale-code-cleanup/SKILL.md) | Remove superseded implementations and task-created disk usage. |
| [subagent-handoff](skills/subagent-handoff/SKILL.md) | Define delegated tasks and integrate agent results. |
| [unslop](skills/unslop/SKILL.md) | Remove formulaic AI writing and use concrete language. |
| [worker-supervision](skills/worker-supervision/SKILL.md) | Review ongoing agent work, resolve authorized feedback, and verify follow-through. |
| [workflow-miner](skills/workflow-miner/SKILL.md) | Find reusable improvements in completed work and repeated corrections. |
| [youtube-transcript](skills/youtube-transcript/SKILL.md) | Retrieve, search, and summarize public YouTube captions. |
| [zig](skills/zig/SKILL.md) | Develop and debug Zig systems code. |

## Development workflows

`worker-supervision` reviews an active implementation stream, resolves authorized
feedback with its worker, and checks follow-through without becoming another
code owner. It uses available harness capabilities or supplied transcripts and
repository evidence.

`oracle-lab` defines repeatable black-box and differential experiments against a
reference system. `reverse-engineering` owns artifact analysis and routes
source-informed reconstruction through subsystem ownership and consumer
validation. Its [analysis tools](skills/reverse-engineering/references/tools.md)
export Ghidra code and instructions, search functions/strings, navigate calls
and references, check PE/PDB identity, and recover embedded source-map files.
Its optional case utility checks evidence identity and stale inputs. Clean-room
methods are a separate study branch, used when requested.

## Setup

1. Install Bun and ripgrep. Install Git if you plan to clone the repository.
2. Clone [nulifyer/.agents](https://github.com/nulifyer/.agents) into `~/.agents`:

   ```bash
   git clone https://github.com/nulifyer/.agents.git ~/.agents
   cd ~/.agents
   ```

   Alternatively, use **Code > Download ZIP** on the repository page and extract
   its contents into `~/.agents`.
3. Run setup from that directory:

   ```bash
   bun run setup
   ```

Setup installs every locked package once at the repository root, without
install scripts, then checks each skill that has code. `code-symbol-search` checks
its Tree-sitter grammars and queries and notes a missing ripgrep. `youtube-transcript` checks
its caption client. `schema-peek` checks Bun's SQL and YAML support.
`doc-to-markdown` checks MuPDF and tesseract.js, both WebAssembly packages, on
a PDF with text and OCR. No global Tree-sitter
installation or WASM compiler is needed. First installation needs network
access.

Reading audio and video with doc-to-markdown is optional. It needs `ffmpeg` and
`whisper-cli` from whisper.cpp on PATH, and a speech model that
`bun run setup:speech` downloads once (190 MB). YouTube URLs use the YouTube
transcript skill to retrieve captions online.

Skills with code resolve their packages from the root `node_modules`, so keep
them inside this repository.

Other skills declare runtime and system-tool requirements in their `SKILL.md`
and references. The reverse-engineering CLI requires Python 3.10+, with Ghidra,
Java, or LLVM needed for the relevant native-analysis commands. Read its
[tool requirements](skills/reverse-engineering/references/tools.md) before use.
The root setup script does not install these tools.

`bun setup.ts --check` checks the installation without downloads. Pass skill
names to check only those, for example `bun setup.ts --check schema-peek`. The
script also works when invoked from another directory.

## Development

The root `package.json` and `bun.lock` hold every skill's packages and the
shared development tools. `lib/` holds code that several skills import, such
as the token counter in `lib/tokens.ts`. `tsconfig.json` and `biome.json`
configure the collection-wide type and lint checks. Each skill's tests live in
`tests/<name>/`. After setup, run all code checks from the repository root:

```bash
bun run check
```

`tests/project-continuity/behavior/` starts real agents, so `bun run check`
does not run it. Its [README](tests/project-continuity/behavior/README.md)
says when and how to run it.

Use [skill-authoring](skills/skill-authoring/SKILL.md) when adding or changing a skill.
