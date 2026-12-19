# Upkeep table

`.agents/UPKEEP.md` lists what the project must recheck over time because no
package tool or CI reports it. It is one table, one row per item, so `grep`
returns whole rows. The validator checks its header and cells, that every
`Path` exists, and that `Checked` is a real date no more than 90 days old.

```markdown
| Item | Path | Version | Checked | Check for new | Note |
| --- | --- | --- | --- | --- | --- |
| guget skill | skills/guget/ | 2.0.0-rc.17 | 2026-12-17 | skills/guget/SKILL.md in the guget repository | Follows upstream: replace from there, never edit here |
| whisper small model | skills/to-markdown/scripts/lib/media.ts | ggml-small-q5_1 | 2026-12-17 | huggingface.co/ggerganov/whisper.cpp | Size and SHA-256 pinned in that file |
| bank statement API v1 | | sunset 2027-06-01 | 2026-12-17 | the bank's API changelog | Move to v2 before the sunset |
```

## What gets a row

Anything that can go stale without a package tool or CI noticing, so an agent
would check it only when told to:

- code, a skill, a schema, or configuration copied from another project;
- a downloaded binary, model, or dataset, and a submodule;
- a version or compatibility claim written in docs or code, such as a CLI
  version a skill's commands were written against;
- a dated external change, such as an API sunset, a certificate or token
  expiry, or a license renewal.

A package that npm, guget, NuGet, or a similar tool reports needs no row,
because the tool already shows its version and what is newer. Give it a row
only to record what the tool cannot know: a coupling to another item, or
`held: <reason>` when a newer version must not be taken. An exact pin alone is
not a hold.

## Columns

- `Item`: what it is.
- `Path`: the local files or folder it covers, comma-separated, or empty when
  it has none.
- `Version`: the version, commit, or date in use here, such as an expiry
  date. It changes only when the item is updated.
- `Checked`: the `YYYY-MM-DD` date the item was last checked.
- `Check for new`: where a newer version or a change appears.
- `Note`: only what would otherwise be missed: local changes to a copied item,
  a coupling, an unusual update step, a hold, or `behind: <newer version>` when
  a check found one that was not taken.

Keep cells short; detail that does not fit one line goes to
`reference/<subject>.md`, linked from `Note`. Remove a row when its item leaves
the repository.

## Checking

Check on an upkeep request, before a release or deployment, before changing
files under a row's `Path`, and when the validator reports a row as stale.

1. For each row in question, look where `Check for new` says. Set `Checked` to
   today. When something newer exists and is not taken now, write
   `behind: <version>` in `Note` and leave `Version` alone.
2. Ask the package tool what is outdated or vulnerable. Use guget when
   available.
3. On an upkeep request, update what the request covers and apply each row's
   `Note`; then set `Version` and clear `behind:`. For a copied item, compare
   upstream's changes with the local changes in `Note` before porting.
4. Before a release or deployment, report what is behind or vulnerable and
   whether it should block. Update only on request.
