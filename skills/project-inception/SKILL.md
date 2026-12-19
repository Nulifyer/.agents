---
name: project-inception
description: Use when starting a new project from scratch, or planning a large feature, rework, migration, or redesign, whose goals, scope, design, or proof of completion are not yet agreed. Do not use for a well-scoped task, or for long work that is already agreed; use project-continuity for that.
compatibility: Requires Bun and the project-continuity skill.
---

# Project inception

Agree with the user on what to build before implementation expands, and write each agreed answer into project-continuity's records as it is settled. Continuity owns the record format and keeps the records afterward; load it with this skill.

## Choose the level

1. Read the repository's instruction file, its records under `.agents/` or its own tracker, and the smallest relevant set of docs, entrypoints, and tests.
2. Decide the level by asking whether the work changes the project's goal, scope, or boundaries:
   - **New project**, or a redesign or rework that changes them: project level. Write the project files the answers need, usually `PLAN.md`, `STATUS.md`, and `TESTING.md`, and `DECISIONS.md` once a choice is confirmed. Start missing ones with continuity's `scripts/continuity.ts init --project-root <absolute-root> plan status testing`, which also writes `.agents/README.md` and the `AGENTS.md` pointer.
   - **Large feature, or a rework or redesign of one part**: work level. Write one ledger, started with `init --project-root <absolute-root> --ledger <task>`, with research and design notes in `.agents/work/<task>/`. Without project files, the ledger stands alone with only the README and pointer that `init` writes; start a project file only when an answer needs it, such as `DECISIONS.md` for a choice that binds other work.

   A project-level redesign also gets a ledger for each independently resumable workstream, and settles every active ledger against the new plan, rescoping or dropping it as continuity's catch-up describes.
3. If the repository tracks plans or decisions another way, or the validator flags an older layout, ask the user once whether to move it to this layout before writing.
4. Invoking this skill authorizes creating records at the chosen level. Before writing, name the files you will create or change in one line. Commits still need the user's permission.

## Run decision rounds

Cover only choices that would materially change the implementation, and skip what the records or repository already answer:

- At every level: desired outcome, users, and observable success; included and excluded scope; the evidence that closes a milestone; delivery and commit policy for autonomous work.
- For a new project: platform and compatibility boundaries; features to keep, drop, replace, or defer; architecture, ownership, security, performance, and deployment constraints.
- For a feature, rework, or redesign: what must keep working, such as users, data, APIs, and file formats; what is replaced, kept, or removed; rollout and migration; how to prove the new behavior matches the old where it should, with oracle-lab when relevant; how it ranks against active tasks, and whether done means merged or released.

In each round, ask every question that can be answered now. Number them, and give each concrete alternatives and a recommended answer the user can accept with "yes". If the evidence does not support a recommendation, say so. Hold questions that depend on an open answer for the next round. Look up facts instead of asking for them. Small read-only probes or prototypes are allowed when they answer a question. Do not begin broad implementation until the goal, exclusions, first milestone, and acceptance evidence are settled.

## Write as you go

Write the records when you ask the first round, and update them after each answer, so an interrupted inception resumes like any other task. Record only confirmed answers. Keep each open question in the level's open-question section instead of choosing silently, and replace every template line with confirmed content, "None." when nothing applies, or "Not decided; see <that section>." At project level, keep `STATUS.md` at `Phase: definition` until the rounds end.

| Answer | Project level | Work level |
| --- | --- | --- |
| The ask and its source | `PLAN.md` Goal | `Request source`, `Goal` |
| Observable success | `PLAN.md` Success conditions | `Acceptance checks` |
| Scope, and what must keep working | `PLAN.md` Scope, Product boundaries | `Scope` |
| Architecture and other constraints | `PLAN.md` Architecture boundaries | `Decisions` |
| A choice later work must keep | a `DECISIONS.md` line | a ledger `Decisions` row; also a `DECISIONS.md` line, starting the file if needed, only when it binds other work |
| Evidence standard and checks | `TESTING.md` | `Acceptance checks`; `TESTING.md` once a check is a repeatable project gate |
| First milestone and next step | `PLAN.md` Phases, `STATUS.md` Next action, with `Phase: definition` until the rounds end | `Current state`, with `Phase: definition` until the rounds end |
| Open questions | `PLAN.md` Open planning questions, `DECISIONS.md` Open decisions | `Risks and unknowns` |
| Delivery and commit policy | root `AGENTS.md` | root `AGENTS.md`, or the ledger's `Decisions` when it covers only this task |

At work level with project files, link the ledger from `STATUS.md` Active tasks, and add a `PLAN.md` phase line only when the work is a planned phase or changes the success conditions. Project files name the work and link the ledger; continuity's "Give each fact one home" says what each keeps.

## Completion

Inception is complete when:

- the user has agreed to the consequential boundaries and the delivery policy;
- no template line or "Not decided" remains outside the open-question sections, and `Phase:` has moved past `definition`;
- the first milestone, or the ledger's acceptance checks, name the evidence that closes it;
- each initial task has an owner and a runnable next action;
- continuity's validator passes, with no "Not decided" warning.

From then on, project-continuity governs the records.
