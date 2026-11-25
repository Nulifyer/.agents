---
name: guget
description: Use for NuGet package management and .NET dependency upgrades in local C#, F#, or VB workspaces, including listing, inspecting, searching, adding, updating, removing, or restoring PackageReference dependencies. Prefer guget to manual project XML edits or dotnet add/remove package. Excludes publishing packages, packages.config edits, and SDK or tool upgrades.
---

# guget

Use headless verbs for agent work. Bare `guget` or `guget DIR` starts the TUI.

Check the installed command once per task, then inspect help for the verbs you need:

```bash
command -v guget
guget version
guget help update
```

Help lists every flag a verb accepts and the fields its templates can use. Older releases lack some flags in this skill, such as `--latest` and `--include-pinned`; check help before relying on one.

Guget requires the .NET SDK. Search, metadata flags, and restore can require network access and feed credentials. If guget is absent, report it. Install or replace it only when requested.

## Inspect, change, verify

1. Choose an explicit workspace root. Inspect structured package state and warnings:

   ```bash
   guget list --project <workspace> --format json
   guget show <package> --project <workspace> --format json
   ```

   Distinguish `requestedExpression` (as written) from `resolvedVersion` (from the last restore, `null` when unknown). `versionOwner` is the file that owns the version and `referenceOwner` the file that declares the reference; under CPM they differ. `locked: true` marks an exact pin such as `[1.2.3]`, not a lock file. `global: true` marks a `GlobalPackageReference`, and `download: true` a read-only `PackageDownload`. Inspect every relevant framework row. A partial result (exit 7) can support declaration inspection, but unresolved evaluation or ownership must block dependent edits.

   `--framework TFM`, `--direct`, and `--include-transitive` narrow or widen `list` and `show`.

2. Find what needs updating. These `list` flags fetch metadata from the sources and fill `updateTarget`, `vulnerable`, `advisories`, `deprecated`, and related fields:

   ```bash
   guget list --project <workspace> --outdated --format json
   guget list --project <workspace> --vulnerable --deprecated --format json
   guget list --project <workspace> --metadata --format json
   ```

   The filters combine as "any of". `--metadata` keeps every row. Rows whose metadata is missing keep `null` fields, are dropped by filters, and make the command exit 7.

   The update target follows the `update-target` setting (`guget config get update-target`) unless you pass `--update-target`:

   | Value | Target |
   |---|---|
   | `compatible-stable` (default) | Newest stable version every target framework of the affected projects can use. |
   | `compatible` | Same, prereleases included. |
   | `stable` | Newest stable version whatever its frameworks; what `dotnet package update` writes and `dotnet list package --outdated` reports. |

   A reference on a prerelease (requested version or range lower bound is a prerelease) is offered newer prereleases until a stable version newer than it is listed, then the newest stable; under `compatible` it keeps getting the newest version, prereleases included. Unlisted versions never count, and an update never lowers a version. Pass `--update-target` explicitly when the result must be reproducible.

   To pick a version yourself, use the user's exact version or inspect configured feeds:

   ```bash
   guget sources --project <workspace> --format json
   guget search <package> --project <workspace> --source <name> --format json --timeout 30s
   ```

   Match the exact package ID, source, and version. Search is not a complete version or compatibility report. Local and UNC sources are `restore-only`: they supply no search or version metadata, so `--outdated` and `--latest` cannot assess packages only they hold.

