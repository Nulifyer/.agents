---
name: powershell
description: Use when writing or running PowerShell commands or scripts, or when a PowerShell command fails to parse, errors, or prints unexpected output. Do not use for bash or zsh commands, or for designing or publishing PowerShell modules.
---

# PowerShell commands

Prefer `pwsh` (PowerShell 7, a separate install) over `powershell.exe` (Windows PowerShell 5.1, which ships with Windows and is a different language version).

- Unless the harness states the version, check once: `$PSVersionTable.PSVersion; Get-Command pwsh -ErrorAction SilentlyContinue`.
- If the shell is 5.1 and `pwsh` exists, write scripts for 7 and run them with `pwsh -NoProfile -NonInteractive -File <script.ps1>`. Commands typed directly into that shell still run in 5.1.
- Use 5.1 only when `pwsh` is missing, or the task needs it: .NET Framework assemblies, a module or snap-in that fails to load in 7, or a script the project runs under 5.1. Read the last section first. Do not install `pwsh` unless the user asks.

## Each call is a fresh process

- Assume no variable, function, or location survives between calls. Set them again, or use absolute paths.
- Confirm a path exists with `Test-Path`, a file search, or `Get-ChildItem` before reading it. Do not guess file names from class or type names.
- Use `-LiteralPath` for paths that may contain `[`, `]`, `*`, or `?`.
- `cd` and `Set-Location` do not change the directory that .NET methods use. Pass full paths to calls such as `[IO.File]::ReadAllBytes()`, for example `Join-Path $PWD x`.

## Do not write bash

| Bash | PowerShell |
| --- | --- |
| `export X=1`, `X=1 cmd` | `$env:X = '1'; cmd` |
| `/c/Users/...`, `/mnt/c/...` | `C:\Users\...` |
| `<<EOF` heredoc | here-string or temp file (below) |
| `head -n N`, `tail -n N` | `Select-Object -First N`, `-Last N` |
| `grep`, `sed`, `awk`, `wc -l` | `Select-String`, `-replace`, `Measure-Object` |
| `rm -rf`, `ls -la` | `Remove-Item -Recurse -Force`, `Get-ChildItem -Force` |
| `which git` | `Get-Command git` (`where` is an alias of `Where-Object`) |
| `2>/dev/null` | `2>$null` |

`&&` and `||` work in PowerShell 7 but not in 5.1. Do not wrap commands in `bash -c` or `cmd /c` to get bash or cmd syntax. Call the tool directly.

## Quoting

- Single quotes are literal. Double quotes expand `$name`, `$(...)`, and backtick escapes. Use single quotes unless expansion is needed.
- A variable followed by `:` breaks parsing: `"env $id: x"` is a ParserError. Write `"env ${id}: x"` or `"env $($id): x"`.
- A newline is `` "`n" `` in double quotes. `'\n'` is a backslash and an `n`.
- `^` is cmd's escape character, not PowerShell's. Put a URL containing `&` or `?` inside quotes and do not escape anything else. On Windows, when the program is a `.cmd` or `.bat` shim such as `npm` or `az`, cmd parses the argument again, so embed double quotes: `'"https://x/?a=1&b=2"'`.
- Quote native arguments that contain `;`, `@`, `{`, `}`, or a `.` after a dash-prefixed name: `'-Dfoo.bar=baz'`, `'HEAD@{1}'`.
- Passing `$_` or `$var` to an inner `pwsh -Command "..."` expands it in the outer shell first. Write the script to a `.ps1` file and run it with `-File`.

## Write embedded code to a file

