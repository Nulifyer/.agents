# Continuity and inception redesign

Status: active
Owner: nulifyer
Repository: this skill collection
Base: main
Project: none; standalone ledger
Request source: nulifyer, 2026-12-19: make project-inception and project-continuity one pair whose records stay findable and actionable by any model months later, in parallel, at a size models can afford to read.

## Goal
Inception agrees what to build and writes the result as continuity records at the right level: project files for a new project or a project-wide redesign, a work ledger for a large feature or a rework of one part. Continuity owns the record format, templates, `init`, and validation. A model with no skill loaded finds the records from `AGENTS.md`, finds a past decision with grep, and can tell whether it still holds. Upkeep lists what the project must recheck over time that no package tool or CI reports.

## Acceptance checks
- [x] `continuity.ts init` creates the project files; inception calls it, and its old `bootstrap.ts` is gone.
- [x] Templates, required sections, and template text live in `skills/project-continuity/scripts/lib/records.ts`, which `init` and `validate` share.
- [x] The validator enforces the rules in the Decisions below, as `references/artifact-contract.md` lists.
- [x] Each rule is stated once in continuity; the scaffold README carries a short copy for models without the skill; inception restates none.
- [x] `bun run check` passes.
- [x] Routing cases pass: inception-feature, inception-redesign, inception-specced, continuity-handoff, continuity-borrowed, continuity-release, continuity-pin.
- [x] Behaviour scenarios pass: inception-new-project, inception-large-feature, legacy-layout-ask, upkeep-borrowed-code, create-ledger, place-facts, close-and-retire, compact-records, upkeep-row, pre-release-check.

## Scope
In: skills/project-continuity/, skills/project-inception/, tests/project-continuity/, tests/routing/cases.ts, README.md, this repo's AGENTS.md pointer and .agents/.
Out: a summary or query command, deferred until reading the files proves too costly.

## Current state
Phase: user review
Dependencies: none
Integration: `bun run check` passes; routing 24/24 and behaviour 20/20 on Opus, medium effort, 2026-12-19
Next action: once the user accepts the change, mark this ledger complete and retire it to `.agents/archive/`.

## Decisions
| Decision | Reason | Evidence |
| --- | --- | --- |
| Inception picks the level: project files when the work changes the project's goal, scope, or boundaries; otherwise one work ledger, linked from `STATUS.md`. A project-wide redesign rescopes or drops existing ledgers. | Continuity already splits project files from work ledgers. | nulifyer, 2026-12-19 |
| Project files name a task in one line and link its ledger; a line that would change whenever the ledger changes is a copy. | One home per fact, one writer per record. | nulifyer, 2026-12-19 |
| Continuity owns templates and `init`; inception calls it. When a repo tracks work another way, ask the user whether to move it to this layout. | The validator had copied the bootstrap's template text across skills. | nulifyer, 2026-12-19 |
| Inception writes records from the first round; pending questions go in the open-question sections. | An interrupted inception resumes like any task. | nulifyer, 2026-12-19 |
| Invoking inception authorizes creating records at its level; the agent names the files first. Commits still need permission. | | nulifyer, 2026-12-19 |
| Records are git-tracked unless the user explicitly opts out. | Other clones and later sessions see them. | nulifyer, 2026-12-19 |
| Decisions are one line each with a `YYYY-MM-DD-slug` ID; rejected alternatives and "Revisit when" are optional; superseded lines are kept and move to `archive/decisions.md` when the file is over its threshold. | Dated and grep-able; no ID collisions across branches. | nulifyer, 2026-12-19 |
| Upkeep covers anything to recheck over time that tools miss, not only copied code. Columns: Item, Path, Version, Checked, Check for new, Note. `Version` is what is in use; a newer one found goes in Note as "behind: x". Warn when Checked is over 90 days; check before changing a row's Path. | Fits copied items and dated changes; stays compact. | nulifyer, 2026-12-19 |
| Plain Markdown, one entry per line so grep is the query tool; no new tool now. | A model without the skill cannot find skill scripts. | nulifyer, 2026-12-19 |

## Findings
| Finding | Evidence | Status |
| --- | --- | --- |
| An independent review of both skills found records hard to find without the skill, decisions without dates, duplicated format rules, and upkeep unfit for copied code. | The rules and checks above | settled |

## Changes
| Path or artifact | Change | Verification |
| --- | --- | --- |
| skills/project-continuity/ | format module, `init`, validator checks, rules in SKILL.md and references | tests/project-continuity/continuity.test.ts |
| skills/project-inception/ | level choice, questions per mode, write as you go, answer mapping, completion by validator; `bootstrap.ts` removed | |
| tests/project-continuity/behavior/, tests/routing/cases.ts | fixtures in current layouts; 4 scenarios and 5 routing cases added | routing 24/24; behaviour 20/20 after the pointer and hold fixes |
| AGENTS.md, .gitignore, .agents/ | pointer section; upkeep table in the Path layout; ledgers tracked | validator passes on this repo |

## Risks and unknowns
- Requiring an `AGENTS.md` pointer for a standalone ledger adds a root file to repos that had none.
- Not agreed: making `PLAN.md` Product and Architecture boundaries optional, and pointers in harness files other than `AGENTS.md` and `CLAUDE.md`.
