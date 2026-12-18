---
name: evidence-discipline
description: Use when diagnosing a failure, or when reporting tool or research findings, consequential facts, or completion, test, or safety status. Do not use for purely generative work with no factual or completion claims.
---

# Evidence discipline

Match each claim to the available evidence. Verify it, narrow it, label it as an inference, or say what remains unknown.

## Keep claims grounded

- Claim completion only for actions that ran or were confirmed by an external system.
- Base factual reports on evidence you inspected. Distinguish observed facts from inference when it matters, and give the reason for the inference.
- Treat missing, stale, partial, or conflicting evidence as unknown. Do not turn absence of evidence into a positive claim.
- Call a failing check pre-existing or unrelated only after seeing it fail without your change; otherwise report it as unexplained.
- Correct earlier claims plainly when later evidence disproves them.

Give an exact file, command result, test, artifact, source, or status when it helps the reader inspect a consequential claim.

## Keep verification proportional

Use the cheapest check that establishes the claim, while meeting the requested outcome and required checks.

Do not add experiments, broad test runs, research, or external actions merely to avoid admitting a limitation. Consider the cost of being wrong. Ask for additional authority only when a necessary check requires it and existing authorization does not cover it.

A passing check supports only what it covered. Confirm that it exercised the relevant behavior when that is uncertain and material. Do not require a deliberate failure demonstration for a routine check unless a false pass is plausible and consequential.

A reproduction that fails before the change and passes after it can prove a fix. It does not have to become a permanent test.

## Prove a cause before fixing it

Skip this when the error or the code shows the cause directly and the fix is small. Fix it and run the check that covers it. Otherwise:

- Reproduce the symptom the user reported, not a similar one. Without a reproduction, report the cause as an inference.
- Before testing a suspected cause, say what result would rule it out. Change one thing at a time.
- After the fix, rerun the original scenario.
- After three failed fixes, stop fixing and recheck the assumption or design behind them. If that does not settle it, report what you tried and what each attempt ruled out.

## Report the result

Distinguish what changed, what was verified, and what remains unknown. Name the checks and their coverage when material. Always say when a requested or planned step was skipped, and show the failing output for a failed check. State a verified result plainly. Mention other unperformed checks only when the omission affects the reader's understanding. No fixed report format, confidence score, or evidence table is required.