When a command would contain a second language (JavaScript, Python, C#, SQL) or more than a few statements, write it to a file in the harness temp directory and run the file. Avoid `node -e`, `bun -e`, `python -c`, and `psql -c` except for one short expression. PowerShell expands backticks and `$` in double-quoted code, and versions before 7.3 drop embedded double quotes. The resulting errors look like bugs in the embedded code.

Use the file-editing tool to change source files. Do not chain `.Replace()` calls on `Get-Content -Raw` output; quoting and escape mistakes corrupt the file silently.

Long one-liners with nested quotes, format strings, and several pipelines fail to parse or are rejected by the harness. Split them into separate calls or a `.ps1` file.

## Here-strings

- The opener `@'` or `@"` must be the last thing on its line. The closer `'@` or `"@` must start at column 0 of its own line.
- Prefer `@'...'@` because it does not expand anything.
- For commit messages, write the message to a file with the file-editing tool and run `git commit -F <file>`. Do not pass multi-line text to `-m`.

## Native commands and exit status

- Check `$LASTEXITCODE` after a native command. `Select-Object -First N` stops the program early and leaves `$LASTEXITCODE` unset or stale. When the status matters, capture the output first: `$out = <command>; $code = $LASTEXITCODE; $out | Select-Object -First N`. `-Last N` reads everything and keeps the status.
- A failed cmdlet prints an error and the script continues. Start scripts with `$ErrorActionPreference = 'Stop'` so the first cmdlet error ends them with exit code 1. That setting does not stop on a failed native command.
- A script run with `-File` exits 0 even when its last native command failed. Check each native command that matters, for example `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`.
- With `2>&1`, stderr lines become `ErrorRecord` objects and print in red. Red text alone does not mean the command failed, and `Select-Object -Last N` can hide the real error. For long output, send it to a log file, print the exit code, then read the relevant part of the log.
- Before piping CLI output to `ConvertFrom-Json`, keep stderr out of the pipe and check `$LASTEXITCODE`. An error message is not JSON.

## Pipelines and output

- A `foreach (...) { }` statement cannot be piped: `foreach (...) { } | Sort-Object` fails with "An empty pipe element is not allowed." Use `... | ForEach-Object { }`, or wrap the loop as `$(foreach (...) { }) | ...`.
- Write `@(Get-Content f)[N]`; without `@()`, a one-line file returns a character. The index counts from 0, but `Select-String` reports `LineNumber` from 1. Add 1 to an index before citing it as a line number.
- Do not read results through `Format-Table` or `Format-List`. They cut columns to the console width and add color codes. Use `Select-Object -ExpandProperty`, `ConvertTo-Json -Depth 10` (the default depth of 2 replaces deeper values with type names), or `-f` format strings.
- If output contains color escape codes such as `ESC[32;1m`, start the command with `$PSStyle.OutputRendering = 'PlainText'; $env:NO_COLOR = '1'`. The first covers PowerShell's own output and needs 7.2 or later; the second covers child programs that honor `NO_COLOR`. Setting `NO_COLOR=1` in the harness's shell environment covers every call. Error messages can keep their color codes either way; ignore the codes.

## Line endings

Windows uses CRLF line endings. `Set-Content` and `Out-File` join lines with CRLF, and Git with `core.autocrlf=true` warns "LF will be replaced by CRLF". That warning is expected, not a failure. Keep a file's existing line endings. For files that must stay LF, such as shell scripts or paths `.gitattributes` marks `eol=lf`, use the file-editing tool or `[IO.File]::WriteAllText()` with `` "`n" `` separators.

## Background work

- Start long-running work with the harness's background facility, and wait for it and read its output the way the harness documents. Do not poll with `Start-Sleep` loops.
- Do not start servers or watchers with `Start-Process`; they outlive the task and need manual cleanup. Use `Start-Process -Wait -PassThru` only for one-off programs such as installers, and check `.ExitCode`.

## Windows PowerShell 5.1

When `pwsh` is missing or the task needs 5.1:

- Do not use `&&`, `||`, ternaries, `??`, or `-Parallel`.
- `Set-Content` defaults to ANSI; `Out-File`, `>`, and `>>` default to UTF-16. `-Encoding UTF8` adds a BOM. For files another tool reads, such as patches, JSON, git messages, or shell scripts, use the file-editing tool or `[IO.File]::WriteAllText()`, which writes UTF-8 without a BOM.
- Run scripts with `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File <script.ps1>`, not an inline `-Command` string. Windows client editions block script files by default, and this option allows local scripts for that process only. If Group Policy still blocks the script, report it.
- 5.1 reads a script file without a BOM as ANSI. Keep the script ASCII, or save it as UTF-8 with a BOM.
- With `$ErrorActionPreference = 'Stop'`, redirecting a native command's stderr (`2>&1` or `2>$null`) turns its first stderr line into a terminating error. Set the preference to `'Continue'` around that command and check `$LASTEXITCODE`.
