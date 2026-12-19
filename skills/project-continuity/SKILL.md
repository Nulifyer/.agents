---
name: project-continuity
description: Use when substantial repository work needs durable intent, progress, or handoff state across sessions or agents, for a project or one task; when resuming, catching up on, or cleaning up project records, a task ledger, or an old thread, branch, or PR; or when tracking, updating, or checking what the project must recheck over time that package tools and CI do not report, such as copied code, pinned tools or models, versions written in docs, or dated external changes, including before a release. Skip routine one-off work.
compatibility: Requires Bun for the validator.
---

# Project continuity

Preserve the user's intended outcome and enough verified state to continue a project, or one task within it, without reconstructing the conversation. Records hold current state, not history: git, the code, and the tracker keep the rest. The host owns goal APIs, agent sessions, scheduling, and permissions.

## Choose proportionate records

Reuse the repository's conventions and trackers rather than starting a parallel system. When the repository tracks plans, decisions, or status another way, or the validator flags an older layout, ask the user once whether to move it to this layout; if not, map the roles below onto what it has. Tools or several agents alone do not justify a record; a bounded question or small self-contained edit needs none.

Project records hold durable goals, boundaries, decisions, and overall progress. Add a task ledger when an independently resumable outcome, such as a feature or part of a project, needs its own scope, acceptance evidence, ownership, dependencies, or handoff state. A long-running standalone task can have a ledger without project records; a simple project can keep its only task in project status.

Write only within existing authority. Create a new record file only when the user asked for durable records, the repository already keeps them, or the user accepts a one-line proposal. Otherwise, and for read-only work, give the proposed record in your response. Records are tracked by git unless the user explicitly opts out, so other clones and later sessions see them. Commit, merge, rebase, or push only when the user asked for it or granted it in advance; otherwise ask. Records waiting to be saved are not a grant.

## Recover intent

Read the governing instructions and relevant records, and compare them with the current request and later steering. Check the worktree, artifacts, and evidence before trusting recorded progress.

To resume a task, use the ledger path from the user or a handoff; otherwise look in the repository's convention and `.agents/work/` for an active match. If several could match, ask instead of choosing or combining silently. Do not load unrelated ledgers.

After a gap, such as an old thread, branch, PR, or ledger, fetch the base branch and read the live state of any PR or issue before trusting the records. Then settle the work as [catch-up](references/catch-up.md) describes. A resume or catch-up request authorizes changes to the records. Merging or rebasing onto the base, closing PRs or issues, deleting branches, and stopping task processes each need their own authority; otherwise propose them.

Keep the requested outcome, its source, scope, constraints, and observable acceptance checks, with confirmed requirements apart from assumptions. Never let a current tactic or the next failing check replace the user's goal. When the user changes the goal, update affected acceptance checks, record the source, and keep compatible work. Resolve consequential ambiguity before dependent implementation while continuing independent authorized work. Use project-inception when a new project, or a large feature, rework, or redesign, has goals, scope, or design not yet agreed; not for routine choices.

## Give each fact one home

In the standard layout, records live under `.agents/`, and each exists only once the project needs it. Write a fact to the one record that holds its kind, link it from any other record that needs it instead of repeating it, and cut it when that record's rule says so:

- `README.md`: read order and record rules for models without this skill. It comes with the first record of any kind.
- `PLAN.md`: agreed outcome, scope, boundaries, phases, and success conditions, once the project has a goal beyond one task. Cut a finished phase to one line.
- `DECISIONS.md`: from the first project-wide choice later work must keep, including one a closing ledger hands on, one line each: `- YYYY-MM-DD-slug: choice; reason (rejected: X). Evidence: <commit or lasting path>. Revisit when: <condition>.` The rejected and revisit parts are optional; never a specification or test result. A replaced choice stays as one line under Superseded decisions, so later work does not reopen it.
- `STATUS.md`: once several tasks need coordinating or the plan has phases to track, the phase (`definition` while the plan is being agreed), verified capability, links to active tasks, integration blockers, and the coordinator's next action. Its sections are fixed: rewrite one when it changes, and add none.
- `TESTING.md`: once the project has repeatable checks, how to run them, what counts as evidence, and what the checks do not cover yet, never results or a list of every test.
- `work/<task>.md`: one task ledger, in the template below. Link project constraints instead of copying them.
- `work/<task>/`: that task's working files, such as research, audits, briefs, mockups, and evidence the ledger points to.
- `reference/<subject>.md`: facts later work relies on that are not product documentation, such as architecture, contracts, observed behavior, and research or audit results. Correct or cut a fact that stopped being true.
- `UPKEEP.md`: from the first item, the list under Track upkeep.
- `archive/`: closed ledgers and their folders, read only for a question about past work.

Without that layout, map these roles onto the repository's records; a standalone ledger still defaults to `.agents/work/<task>.md` and upkeep to `.agents/UPKEEP.md`. When the repository already documents architecture or contracts for contributors, such facts go there instead of `reference/`. User-facing documentation, such as the README and `docs/`, changes only as part of the product, through repo-docs when available. It never stores agent findings, plans, or status.

A project file names a task and links its ledger; the ledger owns everything else about the task. In `PLAN.md`, a phase or scope area a task delivers is one line with the link. In `STATUS.md`, an Active tasks entry is the link, owner, and status. `DECISIONS.md` takes a task's choice only when it binds other work, and `TESTING.md` takes a task's check only once it is a repeatable project gate. If a project-file line would change whenever the ledger changes, it repeats the ledger: replace it with the link. [The artifact contract](references/artifact-contract.md) lists what each project file keeps.

Move a task decision that becomes project-wide to `DECISIONS.md` and leave a link. Keep clones, caches, build output, datasets, and bulk captures out of `.agents/`: put them in an ignored scratch directory and record how to regenerate them.

