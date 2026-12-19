# Standard layout contract

SKILL.md names what each `.agents` record holds and when to cut from it. Around
those records, the repository root keeps `AGENTS.md` with stable rules, routing,
delivery policy, and the Project records section that points to `.agents/`, and
`CLAUDE.md` with only an `@AGENTS.md` import for Claude Code. Neither holds
progress or evidence. `continuity.ts init` writes the templates, including the
ledger's, which live in `scripts/lib/records.ts`; the validator checks against
the same file.

## Required sections

A record is checked once it exists, and none is required before the project
needs it, except `README.md`, which comes with the first record of any kind.

`PLAN.md`: Goal, Success conditions, Scope, Product boundaries, Architecture
boundaries, Phases, Open planning questions.

`DECISIONS.md`: Binding decisions, Open decisions, Superseded decisions.

`STATUS.md`: Project state, Next action, Blockers, Verification, and one of two
task views:

- A simple project with no open ledger uses `Current batch` and `In progress`.
- Once `work/` holds an `active` or `blocked` ledger, `Active tasks` replaces
  both and links every such ledger, one line each: link, owner, status.
  Local links are relative to `STATUS.md`, for example `[API](work/api.md)`;
  external tracker links are allowed. With no tasks left, write "No active
  tasks." The section must never be empty.

`Next action` must be nonempty. It holds the coordinator's priority, not a
copy of each task's next action. `Verification` names the gates that pass now
and the revision they passed at, not their output.

`TESTING.md`: Evidence standard, Fast checks, Full checks, Environment, Known
gaps.

`.agents/README.md`: Maintenance rules.

A ledger in `work/` keeps the template's sections in order and has a
`Status:` line holding exactly `active`, `blocked`, `complete`, or `dropped`.

`UPKEEP.md` starts with a line naming the package manager's outdated and audit
commands, then one table. [upkeep.md](upkeep.md) gives its rules.

`work/<task>/`, `reference/`, and `archive/` have no required structure. Name
files by subject, never by session, agent, commit, or run.

Custom sections are allowed. Keep user notes unless the user removes or
supersedes them.

## What a project file keeps when a ledger exists

| Project file | Keeps | Stays only in the ledger |
| --- | --- | --- |
| `PLAN.md` Scope, Phases | One line per area or phase a task delivers: name, relation to other work, link | The task's scope detail, plan steps, acceptance checks |
| `PLAN.md` Success conditions | The project outcome, linking the ledger whose checks prove it | The detailed checks |
| `PLAN.md` Open planning questions | Questions that change the project's goal or boundaries | The task's questions, under Risks and unknowns |
| `DECISIONS.md` | Choices that bind more than one task or the whole project | Choices local to the task, in its Decisions table |
| `STATUS.md` Active tasks | Link, owner, status | Current state, findings, next action |
| `STATUS.md` Blockers | Blockers between tasks or to integration | The task's own blockers |
| `STATUS.md` Project state | A capability once it is integrated | Progress toward it |
| `TESTING.md` | A check once it is a repeatable project gate | Checks that prove only one task's acceptance |

When a task gets a ledger, move its detail out of `STATUS.md` or `PLAN.md`
into the ledger instead of copying it.

## Decision lines

One line per decision, so `grep` returns whole entries:

```markdown
- 2026-12-19-sqlite-index: Store the index in SQLite; one local writer, no server to run (rejected: Postgres). Evidence: a1b2c3d. Revisit when: a second writer appears.
```

The ID is the date the decision was made and a short slug, unique even across
parallel branches. Evidence names something that survives archiving: a commit,
a tracked path outside `work/`, or a link. `rejected` and `Revisit when` are
optional. A superseded decision keeps its ID and one line under Superseded
decisions, naming what replaced it.

## Older layouts

The validator warns, and does not fail, on two older layouts: `UPKEEP.md`
without a `Path` column, and binding decisions without date-and-slug IDs, such
as a table with `D1`, `D2`. Ask the user before converting either. To convert
decisions, give each the date it was made (from git or its evidence, else the
conversion date) and a slug, and rewrite rows as lines. To convert upkeep, add
the `Path` column, filled where the item has local files.

## What the validator reports

With any record under `.agents/`, it checks the root `AGENTS.md` pointer, the
`README.md`, and each record that exists.

Errors:

- no root `AGENTS.md`, or one that never mentions `.agents/README.md`;
- no `.agents/README.md`;
- a missing required section, or template text left in a record;
- a local Markdown link in a project file or ledger that does not resolve;
- an `active` or `blocked` ledger that `STATUS.md` does not link under
  `Active tasks`;
- a ledger with a missing or unlisted `Status:` value, or with the template's
  sections missing or out of order;
- an invalid upkeep table, a row after the table ends, or an upkeep `Path` that
  does not exist.

Warnings, each naming a record to clean up:

- A record over its size threshold in estimated tokens, since every session
  that reads it pays for all of it: `README.md` 2,000, `PLAN.md` 5,000,
  `DECISIONS.md` 5,000, `STATUS.md` 2,500, `TESTING.md` 3,500, `UPKEEP.md`
  1,500, each ledger 4,000. `bun lib/tokens.ts FILE` in this skill collection
  counts a file.
- "Not decided" outside the open-question sections: the plan is not agreed yet.
- An Active tasks entry longer than one line.
- A `complete` or `dropped` ledger still in `work/`.
- Dated headings in `STATUS.md` or a ledger.
- A superseded line under Binding decisions; a decision without a real
  date-and-slug ID, on more than one line, or with an ID used twice.
- An upkeep row checked more than 90 days ago, a date in `Version` that has
  passed or is within 90 days, or no line above the table naming the package
  commands.
- A `CLAUDE.md` that does not import `AGENTS.md`, and records git ignores.
- An older layout, as above.

It does not check ownership, acceptance evidence, completion, or plain-text
paths, read `work/<task>/`, `reference/`, or `archive/`, or fetch remote links
or upstream versions.

## Clean up and compact

Do this when the validator warns, when a record has grown past what a session
should pay to read, or when the user asks to clean up or shrink the records.
Work through each affected record in this order:

1. Cut what another source already holds: finished batches and checklists,
   entries per commit, release, date, or session, pasted output, and lists of
   every test. Git, the tracker, and the checks themselves keep them.
2. Move what sits in the wrong record to its home in SKILL.md's table. A
   specification or observed behavior inside a decision goes to `reference/`
   or the contributor docs, leaving the choice and its reason. A result goes to
   an evidence file the record points to. A task's detail in a project file
   goes to its ledger, leaving the link.
3. Reduce each superseded decision to one line under Superseded decisions. When
   `DECISIONS.md` is still over its threshold, move the oldest superseded lines
   to `archive/decisions.md`, which stays searchable.
4. Retire closed ledgers as SKILL.md describes.
5. Rewrite what remains as current state. Keep every binding or open decision,
   success condition, unresolved risk, blocker, and next action. A warning
   never justifies deleting intent or evidence that is still needed.
6. Text that nothing else holds and that still explains a current decision or
   risk goes to `archive/<subject>.md`.
7. Run the validator again. Report what moved where, and each record's size
   before and after.
