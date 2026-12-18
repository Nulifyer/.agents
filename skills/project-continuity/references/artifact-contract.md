# Standard layout contract

SKILL.md names what each `.agents` record holds and when to cut from it. Around
those records, the repository root keeps `AGENTS.md` with stable rules, routing,
and delivery policy for harness discovery, and `CLAUDE.md` with only an
`@AGENTS.md` import for Claude Code. Neither holds progress or evidence.

## Required sections

`PLAN.md`: Goal, Success conditions, Scope, Product boundaries, Architecture
boundaries, Phases, Open planning questions.

`DECISIONS.md`: Binding decisions, Open decisions, Superseded decisions.

`STATUS.md`: Project state, Next action, Blockers, Verification, and one of two
task views:

- A simple project uses `Current batch` and `In progress`.
- Independent workstreams replace both with `Active tasks`. Each entry links a
  ledger and names its owner, without copying its findings or next action.
  Local links are relative to `STATUS.md`, for example `[API](work/api.md)`;
  external tracker links are allowed. With no tasks left, write "No active
  tasks." The section must never be empty.

`Next action` must be nonempty. It holds the coordinator's priority, not a
copy of each task's next action. `Verification` names the gates that pass now
and the revision they passed at, not their output.

`TESTING.md`: Evidence standard, Fast checks, Full checks, Environment, Known
gaps.

`.agents/README.md`: Maintenance rules.

A ledger in `work/` has a `Status:` line holding exactly `active`, `blocked`,
`complete`, or `dropped`.

`UPKEEP.md` is optional. [upkeep.md](upkeep.md) gives its rules. It holds one table with the header
`| Item | Version | Checked | Check for new | Note |`. Every row fills the
first four cells, and `Checked` is a valid `YYYY-MM-DD` date.

`work/<task>/`, `reference/`, and `archive/` have no required structure. Name
files by subject, never by session, agent, commit, or run.

Custom sections are allowed. Keep user notes unless the user removes or
supersedes them.

## What the validator reports

With only ledgers or an upkeep table under `.agents/` and no project records, it
checks those alone. Otherwise it checks the whole layout.

Errors: a missing record or required section, an invalid upkeep table, a
`STATUS.md` link to a local ledger that does not exist, and a ledger in `work/`
with a missing or unlisted `Status:` value.

Warnings, each naming a record to clean up:

- A record over its size threshold in estimated tokens, since every session
  that reads it pays for all of it: `README.md` 2,000, `PLAN.md` 5,000,
  `DECISIONS.md` 5,000, `STATUS.md` 2,500, `TESTING.md` 3,500, `UPKEEP.md`
  1,500, each ledger 4,000. `bun lib/tokens.ts FILE` in this skill collection
  counts a file.
- A `complete` or `dropped` ledger still in `work/`.
- Dated headings in `STATUS.md` or a ledger.
- A row marked superseded under Binding decisions.

It does not check ownership, acceptance evidence, or completion, read
`work/<task>/`, `reference/`, or `archive/`, or fetch remote links or upstream
versions.

## Clean up and compact

Do this when the validator warns, when a record has grown past what a session
should pay to read, or when the user asks to clean up or shrink the records.
Work through each affected record in this order:

1. Cut what another source already holds: finished batches and checklists,
   entries per commit, release, date, or session, pasted output, and lists of
   every test. Git, the tracker, and the checks themselves keep them.
2. Move what sits in the wrong record to its home in SKILL.md's table. A
   specification or observed behavior inside a decision row goes to
   `reference/` or the contributor docs, leaving the choice and its reason. A
   result goes to an evidence file the record points to. A task's detail in
   `STATUS.md` goes to its ledger.
3. Reduce each superseded decision to one line under Superseded decisions, and
   drop the lines nothing current depends on.
4. Retire closed ledgers as SKILL.md describes.
5. Rewrite what remains as current state. Keep every binding or open decision,
   success condition, unresolved risk, blocker, and next action. A warning
   never justifies deleting intent or evidence that is still needed.
6. Text that nothing else holds and that still explains a current decision or
   risk goes to `archive/<subject>.md`.
7. Run the validator again. Report what moved where, and each record's size
   before and after.
