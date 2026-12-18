# Upkeep table

`.agents/UPKEEP.md` is one table. The validator checks its header, that every
row fills the first four cells, and that `Checked` is a real date.

```markdown
| Item | Version | Checked | Check for new | Note |
| --- | --- | --- | --- | --- |
| whisper small model | ggml-small-q5_1 | 2026-12-17 | huggingface.co/ggerganov/whisper.cpp | SHA-256 pinned in scripts/lib/media.ts |
```

## What gets a row

A version kept outside the manifests: one written in docs or code, a downloaded
binary or model, a submodule, or vendored code.

A package that npm, guget, NuGet, or a similar tool reports needs no row,
because the tool already shows its version and what is newer. Give it a row
only to record what the tool cannot know: a coupling to another item, or
`held: <reason>`.

`Checked` is a `YYYY-MM-DD` date. `Check for new` names where a newer version
appears. Use `Note` only for what would otherwise be missed: a coupling, an
unusual update step, a non-obvious path, or a hold. Remove a row when its item
leaves the repository.

## Checking upstream

Check at two moments: an upkeep request, and before a release or deployment.

1. Go through the table. For each row, look where `Check for new` says, then
   set `Version` and `Checked`, even if nothing changed.
2. Ask the package tool what is outdated or vulnerable. Use guget when
   available.
3. On an upkeep request, update what the request covers, and apply each row's
   `Note`.
4. Before a release or deployment, report what is behind or vulnerable and
   whether it should block. Update only on request.