Root `AGENTS.md` must point to `.agents/README.md`, so a model without this skill finds the records. With the first record, run this skill's `scripts/continuity.ts init --project-root <absolute-root>` with Bun: it writes `README.md`, the pointer section, and a `CLAUDE.md` importing `AGENTS.md`, and never overwrites. `init plan status` also starts those records, and `--ledger <name>` a ledger. Replace each template line with confirmed content, "None.", or "Not decided; see <open-question section>." while the question is open.

Read [the artifact contract](references/artifact-contract.md) before adopting or changing the standard layout, when the validator reports a problem, and when the user asks to clean up or shrink the records.

## Coordinate ownership

Each record has one writer at a time: whoever is doing the task for its ledger, and the coordinator for project status and integration priorities. A user's request to work on a task authorizes updating its ledger, whoever `Owner` names. When another agent is working on that task now, return your results to it instead. In solo or standalone work, the responsible agent fills every role. Ownership transfers at handoff or authorized resume; an old timestamp does not prove abandonment.

Brief workers through subagent-handoff when available. Workers return findings, changes, evidence, and unknowns to the task owner for verification unless assigned their own record. Concurrent writers never share a ledger, and no agent, batch, or commit gets a ledger of its own. A handoff packet is a bounded view; the ledger stays the durable record.

Keep a runnable next action and its prerequisites for each independent task. A blocked task or project priority must not stop unrelated work. Recheck shared files before writing and route ownership conflicts through the coordinator.

A ledger travels with the branch or worktree doing its task. Link a new ledger from `STATUS.md` in the change that adds it, and change other project files in the change that merges the work, so each branch's records agree with its code.

## Deliver verified batches

Choose a coherent result that advances acceptance. Split work when ownership, lifetime, risk, or proof differs. Run focused checks, then applicable integration or project gates. Reuse evidence only while its identities and assumptions hold. A worker's report or passing compilation does not establish integration or completion.

Commit permission does not gate this loop. When commits are authorized, use the git skill if available, stage only inspected batch changes, and preserve concurrent work. Otherwise record the verified uncommitted result and continue within existing authority.

When progress stalls, keep the failing boundary and choose the cheapest observation that can resolve it, using reverse-engineering or oracle-lab when relevant. Do not repeat broad collection without a new question.

## Track upkeep

`UPKEEP.md` lists anything the project must recheck over time that no package tool or CI reports, such as copied code or configuration, a downloaded model, a version written in docs, or an API sunset. Pinned packages need no row; an upkeep or release check reviews them from the package manager's outdated list. Add a row in the change that introduces the item. Check on an upkeep request, before a release or deployment, and when the validator flags a row; check one row before changing files under its `Path`. For any of these, read [upkeep](references/upkeep.md) first.

## Keep records current

Update a task's record after a durable decision, finding, scope change, completed phase, or meaningful verification, not after every command. Before handoff, a session boundary, or compaction, make its state, evidence, blockers, owner, and next action current. Update project status when capability, coordination, or integration changes.

Edit in place: replace the stale line instead of adding a newer one beside it. A record never gains a section or row per session, date, commit, release, or run, because git and the tracker already hold those. Point to evidence such as paths, revisions, tests, artifacts, issue comments, or user decisions. Never paste raw logs, large output, secrets, credentials, or speculation.

Complete a task only when its acceptance checks and required integration pass or an authorized exception is recorded, carrying unresolved limitations into its risks. Complete the project only against its success conditions. Mark the ledger `complete`, or `dropped` when the work is no longer needed.

Retire a closed ledger once its outcome is accepted or its drop is settled: move decisions later work must keep to `DECISIONS.md`, starting it if needed, as one dated line each, and lasting facts to their home, remove or update every project-file link to it, then move the ledger and its folder to `archive/`. Retire your own task's ledger when you close it, and others during a catch-up or a requested cleanup, not during unrelated work. Delete a record only on request.

When `.agents/` holds any record, resolve `scripts/continuity.ts` from this skill and run `validate --project-root <absolute-root>` with Bun. Fix errors in records the current work needs. A warning marks a record to clean up: do it when the record is yours or the request covers it, otherwise report it. Never create a project record only to satisfy the validator; it needs only `README.md` and the pointer. Passing validation does not prove truthful progress.

## Task ledger template

Every ledger uses these sections in this order, so any agent can resume one without learning a new layout; `init --ledger <name>` writes this template. Do not add sections: assumptions and open questions go in `Risks and unknowns`, a step plan in `Current state`. Fill a placeholder only with what another agent needs to continue. `Status` takes only the listed values; a qualifier goes in `Current state`.

```markdown
# <task name>

Status: active | blocked | complete | dropped
Owner: <person or lasting role who answers for the task, never a session or worktree>
Repository: <root or package>
Base: <branch or revision when it matters>
Project: <parent plan link when applicable>
Request source: <durable reference or faithful statement of the user ask>

## Goal
<current requested outcome, distinct from assumptions and implementation tactics>

## Acceptance checks
- [ ] <observable completion condition>

## Scope
In: <owned areas>
Out: <explicit exclusions>

## Current state
Phase: <current phase>
Plan: <remaining steps, when more than the next action is known>
Dependencies: <prerequisites or none>
Integration: <required integration and its state, or not applicable>
Next action: <one concrete next action>

## Decisions
| Decision | Reason | Evidence |
<local choices, goal changes with source, authorized exceptions; mark replaced rows "superseded by <row>">

## Findings
| Finding | Evidence | Status |

## Changes
| Path or artifact | Change | Verification |
<one row per area, updated in place; where the work lives, such as a branch or PR>

## Risks and unknowns
- <assumption to confirm, open question, or limitation, and what would settle it>
```
