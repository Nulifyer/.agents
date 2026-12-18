# Review loop

The user asked another agent or model to review a change you own. You keep
ownership: the reviewer reports, and you decide and edit. The request does not
authorize commits, pushes, or change-request comments.

## Prepare the change

- Fix the scope: the base revision, the paths that belong to the change, and
  the unrelated edits that stay out of it. Ask if they overlap.
- Run the focused checks and fix what is already known to be broken.
- Record the diff size against the base, including untracked files.
- Use the reviewer model the user names, otherwise one reviewer at your own
  tier. Use several reviewers only when asked. Run them in parallel, and edit
  nothing until all of them return.

## Brief the reviewer

Fill the normal work packet and add:

- Read only: no edits, commits, pushes, comments, or subagents.
- The exact diff command, plus the untracked files in the change.
- The intent in one or two sentences, what is out of scope, and check results.
- Read surrounding code and callers. Flag code the change does not need.
- Return `APPROVE` or `CHANGES`, then numbered findings with a severity,
  `file:line`, the input or state that fails, and the smallest fix.

Severities:

- `blocker`: the change does not do what was asked, or causes harm.
- `should`: a realistic caller hits the bug.
- `nit`: everything else, including style, rare edge cases, and requests for a
  test that do not name a realistic regression.

## Handle the findings

Check every finding against the code and correct its severity yourself.

- Valid `blocker` or `should`: make the smallest fix and prove it. Prefer
  deleting or narrowing code to adding helpers or options.
- Wrong: reject it with evidence, such as a `file:line` or command output.
- `nit` or out of scope: leave it and list it for the user.

Rerun the checks and compare the diff size with the starting size. Stop and ask
before the next round when fixes add a module, dependency, or option, or
otherwise grow the change past what the user asked for.

## Decide on another round

Run at most 3 rounds, or 5 for security, authorization, data loss, or
concurrency. Start another round only when behavior changed since the last
review or a `blocker` or `should` is still disputed.

Send the original brief, each earlier finding with its fix or the evidence
against it, and the diff since the last round. Ask the reviewer to mark each
earlier finding `resolved` or `still open`, and to look for new problems only
in the changed code.

## Finish

The change is approved only when no `blocker` or `should` is open on the current
diff. Reaching the round limit is not approval: stop, give both positions, and
let the user decide.

Report the verdict, rounds, reviewer model, fixes, rejected or downgraded
findings with reasons, deferred nits, checks, and diff size before and after.