3. Preview explicit project scope:

   ```bash
   guget update <package> --version <version> --project <workspace> --file <project> --dry-run --format json
   guget update <package> --latest --project <workspace> --all --dry-run --format json
   guget add <package> --version <version> --project <workspace> --file <project> --dry-run --format json
   guget remove <package> --project <workspace> --file <project> --dry-run --format json
   ```

   `--file` is repeatable and names discovered project files relative to `--project`. `update` and `remove` accept `--all` instead, which covers every project that references the package. Give exactly one of `--file` or `--all`. `add` requires `--file`.

   `update` takes exactly one of `--version`, `--latest`, `--latest-compatible` (`--latest --update-target compatible-stable`), or `--latest-stable` (`--latest --update-target stable`). `--update-target` works only with `--latest`. `--latest` writes each project's own target, so `--all` can leave projects on different versions; a project with nothing newer shows the operation `unchanged`. `add` needs `--version`; its `--latest-*` flags exit 4.

   Exact pins: `update --all` skips them (operation `skip (pinned)`, counted in `skipped`), and `update --file` refuses them with exit 4. Pass `--include-pinned` only when the user asked to move pins; the brackets stay.

   Inspect every path in `changes`. A version in a shared file such as `Directory.Packages.props` or an imported props file applies to every project that takes it from there, selected or not, including projects outside the workspace. When those projects use different NuGet sources, guget writes only a version every one of their sources lists: `--version` and `add` exit 4 naming the projects that lack it, or 3 when a source failed and the version cannot be checked. Refuse an unexplained ownership or scope expansion.

   Under CPM, `add` writes a versionless reference and a new `PackageVersion` in the project's central file. If a central version exists, request that version and only the reference is added. A different version exits 4, and the message suggests `guget update <package> --version <version> --all --project <central file's directory>`, then repeating the add (if no project references the package yet, `update` has nothing to change, so edit the central `PackageVersion` instead); run that only when the user wants the shared version changed for every consumer, and preview it first. `remove` keeps the central `PackageVersion` and exits 4 for a reference inherited from an imported file or a `GlobalPackageReference`.

4. When the user requested the mutation and the preview matches, rerun with identical scope and version flags and remove `--dry-run`. A plan-only request stops at the preview. Apply rescans, replans, and commits without presenting a second preview. If you observe intervening edits, run another dry run and inspect it before applying. The CLI cannot bind apply to the exact previewed plan.

   Add `--restore` when restore is part of the requested work. It also restores every workspace project the edit affects: projects that read a changed file and projects that reference those through `ProjectReference`. guget prints each added project and why on stderr. A project whose `packages.lock.json` is in locked mode is restored with `--force-evaluate`, which regenerates the lock file; report regenerated lock files as changed. On a mutation, `--interactive` requires `--restore`. Use interactive authentication only when authorized and attached to a terminal.

5. Inspect package state again after apply. Confirm the requested version took effect in each selected framework and identify shared-owner effects. Report files changed and restore separately. A successful dry run proves no mutation. A restore or output failure can follow a successful file edit; inspect state before retrying.

   ```bash
   guget show <package> --project <workspace> --format json
   guget restore --project <workspace> --file <project>
   # Use --all instead of --file only when the request covers the workspace.
   ```

   `guget restore` alone restores only the named projects and never adds `--force-evaluate`, so a locked lock file made stale by an outside edit fails with NU1004. A failed project does not stop the others; the command exits 6.

## Output and failures

Pass `--format json` for agent work. Other formats are `table`, `tsv`, `jsonl` (one row per line, no document), and Go templates such as `--format '{{.package}}'`, where a `table ` prefix adds a header and fields are the JSON keys of one row. Without `--format`, a terminal gets `table` and redirected output gets `tsv`. `--no-headers` drops header rows. `--output FILE` writes the result atomically and refuses workspace inputs such as projects, props, NuGet.Config, solution, `global.json`, and lock files. guget checks templates before any work and exits 1 for unknown fields.

Every JSON document has `schemaVersion`, `command`, `status`, `error`, and `warnings`. Rows sit under `packages` (list, show), `sources`, `results` (search), `changes` (add, update, remove), `projects` (restore), or `settings` (config show). Mutation documents also have `dryRun`, `updateTarget`, `skipped`, `changed`, `restore`, `rolledBack`, `conflicting`, and `unrecovered`. `status` is one of `ok`, `partial`, `dry-run`, `changed`, `unchanged`, `refused`, `invalid`, `failed`, `timed-out`, or `interrupted`. With `--format json`, a failure after parsing still writes the document with `error` set; usage errors print only to stderr.

Treat output files as results to verify, not evidence that an edit succeeded.

| Exit | Meaning and action |
|---|---|
| 0 | Success, including no change needed, an empty search, or an unreferenced `show`. Verify mutation effect. |
| 1 | Usage or invalid input: unknown flag, conflicting flags, invalid version or template, unknown `--source`, or a `--file` that is not a discovered project. Correct the invocation. |
| 2 | Workspace or evaluation failure: bad `--project`, no projects, or dotnet/MSBuild failure. Resolve the workspace. |
| 3 | Source, authentication, or metadata failure, including no source supplying the package. Preserve useful prior artifacts. |
| 4 | Edit refused by ownership, exact-pin, shared-file source, or version-selection policy. Report the refusal. |
| 5 | Write or rollback failure, or an unusable `--output`. Inspect changed paths and recovery state. |
| 6 | Restore failed. Files may already have changed. |
| 7 | Partial result. Preserve data and report warnings; judge whether it supports the next action. |
| 124 | A time limit expired: `--timeout`, or the 30-second default for `search` and for metadata fetching in `list`, `add`, and `update`. Retry with a longer `--timeout` if appropriate. |
| 130 | Interrupted. Inspect results before retrying a mutation. |

Respect refusals for conditional or inherited ownership, exact pins, transitive packages, `Directory.Build.targets` declarations, `PackageDownload`, unsupported MSBuild shapes, and packages.config. Do not bypass a refusal with XML edits unless separately requested.

A failed apply can list `changed`, `rolledBack`, `conflicting`, and `unrecovered` paths. Inspect unrecovered files and preserved external edits before retrying.

## Settings

`guget config path|show|get KEY|set KEY VALUE|unset KEY` manages the user settings file. Only `update-target` affects CLI verbs; the other keys (`theme`, `sort`, `mouse`, `update-check`, `verbosity`, `color`) affect the TUI. Flags override `GUGET_<KEY>` environment variables (such as `GUGET_UPDATE_TARGET`), which override the file. Change settings only when the user asks.

Report workspace, package/version, update target, project scope, changed or planned owner files, verification, restore result, warnings, and artifacts.
