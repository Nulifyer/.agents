---
name: project-inception
description: Use when starting or substantially redefining a project whose goals, boundaries, feature choices, architecture, or proof of completion are not yet agreed. Do not use for a well-scoped implementation task in an established project.
compatibility: Requires Bun to run the bundled bootstrap script.
---

# Project inception

Turn an underspecified project into an agreed, durable working contract before implementation expands.

## Establish the boundary

1. Read the repository's instruction file and the smallest relevant set of existing plans, documentation, source entrypoints, and tests.
2. Decide whether the repository already answers the consequential questions below. Do not repeat settled questions.
3. For a new or lightly specified project, conduct focused decision rounds with the user. Cover only choices that would materially change the implementation:
   - desired outcome, users, and observable success;
   - included and excluded scope;
   - platform and compatibility boundaries;
   - features to keep, drop, replace, or defer;
   - architecture, ownership, security, performance, and deployment constraints;
   - evidence required before a phase or project is called complete;
   - delivery and commit policy for autonomous work.
4. In each round, ask every question that can be answered now. Number them, and give each concrete alternatives and a recommended answer the user can accept with "yes". If the evidence does not support a recommendation, say so. Hold questions that depend on an open answer for the next round. Look up facts instead of asking for them. Record only confirmed decisions. Keep unresolved choices visible rather than choosing silently.
5. Do not begin broad implementation until the goal, exclusions, first milestone, and acceptance evidence are settled. Small read-only probes or prototypes are allowed when they answer a decision question.

## Create the durable project state

Reuse an existing project convention when it already owns the required state. For the standard project record suite, resolve `scripts/bootstrap.ts` relative to this file, run it with Bun, and pass the absolute repository root through `--project-root`. Run it only when the user asked for project records or accepts a one-line proposal to create them. Do not bootstrap a project suite solely for one standalone task.

The script creates missing files without overwriting existing content. Fill the generated sections from repository evidence and confirmed user decisions:

- root `AGENTS.md`: stable repository rules and a short pointer to the work state;
- root `CLAUDE.md`: only the line `@AGENTS.md`, so Claude Code reads the same rules; when one already exists, add that import instead of copying rules;
- `.agents/PLAN.md`: end goal, scope, boundaries, phases, and success conditions;
- `.agents/DECISIONS.md`: binding decisions and unresolved choices;
- `.agents/STATUS.md`: verified project state, one current batch or linked active tasks, integration blockers, and the coordinator's next action;
- `.agents/TESTING.md`: commands and evidence that prove progress;
- `.agents/README.md`: fixed read order and maintenance rules;

Preserve existing instructions and custom sections. Add missing standard sections instead of replacing the user's prose. Inception's plans, research, and findings stay under `.agents/`, and project-continuity decides which record holds each fact. User-facing docs, such as the README and `docs/`, change only as part of the product.

Task ledgers are optional and coexist with these records. project-continuity owns when to create one, its template, and its lifecycle.

## Keep the records bounded

- Store current truth, not a transcript. Git owns history.
- Replace stale status instead of appending daily entries.
- Keep active or open choices future work must preserve in `DECISIONS.md`. Do
  not record task completion there.
- Put facts later work relies on in `.agents/reference/<subject>.md`, or in the
  repository's contributor docs when it already documents architecture or
  contracts there.
- Keep commands and evidence rules in `TESTING.md`; put exact results in
  evidence files under the task's `.agents/work/<task>/` and only current
  failures in `STATUS.md`.
- Keep stable goals and phase definitions in `PLAN.md`; do not use it as a task diary.
- Preserve user-added sections. If a standard file becomes hard to scan, shorten repeated prose before splitting it.

## Completion

Inception is complete when the user has agreed to consequential boundaries and
delivery policy, the chosen records have current content, each initial task has
an owner and runnable next action, and the evidence standard defines what
closes the first milestone. Do not create task files when project status
already tracks the work adequately.
