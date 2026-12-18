# Routing checks

These checks show whether a fresh agent loads the right skill for a request, and whether it then uses the skill's scripts correctly. Each case gives a new Claude Code agent one prompt a user might type, in a small repository with the whole skill collection installed, and then reads the transcript.

`bun test` does not run them because each run starts a real agent.

## When to run them

Run them by hand after changing a skill's `description`, after adding a skill, and after changing how a script is called or what it prints. Run the affected cases before and after the change, so you can see what the change did.

## How to run them

```sh
bun tests/routing/run.ts
bun tests/routing/run.ts doc- use-xlsx --runs 4
bun tests/routing/run.ts --skills-dir /path/to/other/skills --out /tmp/routing-other
bun tests/routing/run.ts --list
```

A case argument is a case id, or a prefix ending in `-`, such as `doc-` for every case about reading documents. `--list` prints the ids with their prompts.

The runner uses this repository's `skills/` unless you pass `--skills-dir`. To try a new description without editing the repository, copy `skills/` to another folder, edit the copy, and pass that folder.

Each agent runs `claude -p` with Opus at medium effort by default. It gets a temporary HOME that holds only the skill collection and a link to your Claude Code login, so your own instructions and settings do not leak in. Skills that your account adds to every session, such as its document skills, are still present, and they compete with this collection's skills as they do in real use. Run directories and transcripts go to `--out`, which must be outside the repository.

## The two kinds of case

| Kind | The agent may use | Stops after | It passes when |
| --- | --- | --- | --- |
| Load | Skill, Read, Glob, Grep | 4 turns | It loaded every skill in `want` and none in `not` |
| Exec (`exec: true`) | The same, and Bash | 16 turns | The same, and its commands and final answer match the case's patterns |

A load case does not let the agent finish the task. It only shows which skill the agent reached for first. Most files in its repository are stubs with the right name and almost no content.

An exec case gets real files: a Word document, a workbook and an email from `tests/to-markdown/fixtures/`, a 5 MB source file, a nested JSON file, a SQLite database, a PostgreSQL dump, a Parquet file, an ELF program, a Mach-O program and a .NET assembly. `cmd` patterns must each match a command the agent ran, `notCmd` and `notRead` patterns must match none, and `answer` must match the final reply.

Exec cases need what the skills need: `bun run setup` at the repository root, `sqlgo` for `use-sqlgo`, and Ghidra for `use-reverse`. `use-binary` and `use-reverse` read a copy of `/usr/bin/true`, so they need a Linux host.

## What it costs

Each case runs twice by default, so a full run is 200 agent runs. When a full run was 188, half the runs took under 8 seconds and the longest took 47, and the full run with `--jobs 8` finished in about four minutes. Six run at once unless you pass `--jobs`. A load run is stopped after 4 minutes and an exec run after 8.

## Reading the results

The runner prints one line per run, then a table with each case's pass count and the skills each run loaded. `results.json` in `--out` holds every run's skills, commands and final answer, and each run's folder holds its `transcript.jsonl`.

- Selection varies between runs. A case that fails in one run of several can be noise. Read the transcript before changing a skill.
- A miss is not always the skill's fault. With a stub file the agent sometimes stops to work out what the file is. With a three-line source file it reads the file, which is the better choice.
- When a request goes to another skill, compare the two descriptions. Add the missing situation to the description in the words a user would use. Do not add urgency.
- An agent that runs the script and then checks the result another way, such as by unzipping the file, does not trust the output. Say in `SKILL.md` what the output covers.

## Adding a case

Add it to `cases.ts`. Write the prompt the way a user would type it, without naming the skill. For each new trigger, add a near miss: a request that shares its words but belongs to another skill or to none, with the skill in `not`. Give a load case a stub file in `fixtures.ts` when its prompt names a file. Give an exec case a real file there, and an `answer` pattern that only a correct reading of that file produces.
