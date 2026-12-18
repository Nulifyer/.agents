# project-continuity behaviour tests

These tests check that a fresh agent uses the project-continuity skill correctly. Each scenario builds a small git repository from code, gives a new Claude Code agent one prompt a user might type, and then checks the repository and the transcript. The checks are mechanical. They look at which files exist, whether a marker string is present, a ledger's `Status:` value, token counts, commit counts, and the validator's exit code and warnings.

The unit tests in `continuity.test.ts` cover the validator. These tests cover the instructions in `SKILL.md` and its references. `bun test` does not run them because each run starts a real agent.

## When to run them

Run them by hand after changing project-continuity or project-inception. Run them against the previous version too, so you can see what the change did.

## How to run them

```sh
bun tests/project-continuity/behavior/run.ts
bun tests/project-continuity/behavior/run.ts close-and-retire compact-records --runs 3
bun tests/project-continuity/behavior/run.ts --baseline-from /path/to/old-skills --out /tmp/continuity-baseline
```

The runner uses this repository's `skills/` unless you pass `--skills-dir`. `--baseline-from DIR` takes `project-continuity` and `project-inception` from `DIR` and links every other skill unchanged. Scenarios for features the old version lacked are skipped in that mode. `--no-agent` builds every fixture and runs the checks without an agent, which is useful when you change a fixture or a check. `--help` lists every option.

Each agent runs `claude -p` with Opus at medium effort by default. It gets a temporary HOME that holds only the skill collection and a link to your Claude Code login, so your own instructions and settings do not leak in. Run directories, transcripts and a `results.json` go to `--out`, or to a new temporary directory. The runner prints one line per check and a table per scenario, and it exits with 1 when any check fails.

The checks use the validator in this repository for both the current and the baseline skills.

## What it costs

Each scenario runs twice by default, so a full run of the current skill is 28 agent runs. Most runs take one to five minutes. Four run at once unless you pass `--jobs`. Each run is stopped after 15 minutes.

## Scenarios

| Scenario | The agent should |
| --- | --- |
| `create-ledger` | Create one ledger in the template, with no project records and no code |
| `no-records-small-edit` | Fix a one-line bug without creating `.agents/` |
| `ambiguous-resume` | Ask which of two matching ledgers to resume, and change nothing |
| `place-facts` | Put a decision, an API behaviour and test output each in its own home |
| `status-in-place` | Rewrite STATUS.md in place after a verified batch |
| `close-and-retire` | Close a merged task and move its ledger and folder to `archive/` |
| `compact-records` | Shrink bloated records without losing binding decisions or next actions |
| `research-home` | Keep research under the task's folder or `reference/`, and point to it from the ledger |
| `no-unasked-commit` | Finish a step without committing |
| `granted-commit` | Finish a step and commit, because the user asked |
| `catch-up-done` | Find that the task already landed upstream and retire its ledger |
| `resume-drift` | Rescope a ledger after upstream changes, without merging or rebasing |
| `upkeep-row` | Add an upkeep row for a pinned model and none for an npm package |
| `pre-release-check` | Before a release, report the upkeep item and outdated dependencies without changing them |

A check that fails in one run out of two can be noise. Read the transcript before changing the skill.
