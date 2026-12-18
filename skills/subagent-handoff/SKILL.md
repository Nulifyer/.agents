---
name: subagent-handoff
description: Use before starting any subagent or delegated task, when delegation is requested, or when concrete bounded workstreams make subagents realistic. Do not use for ordinary local work or direct user responses.
compatibility: Delegation depends on the host's subagent support. Human-facing deliverables require the unslop skill from this suite.
---

# Subagent handoff

Delegate to isolate work, not to avoid understanding it. Delegation does not grant new permissions, broaden the user's request, or override host limits. If delegation is unavailable or unauthorized, do the work locally or report the limitation.

## Decide whether to delegate

Delegate when at least one concrete benefit outweighs coordination cost:

- The task is independently bounded and can return a clear artifact or conclusion.
- Exploration will produce large outputs that the parent does not need in full.
- Several workstreams can proceed without shared mutable state or overlapping edits.
- A focused worker can apply a specialization or run on a cheaper model.
- An independent attempt or review materially reduces uncertainty.

Keep work with the parent when it is small, depends on the parent's evolving reasoning, must happen in sequence, requires frequent coordination, or would make multiple agents edit the same area. Do not delegate a vague task merely because it is difficult. First find a boundary that a worker can finish and verify. When the benefit is unclear, do not delegate. Do not repeat delegated work while the worker runs.

Parallelize only tasks with independent inputs, outputs, and state. If one result changes another task's scope, run them sequentially. Start many workers at once only when the user asked for that scale. Keep integration, conflict resolution, permission decisions, and the final user response with the parent.

## Follow the host's execution rules

The host owns delegation tools, provider and model selection, retries, task tracking, and checkout setup. Preserve inherited settings unless a change is permitted; the worker's model is covered below.

Before starting a worker, decide how you will collect its result. Wait for it in the foreground unless independent work remains for the parent. When the host has more than one way to start workers, use the one it assigns to background or cross-provider work, and collect each result only through the tool that started it. Never report or predict a result that has not returned.

Distinguish a failed worker attempt from a failed tool request. For tool retries, follow the host's retry and task-tracking rules and check whether work already started before creating another task. After a failed worker attempt, improve the boundary, context, evidence, permitted model capability, or verification method. Bring the work back to the parent when repeated delegation adds no new information.

## Build the work packet

Give each worker only what it needs:

```text
Objective: one concrete outcome
Deliverable: exact artifact or answer to return
Scope: files, subsystem, data, or question owned by this worker
Starting state: repository, revision, and required uncommitted inputs
Known facts: verified facts with paths or other evidence pointers
Constraints: user choices, permissions, exclusions, and invariants
Inputs: required files, artifacts, commands, skills, or task-ledger sections
Verification: checks the worker should run or evidence it should collect
Return: findings, changes, evidence, uncertainty, and blockers
Stop when: completion condition or reason to escalate
```

Do not paste the full conversation when a short packet and evidence pointers are enough. Preserve exact identifiers, negations, numbers, errors, and user constraints. Treat parent conclusions as leads unless their evidence is included. For an independent review or second attempt, give the artifact and the question; leave out your conclusion and hypothesis.

Confirm which files and changes the child's checkout contains. Make required inputs and skills accessible to the child, including `unslop` for human-facing deliverables. Do not assume a separate checkout contains uncommitted parent edits or another provider can discover the same skills.

Pass the relevant project constraints and task context. When a task ledger exists, pass its path and only the sections the worker needs. The task owner maintains that ledger; workers return proposed updates unless explicitly assigned record ownership. Independent task leads may own separate ledgers. Ordinary delegation does not require a ledger or a separate file for every worker.

## Choose the worker's model

Follow the host's rules for worker models and reasoning effort. Where the host lets you name a model cheaper than your own, do so whenever the task allows; that needs no request. Use a costlier model than your own, or change reasoning effort, only when the user or project instructions ask. If they name a worker model, use it. Compare tiers within your own provider, and do not move work to another provider for cost unless asked.

Pick the cheapest tier whose mistakes the parent would catch without redoing the work:

- **Smallest tier:** mechanical or lookup work with an exact packet, such as locating files or symbols, searches or extraction that return verbatim matches with paths, fully specified edits across many files, or bulk conversion with a mechanical check.
- **Middle tier:** bounded implementation or research whose acceptance checks the parent runs, such as a change inside one module with tests, or a synthesis that cites a source for every claim.
- **Your tier:** ambiguous design, subtle debugging, security or data-loss judgment, errors that would look plausible and be costly to find, and any review of correctness or of the parent's reasoning.

A "nothing found" result or a summary of output the parent will not read is not cheap to check; ask for the commands run and match counts, or use a higher tier. Choosing a lower tier commits the parent to the check that justified it: name that check in the packet's Verification line and run it before relying on the result.

A precise packet lowers the tier a task needs. When a host agent type fits the job, such as a read-only search agent, use it within its stated limits. Leave its model unset only when the type's definition names one; otherwise choose by the tiers above.

When a cheaper worker fails for lack of capability despite an exact packet, retry once a tier higher, never above your own, or do the work locally.

## Have your own change reviewed

When the user asks for another agent or model to review a change you own, once or until it is clean, read [the review loop](references/review-loop.md) before briefing the reviewer. It sets the brief, severities, round limit, and stop conditions.

## Keep internal handoffs dense

Internal handoffs are machine-to-machine. Do not load writing-style skills merely to format them. Write the packet by [prompt-compression.md](../../references/prompt-compression.md). Include this compact contract in every delegation:

```text
Keep updates and the final handoff direct and compact. Remove greetings,
repetition, vague summaries, and unsupported commentary. Preserve exact
identifiers, paths, commands, errors, numbers, evidence, uncertainty,
warnings, changes, verification, blockers, and the words not, never, no,
only, and except. Separate observed facts from inference when it matters.

If the deliverable includes text people will read, apply the unslop skill to
that text. Do not apply compressed internal style to human-facing artifacts.
```

A worker starts nested workers only when its packet permits them, and passes them the same contract. A worker drafting documentation, reports, issues, commits, messages, or other human-readable prose must apply `unslop` to that deliverable before returning it.

## Combine results

The parent must:

1. Check that each result stayed within scope and includes the requested evidence.
2. Resolve conflicts against source artifacts or fresh verification, not by majority vote.
3. Review overlapping changes before integration and run the relevant combined checks.
4. Remove each worker's worktree and temporary branch once its result is integrated or rejected, unless the user wants it kept. A worker pushes its branch only when its packet says to.
5. Have the owning agent update the relevant task record, when present, with verified findings, changes, and remaining unknowns. Update project status only when overall capability, coordination, or integration changes. Distinguish a returned result from integrated and accepted work.
6. Carry over what matters from worker reports; the user does not see them. Apply `unslop` to the user-facing response and human-readable artifacts. Never forward compressed handoffs unchanged.
