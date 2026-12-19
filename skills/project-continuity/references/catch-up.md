# Catch up after a gap

Use this for an old thread, branch, PR, or ledger. Its records describe the past until you have checked them.

1. Fetch the base branch, and read the live state of any PR or issue.
2. Compare the work with what the base holds now. Look for:

   - the work already merged, fixed, removed, or replaced;
   - someone else's further-along change;
   - priorities that no longer justify it;
   - changed APIs, types, or invariants, or moved or simplified code.

   A clean rebase does not prove the work still fits. Check the records' other active claims too.
3. Settle the work on clear evidence. A borderline case continues unchanged:

   - **Done:** the outcome exists, whoever built it. Mark the ledger `complete`.
   - **Drop:** the work is no longer relevant. Mark the ledger `dropped`.
   - **Rescope:** part is done elsewhere, obsolete, or must fit newer code. Rewrite or remove those scope items and acceptance checks to match the base, even before the branch takes it in, keep the rest of the goal, and propose any new design before code that depends on it.
   - **Continue:** the work still fits as recorded.

4. Record the outcome with its evidence in the ledger's `Decisions`, and update project status and next actions. Done and Drop close the ledger, so retire it in the same pass, as the skill's Keep records current section describes.
5. Report briefly: what the work is and whether it still matters; where the records disagreed with the code and what you changed; where it stands; what is left; and the next step, recommendation first.

Stop a task's processes only by recorded handle, never by port or name pattern, and only with the authority the skill requires.
