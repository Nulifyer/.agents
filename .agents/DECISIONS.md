# Decisions

## Binding decisions
- 2026-12-19-inception-picks-level: project-inception writes project files when the work changes the project's goal, scope, or boundaries, and otherwise one work ledger; a project-wide redesign rescopes or drops existing ledgers; because continuity already splits project files from ledgers. Evidence: skills/project-inception/SKILL.md.
- 2026-12-19-continuity-owns-format: project-continuity owns the templates, `init`, and validation, in scripts/lib/records.ts; inception calls `init` and restates none of continuity's rules; because copied template text drifted between the skills (rejected: inception's own bootstrap script). Evidence: 6ffa7c7.
- 2026-12-19-inception-writes-early: inception writes records from its first round of questions, with open questions in the open-question sections and STATUS at `Phase: definition`; because an interrupted inception then resumes like any task. Evidence: skills/project-inception/SKILL.md.
- 2026-12-19-inception-authorizes-records: invoking inception authorizes creating records at its level after naming the files; commits still need the user's permission. Evidence: skills/project-inception/SKILL.md.
- 2026-12-19-records-tracked: records are tracked by git unless the user explicitly opts out; because other clones and later sessions must see them. Evidence: 6962095.
- 2026-12-19-records-once-needed: each record exists only once the project needs it; only the AGENTS.md pointer and `.agents/README.md` are required, and the validator checks each record that exists; because each file serves its own purpose (rejected: creating every project file up front). Evidence: 1fdd270.
- 2026-12-19-link-not-copy: a project file names a task in one line and links its ledger; a line that would change whenever the ledger changes is a copy; because each fact has one home and one writer. Evidence: skills/project-continuity/SKILL.md.
- 2026-12-19-dated-decisions: decisions are one line each with a `YYYY-MM-DD-slug` ID, the rejected and revisit parts optional; superseded lines stay, moving to `archive/decisions.md` past the size threshold; because dated slugs are grep-able and do not collide across branches (rejected: numbered IDs, required "Revisit when"). Evidence: skills/project-continuity/references/artifact-contract.md.
- 2026-12-19-upkeep-scope: UPKEEP.md lists anything the project must recheck over time that no package tool or CI reports, in the columns Item, Path, Version, Checked, Check for new, Note; `Version` is what is in use, a newer one goes in Note as "behind: x", and Checked over 90 days warns. Evidence: skills/project-continuity/references/upkeep.md.
- 2026-12-19-pinned-package-review: pinned packages get no upkeep row; upkeep and release checks review them with the package manager's own outdated and audit commands, named on UPKEEP.md's first line, and use guget only when installed; because users may not have guget. Evidence: skills/project-continuity/references/upkeep.md.
- 2026-12-19-plain-markdown: records stay plain Markdown with one entry per line, so grep is the query tool; because a model without the skill cannot find skill scripts (rejected: a summary or query command, until reading the files proves too costly). Evidence: .agents/README.md.

## Open decisions
- Whether PLAN.md's Product and Architecture boundaries sections become optional.
- Whether `init` writes pointers into harness files other than AGENTS.md and CLAUDE.md, such as GEMINI.md.
- Whether the validator stops warning about git-ignored records after the user opts out of tracking.

## Superseded decisions
- None.
