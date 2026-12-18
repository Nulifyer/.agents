# Remote lifecycle

Before pushing, confirm the branch, upstream, commits to publish, and clean
separation from unrelated work.

When a pushed branch needs a rebase and the force-push is authorized:

1. Fetch. Record the remote branch's SHA and the old base, and confirm that the
   local branch contains that remote SHA.
2. Rebase, then compare the two versions with
   `git range-diff <old-base>..<old-sha> <new-base>..HEAD`. Explain every
   dropped or changed commit. Rerun focused checks, because a clean rebase does
   not prove that the change still fits the new base.
3. Push with `git push --force-with-lease=<branch>:<old-sha> <remote> <branch>`.
   Always name the SHA: without it, any later fetch makes the lease accept
   commits nobody reviewed. If the push is rejected, inspect the new remote commits. Do not
   retry with the newer SHA until they are accounted for.

After opening or updating a pull or merge request, report its URL, base and head
branches, title, and current check state that was actually observed.

When asked to monitor or babysit it, inspect checks and comments newer than the
last push. Verify automated findings against the source. Fix real issues within
scope and answer or dismiss false positives with a concrete reason. Stop at the
user's requested terminal condition.

Merge only when explicitly requested and required checks, approvals, and
repository policy allow it. Report the observed merge result, not an assumption
based on a button press.
