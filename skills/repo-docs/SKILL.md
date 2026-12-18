---
name: repo-docs
description: Use when adding, updating, or reorganizing a repository's documentation, such as documenting a feature, command, or process or refreshing the README, and when asked where content belongs among README, docs/, CONTRIBUTING, AGENTS.md, or a changelog. Do not use for rewording in place, code comments, agent work records, or skill files.
---

# Repository docs

Each kind of content in a repository has one home. Decide the home before you write, put the content there, and link to it from other files instead of copying it. Placement is the repository owner's style choice, so the repository's own layout and rules come before the defaults below.

## Read the existing layout first

Before you add or move documentation:

1. Read the README's headings, the docs index (`docs/README.md` or a site config such as `mkdocs.yml`), CONTRIBUTING, and the root AGENTS.md.
2. Look for a stated documentation rule, often in a CONTRIBUTING section about documentation or submitting changes, or in AGENTS.md. Follow it.
3. Find where comparable content already lives and put the new content beside it. If the README already holds Setup and Development sections, a new development command goes there, not into a new CONTRIBUTING.md.

Use the defaults only for content the repository has no place for yet. Do not reorganize an existing layout unless asked. Propose the move in one line instead.

## Default homes

| Content | Home |
| --- | --- |
| What the project is and who it is for, headline features, install, one first run, a screenshot or demo, links onward | README. Keep it about the product and readable in a minute or two. |
| End-user tasks and reference: full CLI reference, settings, configuration, troubleshooting, per-platform or per-integration guides, upgrades | `docs/`, indexed from `docs/README.md` once there are several pages |
| Working on the project: build, run, checks, recording demo media, dependency updates, releasing, what a change must include | CONTRIBUTING.md. Larger maintainer material such as architecture may go in `docs/` under its own heading; follow what the repository does. |
| Rules an agent must follow on every task and cannot infer from the code, with pointers to where details live | AGENTS.md, kept short. A CLAUDE.md beside it holds only `@AGENTS.md`. |
| User-visible changes per release | CHANGELOG.md when the repository keeps one. Do not start one unasked. |
| Building or using one package, sample, or subdirectory | That directory's README |
| Agent work records: plans, status, research, audit reports, task ledgers | Not documentation. They stay in `.agents/`, where project-continuity lays them out. Never README, `docs/`, or CONTRIBUTING. |

## Place the content

- Give each fact one home and link to it from elsewhere. The README keeps the shortest path, such as one install command, and links to the full page.
- Put a process rule in the doc that owns the process. A rule that agents must watch the release workflows goes in the release section of CONTRIBUTING or `docs/releasing.md`. Add a one-line pointer in AGENTS.md only when agents would otherwise skip that section.
- When an AGENTS.md rule needs more than a few lines, write the detail into a doc and reference that doc from AGENTS.md.
- When a change adds a user-visible feature, update the `docs/` page that owns that area. When it adds something users would notice, such as a new command, mode, or integration, also give it one line in the README's feature list if there is one. Refresh screenshots or demo media that show the changed area.
- When the README outgrows its role, or the user asks to shorten or tidy it, move reference detail into `docs/`, creating the folder if needed, and leave a link.
- Link a new `docs/` page from the docs index, and from the README when it covers a main task.

## Check before finishing

- Every command in the README or a getting-started page runs as written from a fresh clone or install. Run it, or report that it was not run.
- New and moved pages are reachable from their index, and no link points to a removed file or heading.
- No fact is stated in two files that will drift apart.
- Product docs hold no plans, status, research, or audit reports.
