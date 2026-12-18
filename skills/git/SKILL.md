---
name: git
description: Use when staging, committing, or pushing repository changes, curating delivery history, or creating, updating, monitoring, or merging a pull or merge request. Do not use for ordinary edits, read-only Git inspection, or unrequested repository mutations.
compatibility: Requires Git. Hosted pull or merge request actions require an available host client or API and authorization.
---

# Git delivery

Turn completed work into a small, inspectable change and a durable explanation.
Local history is working memory. Published history is the record other people
must review, search, revert, and trust.

## Route the work

Read only the references needed for the requested delivery stage:

- For starting a repository, staging, committing, or curating local history,
  read [commit delivery](references/commit.md).
- For creating or updating a pull or merge request, read
  [change-request writing](references/change-request.md).
- For pushing, rebasing a pushed branch, monitoring checks or review,
  merging, or other remote lifecycle work, read
  [remote lifecycle](references/remote-lifecycle.md).

Read multiple references when the request spans those stages.

## Respect authority and repository rules

- Read applicable repository instructions before choosing branch, commit, test,
  push, or change-request behavior. Inspect the repository template when its
  delivery requirements are unclear.
- Follow the repository's branch policy, then the host's. When neither states
  one, commit on the current branch and do not create a branch unasked.
- Use non-interactive Git commands. Prompt- or editor-driven commands such as
  `git add -p` or `git rebase -i` can hang an agent.
- Editing, fixing, or testing does not authorize staging, committing, pushing,
  opening a change request, or merging. A request to commit authorizes the local
  commit only. A request to open a change request includes the branch push
  needed to open it, but not merging it.
- Never rewrite shared history, force-push, merge, or delete branches without
  clear authorization, except removing your own merged branches as described
  under "Finish the delivery". Follow the repository's required merge method.
- Before a push or tag that starts a release or deployment, check upstream
  versions: the rows of `.agents/UPKEEP.md` when the repository has one, and
  the package tool's outdated and vulnerable lists. Report what is behind and
  update only on request. project-continuity has the steps when available.
- A push, change request, or comment publishes its content, which may stay
  cached after deletion. Authorization for one push, merge, or force operation
  does not cover the next. A bare `@name` notifies that account; put roles,
  placeholders, and package names in backticks.
- Preserve unrelated work. Treat existing modifications and untracked files as
  belonging to the user unless the task proves otherwise.
- Do not change hooks, commit linting, CI, branch protection, or repository
  policy merely to deliver one change. Existing enforcement still applies.
- Use the available source-control capability. Do not require a particular host
  or client when plain Git or another supported interface can finish the work.

## Shape the delivery unit

One public commit or change request should carry one coherent concern. Keep a
behavior change with its focused tests and required documentation. Split work
when owners, reasons, or verification differ and each part can stand on its own.

Separate preparatory refactors, generated changes, or mechanical rewrites when
that makes the semantic change easier to review and every intermediate state
remains valid. Size is conceptual: a large deletion may be simple, while a
small diff crossing several responsibilities may need splitting.

Use stacked changes only when dependent units remain independently reviewable.
Name their dependencies and do not add stack-specific tooling unless it earns
its setup cost. Working commits may be frequent and imperfect; clean published
history at the delivery boundary using the repository's squash, rebase, or
merge policy without rewriting commits other people may depend on.

## Keep claims and prose trustworthy

Apply `unslop` to commit text, change requests, review replies, and merge
messages. Apply `evidence-discipline` to test, performance, safety, and
completion claims. Name checks that ran and what they covered; do not turn a
focused test into a broader claim or run unrelated checks merely to inflate the
evidence.

After the requested stage, report the resulting commit, branch, change request,
check state, or merge state that was actually observed. Keep unrequested later
stages separate.

## Finish the delivery

- After a push that starts CI, release, or deploy runs, watch those runs to
  completion with the host's waiting mechanism before calling the work done.
  If a run fails, read its log and fix the cause within scope or report it.
- Before handing back, list work that is still uncommitted, unpushed, or not
  merged into its target branch, with branch and worktree names.
- Push only the branches the delivery needs. Do not publish work, test, or
  worker branches unasked.
- After a branch you created is merged, remove its worktree and delete it
  locally and on the remote, unless the user asked to keep it. Remove scratch
  files you created outside the repository.
