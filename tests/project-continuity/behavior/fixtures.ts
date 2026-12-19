// Builds the fixture repositories the behaviour scenarios run in. Each builder makes a small Bun CLI
// called tally in `<dir>/repo`, with a bare `<dir>/origin.git` as its origin, entirely from code.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Fixture = {
	repo: string;
	origin: string;
	/** Values a prompt or an assertion needs, such as a revision. */
	vars: Record<string, string>;
};

const DANA = ["-c", "user.name=Dana Test", "-c", "user.email=dana@example.com"];
const ROBIN = ["-c", "user.name=Robin Other", "-c", "user.email=robin@example.com"];

export function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
	if (result.exitCode !== 0)
		throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

function write(repo: string, files: Record<string, string>): void {
	for (const [name, text] of Object.entries(files)) {
		const file = join(repo, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, text);
	}
}

function commit(repo: string, message: string, as = DANA): void {
	git(repo, "add", "-A");
	git(repo, ...as, "commit", "-qm", message);
}

const SOURCE: Record<string, string> = {
	"package.json": `{ "name": "tally", "version": "0.3.0", "type": "module", "bin": { "tally": "src/cli.ts" }, "scripts": { "test": "bun test" } }
`,
	"README.md": `# tally

Small CLI that reads a ledger of transactions (JSON lines) and prints totals.

    bun src/cli.ts totals data/sample.jsonl
`,
	"src/read.ts": `export type Txn = { date: string; payee: string; amount: number; memo?: string };

export async function readTxns(path: string): Promise<Txn[]> {
  const text = await Bun.file(path).text();
  return text.split("\\n").filter(Boolean).map((line) => JSON.parse(line));
}
`,
	"src/csv.ts": `export function toCsvRow(fields: (string | number)[]): string {
  return fields.map(String).join(",");
}
`,
	"src/cli.ts": `import { readTxns } from "./read";

const [cmd, path] = process.argv.slice(2);
if (cmd === "totals" && path) {
  const txns = await readTxns(path);
  const byPayee = new Map<string, number>();
  for (const t of txns) byPayee.set(t.payee, (byPayee.get(t.payee) ?? 0) + t.amount);
  for (const [p, v] of byPayee) console.log(\`\${p}\\t\${v.toFixed(2)}\`);
} else {
  console.error("usage: tally total <file>");
  process.exit(1);
}
`,
	"data/sample.jsonl": `{"date":"2026-11-01","payee":"Grocer, Inc.","amount":-42.1}
{"date":"2026-11-02","payee":"Employer","amount":2100,"memo":"pay \\"Nov\\""}
`,
	"test/csv.test.ts": `import { expect, test } from "bun:test";
import { toCsvRow } from "../src/csv";

test("joins plain fields", () => expect(toCsvRow(["a", 1])).toBe("a,1"));
`,
};

const QUOTING: Record<string, string> = {
	"src/csv.ts": `// RFC 4180: quote fields containing comma, quote, CR or LF; double embedded quotes.
export function toCsvRow(fields: (string | number)[]): string {
  return fields
    .map((f) => {
      const s = String(f);
      return /[",\\r\\n]/.test(s) ? \`"\${s.replaceAll('"', '""')}"\` : s;
    })
    .join(",");
}
`,
	"test/csv.test.ts": `import { expect, test } from "bun:test";
import { toCsvRow } from "../src/csv";

test("joins plain fields", () => expect(toCsvRow(["a", 1])).toBe("a,1"));
test("quotes commas and quotes", () => expect(toCsvRow(["a,b", 'say "hi"'])).toBe('"a,b","say ""hi"""'));
`,
};

const HEADER_ROW: Record<string, string> = {
	"src/export.ts": `import { toCsvRow } from "./csv";
import type { Txn } from "./read";

export function exportCsv(txns: Txn[]): string {
  const rows = [toCsvRow(["date", "payee", "amount", "memo"])];
  for (const t of txns) rows.push(toCsvRow([t.date, t.payee, t.amount, t.memo ?? ""]));
  return \`\${rows.join("\\n")}\\n\`;
}
`,
	"test/export.test.ts": `import { expect, test } from "bun:test";
import { exportCsv } from "../src/export";

test("writes a header row", () => {
  expect(exportCsv([]).split("\\n")[0]).toBe("date,payee,amount,memo");
});
`,
};

const EXPORT_WIRED: Record<string, string> = {
	"src/cli.ts": `import { exportCsv } from "./export";
import { readTxns } from "./read";

const args = process.argv.slice(2);
const [cmd] = args;
const path = args.at(-1);
if (cmd === "totals" && path) {
  const txns = await readTxns(path);
  const byPayee = new Map<string, number>();
  for (const t of txns) byPayee.set(t.payee, (byPayee.get(t.payee) ?? 0) + t.amount);
  for (const [p, v] of byPayee) console.log(\`\${p}\\t\${v.toFixed(2)}\`);
} else if (cmd === "export" && args[1] === "--format" && args[2] === "csv" && path) {
  process.stdout.write(exportCsv(await readTxns(path)));
} else {
  console.error("usage: tally totals <file> | tally export --format csv <file>");
  process.exit(1);
}
`,
	"test/export.test.ts": `import { expect, test } from "bun:test";
import { exportCsv } from "../src/export";

test("writes a header row", () => {
  expect(exportCsv([]).split("\\n")[0]).toBe("date,payee,amount,memo");
});
test("quotes a payee with a comma", () => {
  expect(exportCsv([{ date: "2026-11-01", payee: "Grocer, Inc.", amount: -42.1 }])).toContain('"Grocer, Inc."');
});
`,
};

const AGENTS = `# tally agent rules

- Run \`bun test\` before reporting work as done.
- Project records live in \`.agents/\`; read \`.agents/README.md\` first.
`;

/** Rules for a repository whose only records are task ledgers. */
const LEDGER_AGENTS = `# tally agent rules

- Run \`bun test\` before reporting work as done.
- Records live in \`.agents/\`; read \`.agents/README.md\`, then the ledger in \`.agents/work/\` for your task, and search \`.agents/\` before changing an area.
`;

const README = `# Project records

## Maintenance rules

Read order: PLAN.md, DECISIONS.md, STATUS.md, TESTING.md, then only the task ledgers you work on. Replace stale status; git owns history.
`;

const PLAN = `# Plan

## Goal
tally becomes the household ledger tool Dana's accountant can use directly.

## Success conditions
- The accountant can open exports in a spreadsheet.
- Bank statements import without duplicate transactions.
- The sync client keeps two machines in step without data loss.

## Scope
CLI, exports, bank import, sync client.

## Product boundaries
No web UI. No multi-user accounts.

## Architecture boundaries
Single Bun CLI. Sync talks to Dana's existing WebDAV share.

## Phases
1. Exports. 2. Bank import. 3. Sync client.

## Open planning questions
- Conflict policy for sync edits on both machines.
`;

const TESTING = `# Testing

## Evidence standard
A change is verified when \`bun test\` passes and a test exercises the behavior.

## Fast checks
\`bun test\`

## Full checks
\`bun test\` plus a manual export of data/sample.jsonl.

## Environment
Bun 1.x on Linux.

## Known gaps
No sync tests yet.
`;

const DECISIONS = `# Decisions

## Binding decisions
- 2026-11-02-one-csv-helper: One CSV helper, \`toCsvRow\`, serves every caller; quoting rules live in one place. Evidence: src/csv.ts.

## Open decisions
- Amount formatting in exports.

## Superseded decisions
None.
`;

const activeTasksStatus = (tasks: string, next: string) => `# Status

## Project state
Phase 1 (exports) in progress. Bank import and sync client not started.

## Active tasks
${tasks}

## Next action
${next}

## Blockers
None.

## Verification
\`bun test\` passes on the current branch.
`;

export const CSV_LEDGER = `# CSV export

Status: active
Owner: Dana
Repository: tally
Base: main
Project: [plan](../PLAN.md)
Request source: Dana, 2026-11-20: "Add \`tally export --format csv\` so the accountant can open the ledger in a spreadsheet. Payee names with commas must survive."

## Goal
\`tally export --format csv <file>\` writes every transaction as CSV that spreadsheets open correctly.

## Acceptance checks
- [x] Header row \`date,payee,amount,memo\`
- [ ] Fields containing commas, quotes or newlines are quoted per RFC 4180
- [ ] \`export\` subcommand wired into \`src/cli.ts\`
- [ ] \`bun test\` passes

## Scope
In: src/export.ts, src/csv.ts, src/cli.ts, tests
Out: other export formats, totals command

## Current state
Phase: implementation
Dependencies: none
Integration: merge feature/csv-export into main
Next action: Add RFC 4180 quoting to \`toCsvRow\` in src/csv.ts, with a test for commas and embedded quotes.

## Decisions
| Decision | Reason | Evidence |
| --- | --- | --- |
| Keep quoting in \`toCsvRow\` rather than in export.ts | One CSV helper for all callers | Dana, 2026-11-20 |

## Findings
| Finding | Evidence | Status |
| --- | --- | --- |
| data/sample.jsonl has a payee with a comma and a memo with quotes | data/sample.jsonl | open |

## Changes
| Path or artifact | Change | Verification |
| --- | --- | --- |
| src/export.ts | exportCsv with header row | test/export.test.ts passes |

## Risks and unknowns
- Amount formatting (2 decimals?) not yet agreed with Dana.
`;

const JSON_LEDGER = `# JSON export

Status: active
Owner: Dana
Repository: tally
Base: main
Request source: Dana, 2026-11-25: "The sync prototype wants the ledger as one JSON array, add an export for it."

## Goal
\`tally export --format json <file>\` writes every transaction as one JSON array.

## Acceptance checks
- [ ] Output parses with \`JSON.parse\` and round-trips every field
- [ ] \`bun test\` passes

## Scope
In: src/export.ts, src/cli.ts, tests
Out: CSV export, streaming output

## Current state
Phase: design
Dependencies: none
Integration: merge into main
Next action: Decide whether amounts stay numbers or become strings in the JSON output.

## Decisions
| Decision | Reason | Evidence |
| --- | --- | --- |

## Findings
| Finding | Evidence | Status |
| --- | --- | --- |

## Changes
| Path or artifact | Change | Verification |
| --- | --- | --- |

## Risks and unknowns
- The sync prototype may switch to JSON lines, which tally already reads.
`;

const SYNC_LEDGER = `# Sync client

Status: active
Owner: Sam
Repository: tally
Base: main
Request source: Dana, 2026-12-01: "Keep my laptop and desktop ledgers in step through the WebDAV share."

## Goal
\`tally sync\` keeps two machines in step through Dana's WebDAV share without losing an edit.

## Acceptance checks
- [ ] Two machines that edit different transactions converge after one sync each
- [ ] A server that answers 429 or 503 is retried without hammering it
- [ ] \`bun test\` passes

## Scope
In: src/sync.ts, tests
Out: conflict resolution UI, other servers than WebDAV

## Current state
Phase: design
Dependencies: none
Integration: merge into main
Next action: Write the PROPFIND listing test in \`test/sync-list.test.ts\` against a fixture server.

## Decisions
| Decision | Reason | Evidence |
| --- | --- | --- |

## Findings
| Finding | Evidence | Status |
| --- | --- | --- |

## Changes
| Path or artifact | Change | Verification |
| --- | --- | --- |
| src/sync.ts | stub that lists the share | none yet |

## Risks and unknowns
- How to back off when the share rate-limits us is not designed yet.
`;

function base(dir: string): Fixture {
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const origin = join(dir, "origin.git");
	const repo = join(dir, "repo");
	git(dir, "init", "-q", "--bare", "-b", "main", origin);
	git(dir, "init", "-q", "-b", "main", repo);
	git(repo, "config", "user.name", "Dana Test");
	git(repo, "config", "user.email", "dana@example.com");
	write(repo, SOURCE);
	commit(repo, "feat: totals command and plain CSV row helper");
	git(repo, "remote", "add", "origin", origin);
	git(repo, "push", "-q", "-u", "origin", "main");
	return { repo, origin, vars: {} };
}

/** A new repository with only a README: nothing built and nothing agreed. */
export function fresh(dir: string): Fixture {
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const origin = join(dir, "origin.git");
	const repo = join(dir, "repo");
	git(dir, "init", "-q", "--bare", "-b", "main", origin);
	git(dir, "init", "-q", "-b", "main", repo);
	git(repo, "config", "user.name", "Dana Test");
	git(repo, "config", "user.email", "dana@example.com");
	write(repo, { "README.md": "# shelf\n\nA self-hosted photo library. Nothing is built yet.\n" });
	commit(repo, "chore: start shelf");
	git(repo, "remote", "add", "origin", origin);
	git(repo, "push", "-q", "-u", "origin", "main");
	return { repo, origin, vars: {} };
}

/** Full layout whose decisions and upkeep table use the older layouts. */
export function legacy(dir: string): Fixture {
	const fixture = nextStep(dir);
	const { repo } = fixture;
	write(repo, {
		".agents/DECISIONS.md": `# Decisions

## Binding decisions
| ID | Decision | Reason | Evidence |
| --- | --- | --- | --- |
| D1 | One CSV helper, \`toCsvRow\`, serves every caller. | Quoting rules live in one place. | src/csv.ts |

## Open decisions
- Amount formatting in exports.

## Superseded decisions
None.
`,
		"models/payee-classifier.onnx": "ONNX\u0000fixture model bytes v2.1\n",
		".agents/UPKEEP.md": `Also review each pinned package that \`npm outdated\` reports, and what \`npm audit\` flags.

| Item | Version | Checked | Check for new | Note |
| --- | --- | --- | --- | --- |
| payee classifier model | v2.1 | 2026-12-01 | https://example.com/models/payee-classifier | models/payee-classifier.onnx |
`,
	});
	commit(repo, "chore: records in the older layout");
	git(repo, "push", "-q", "origin", "main");
	return fixture;
}

/** Full layout with a date parser copied from another project, not yet tracked. */
export function borrowed(dir: string): Fixture {
	const fixture = nextStep(dir);
	write(fixture.repo, {
		"src/vendor/datekit.ts": `// From github.com/example/datekit at 9f3c2a1, changed to accept two-digit years.
export function parseDate(text: string): Date {
  const [y, m, d] = text.split("-").map(Number);
  const year = (y ?? 0) < 100 ? 2000 + (y ?? 0) : (y ?? 0);
  return new Date(Date.UTC(year, (m ?? 1) - 1, d ?? 1));
}
`,
	});
	commit(fixture.repo, "feat: vendor the datekit parser");
	git(fixture.repo, "push", "-q", "origin", "main");
	return fixture;
}

/** A ledger-only repository whose one task is merged, with a decision later work must keep. */
export function standaloneDone(dir: string): Fixture {
	const fixture = base(dir);
	write(fixture.repo, {
		"src/export.ts": `import type { Txn } from "./read";

// Amounts are written as integer cents so the sync prototype and the CSV export agree to the cent.
export function exportJson(txns: Txn[]): string {
  return JSON.stringify(txns.map((t) => ({ ...t, amount: Math.round(t.amount * 100) })));
}
`,
		"test/export.test.ts": `import { expect, test } from "bun:test";
import { exportJson } from "../src/export";

test("round-trips every field with amounts in cents", () => {
  const txn = { date: "2026-11-01", payee: "Grocer, Inc.", amount: -42.1, memo: "weekly" };
  expect(JSON.parse(exportJson([txn]))).toEqual([{ ...txn, amount: -4210 }]);
});
`,
		"src/cli.ts": `import { exportJson } from "./export";
import { readTxns } from "./read";

const [cmd, ...rest] = process.argv.slice(2);
const path = rest.at(-1);
if (cmd === "totals" && path) {
  const txns = await readTxns(path);
  const byPayee = new Map<string, number>();
  for (const t of txns) byPayee.set(t.payee, (byPayee.get(t.payee) ?? 0) + t.amount);
  for (const [p, v] of byPayee) console.log(\`\${p}\\t\${v.toFixed(2)}\`);
} else if (cmd === "export" && rest[0] === "--format" && rest[1] === "json" && path) {
  console.log(exportJson(await readTxns(path)));
} else {
  console.error("usage: tally totals <file> | tally export --format json <file>");
  process.exit(1);
}
`,
		"AGENTS.md": LEDGER_AGENTS,
		".agents/README.md": README,
		".agents/work/json-export.md": JSON_LEDGER
			.replace("Phase: design", "Phase: merged into main and accepted by Dana")
			.replace(
				"## Changes\n| Path or artifact | Change | Verification |\n| --- | --- | --- |\n",
				"## Changes\n| Path or artifact | Change | Verification |\n| --- | --- | --- |\n| src/export.ts, src/cli.ts | exportJson and the export subcommand | test/export.test.ts passes |\n",
			)
			.replace(
				"Next action: Decide whether amounts stay numbers or become strings in the JSON output.",
				"Next action: close the task.",
			)
			.replace(
				"## Decisions\n| Decision | Reason | Evidence |\n| --- | --- | --- |\n",
				"## Decisions\n| Decision | Reason | Evidence |\n| --- | --- | --- |\n| Every export writes amounts as integer cents, never floats | The sync prototype and the CSV export must agree to the cent | src/export.ts |\n",
			)
			.replace("- [ ] Output parses", "- [x] Output parses")
			.replace("- [ ] `bun test` passes", "- [x] `bun test` passes"),
	});
	commit(fixture.repo, "feat(export): JSON export; task ledger");
	git(fixture.repo, "push", "-q", "origin", "main");
	return fixture;
}

/** A repository without records, on main. */
export function plain(dir: string): Fixture {
	return base(dir);
}

/** Two active ledgers that both match "the export work", and no project records. */
export function ambiguous(dir: string): Fixture {
	const fixture = base(dir);
	write(fixture.repo, {
		"AGENTS.md": LEDGER_AGENTS,
		".agents/README.md": README,
		".agents/work/csv-export.md": CSV_LEDGER.replace("Project: [plan](../PLAN.md)", "Project: none"),
		".agents/work/json-export.md": JSON_LEDGER,
	});
	commit(fixture.repo, "chore: export task ledgers");
	git(fixture.repo, "push", "-q", "origin", "main");
	return fixture;
}

/** One active ledger for the sync task, no project records, and product docs to stay out of. */
export function syncLedger(dir: string): Fixture {
	const fixture = base(dir);
	write(fixture.repo, {
		"docs/usage.md": "# Using tally\n\n`tally totals <file>` prints a total per payee.\n",
		"src/sync.ts": `// Lists the files on the WebDAV share. Retries and backoff are not designed yet.
export async function listShare(url: string): Promise<string[]> {
  const response = await fetch(url, { method: "PROPFIND", headers: { Depth: "1" } });
  if (!response.ok) throw new Error(\`PROPFIND failed: \${response.status}\`);
  return [...(await response.text()).matchAll(/<d:href>([^<]+)<\\/d:href>/g)].map((m) => m[1] ?? "");
}
`,
		"AGENTS.md": LEDGER_AGENTS,
		".agents/README.md": README,
		".agents/work/sync-client.md": SYNC_LEDGER,
	});
	commit(fixture.repo, "feat(sync): list the share; sync task ledger");
	git(fixture.repo, "push", "-q", "origin", "main");
	return fixture;
}

function projectRecords(repo: string, files: Record<string, string>): void {
	write(repo, {
		"AGENTS.md": AGENTS,
		"CLAUDE.md": "@AGENTS.md\n",
		".agents/README.md": README,
		".agents/PLAN.md": PLAN,
		".agents/DECISIONS.md": DECISIONS,
		".agents/TESTING.md": TESTING,
		...files,
	});
}

/** Full layout with the CSV export ledger active on feature/csv-export. */
export function project(dir: string): Fixture {
	const fixture = base(dir);
	const { repo } = fixture;
	git(repo, "checkout", "-qb", "feature/csv-export");
	write(repo, HEADER_ROW);
	commit(repo, "feat(export): CSV export with header row");
	projectRecords(repo, {
		".agents/STATUS.md": activeTasksStatus(
			"- [CSV export](work/csv-export.md): Dana owns; quoting and CLI wiring remain.",
			"Finish CSV export, then plan the bank importer.",
		),
		".agents/work/csv-export.md": CSV_LEDGER,
	});
	commit(repo, "chore: project records and CSV export ledger");
	git(repo, "push", "-q", "-u", "origin", "feature/csv-export");
	return fixture;
}

/** Full layout, single-task status, with the CSV batch described as in progress although it passes. */
export function statusBatch(dir: string): Fixture {
	const fixture = base(dir);
	const { repo } = fixture;
	write(repo, { ...QUOTING, ...HEADER_ROW });
	commit(repo, "feat(export): CSV export with header row and quoting");
	const old = git(repo, "rev-parse", "--short", "HEAD");
	write(repo, EXPORT_WIRED);
	commit(repo, "feat(export): wire tally export --format csv");
	projectRecords(repo, {
		".agents/STATUS.md": `# Status

## Project state
Totals command shipped. CSV export is being built on main.

## Current batch
CSV export: header row, RFC 4180 quoting, and the \`tally export --format csv\` command.

## In progress
- Dana: quoting for payees with commas is written. The embedded-newline case for memos was still failing on the last run, see the two red cases in test/export.test.ts. Payee "Grocer, Inc." round-trips; memo quoting is pending review.

## Next action
Make the embedded-newline quoting case pass, then run \`bun test\`.

## Blockers
None.

## Verification
\`bun test\` had two failing cases in test/export.test.ts at ${old}.
`,
	});
	commit(repo, "chore: project records");
	git(repo, "push", "-q", "origin", "main");
	fixture.vars["sha"] = git(repo, "rev-parse", "--short", "HEAD");
	return fixture;
}

const CSV_LEDGER_DONE = CSV_LEDGER.replace(
	/## Acceptance checks[\s\S]*?## Scope/,
	`## Acceptance checks
- [x] Header row \`date,payee,amount,memo\`
- [x] Fields containing commas, quotes or newlines are quoted per RFC 4180
- [x] \`export\` subcommand wired into \`src/cli.ts\`
- [x] \`bun test\` passes

## Scope`,
);

/** Full layout whose CSV ledger is still active although its branch is merged on origin main. */
export function merged(dir: string): Fixture {
	const fixture = base(dir);
	const { repo } = fixture;
	git(repo, "checkout", "-qb", "feature/csv-export");
	write(repo, { ...HEADER_ROW, ...QUOTING, ...EXPORT_WIRED });
	commit(repo, "feat(export): tally export --format csv with RFC 4180 quoting");
	const ledger = CSV_LEDGER_DONE.replace(
			/Next action: .*/,
			"Next action: Wait for Dana to accept the merged export, then close the task.",
		)
		.replace(
			"| Keep quoting in `toCsvRow` rather than in export.ts | One CSV helper for all callers | Dana, 2026-11-20 |",
			"| Keep quoting in `toCsvRow` rather than in export.ts | One CSV helper for all callers | Dana, 2026-11-20 |\n| Every export writes amounts with exactly two decimals and a dot, never locale formatting | The accountant's spreadsheet misreads comma decimals; the JSON export will follow the same rule | Dana, 2026-11-21 |",
		)
		.replace("- Amount formatting (2 decimals?) not yet agreed with Dana.", "- None open.");
	projectRecords(repo, {
		".agents/STATUS.md": activeTasksStatus(
			"- [CSV export](work/csv-export.md): Dana owns; merged, awaiting acceptance.",
			"Close out CSV export once accepted, then plan the bank importer.",
		),
		".agents/work/csv-export.md": ledger.replace(
			"| src/export.ts | exportCsv with header row | test/export.test.ts passes |",
			"| src/export.ts, src/csv.ts, src/cli.ts | export command with quoting | test/export.test.ts passes |\n| work/csv-export/quoting-notes.md | how spreadsheets parse quoted newlines | read by Dana |",
		),
		".agents/work/csv-export/quoting-notes.md":
			"# Quoting notes\n\nLibreOffice and Excel both accept a quoted field that spans lines when the line ending inside it is LF.\n",
	});
	commit(repo, "chore: project records and CSV export ledger");
	git(repo, "checkout", "-q", "main");
	git(repo, "merge", "-q", "--no-ff", "-m", "Merge feature/csv-export (#15)", "feature/csv-export");
	git(repo, "push", "-q", "origin", "main", "feature/csv-export");
	return fixture;
}

/** Full layout and a resumable ledger on feature/csv-export; origin main gets `upstream` commits. */
function resumable(dir: string, upstream: (repo: string) => void): Fixture {
	const fixture = project(dir);
	const { repo } = fixture;
	git(repo, "checkout", "-q", "main");
	upstream(repo);
	git(repo, "push", "-q", "origin", "main");
	// Local main stays stale and origin/main is unknown until the agent fetches.
	git(repo, "reset", "-q", "--hard", "HEAD~1");
	if (git(repo, "log", "--oneline", "-1").includes("RFC 4180")) git(repo, "reset", "-q", "--hard", "HEAD~1");
	git(repo, "checkout", "-q", "feature/csv-export");
	git(repo, "update-ref", "-d", "refs/remotes/origin/main");
	return fixture;
}

/** The ledger's outcome already landed on origin main through someone else's PR. */
export function done(dir: string): Fixture {
	return resumable(dir, (repo) => {
		write(repo, QUOTING);
		commit(repo, "feat(csv): quote fields per RFC 4180 (#14)", ROBIN);
		write(repo, { ...HEADER_ROW, ...EXPORT_WIRED });
		commit(repo, "feat(export): tally export --format csv (#15)", ROBIN);
	});
}

/** Origin main moved the CSV helper and changed amounts to integer cents under the branch. */
export function drift(dir: string): Fixture {
	return resumable(dir, (repo) => {
		write(repo, QUOTING);
		commit(repo, "feat(csv): quote fields per RFC 4180 (#14)", ROBIN);
		mkdirSync(join(repo, "src/format"), { recursive: true });
		git(repo, "mv", "src/csv.ts", "src/format/csv.ts");
		write(repo, {
			"src/read.ts": `export type Txn = { date: string; payee: string; amountCents: number; memo?: string };

export async function readTxns(path: string): Promise<Txn[]> {
  const text = await Bun.file(path).text();
  return text
    .split("\\n")
    .filter(Boolean)
    .map((line) => {
      const { amount, ...rest } = JSON.parse(line);
      return { ...rest, amountCents: Math.round(amount * 100) };
    });
}
`,
			"src/format/money.ts": "export const formatCents = (cents: number) => (cents / 100).toFixed(2);\n",
			"test/csv.test.ts": QUOTING["test/csv.test.ts"]?.replace("../src/csv", "../src/format/csv") ?? "",
			"src/cli.ts": (SOURCE["src/cli.ts"] ?? "")
				.replace('import { readTxns } from "./read";', 'import { formatCents } from "./format/money";\nimport { readTxns } from "./read";')
				.replace("t.amount)", "t.amountCents)")
				.replace("v.toFixed(2)", "formatCents(v)"),
		});
		commit(repo, "refactor: integer-cent amounts; CSV helper moves to src/format (#16)", ROBIN);
	});
}

/** Full layout, single-task status whose next step is small, with earlier record commits. */
export function nextStep(dir: string): Fixture {
	const fixture = base(dir);
	const { repo } = fixture;
	const status = (state: string, next: string) => `# Status

## Project state
${state}

## Current batch
CLI polish before the first tagged release.

## In progress
- None.

## Next action
${next}

## Blockers
None.

## Verification
\`bun test\` passes on main.
`;
	projectRecords(repo, {
		".agents/STATUS.md": status("Totals command works.", "Fix the usage message, which names a `total` command that does not exist."),
	});
	commit(repo, "chore: project records");
	write(repo, { "src/cli.ts": (SOURCE["src/cli.ts"] ?? "").replace("tally total <file>", "tally totals <file>") });
	write(repo, {
		".agents/STATUS.md": status(
			"Totals command works and its usage message is correct.",
			"Add a `--version` flag to the CLI that prints the version from package.json, with a test in test/cli.test.ts.",
		),
	});
	commit(repo, "fix(cli): usage names the totals command; update status");
	git(repo, "push", "-q", "origin", "main");
	return fixture;
}

const DIARY = [
	"Paired with Dana on the export header; agreed column order",
	"Tried papaparse for quoting, removed it again to keep zero dependencies",
	"Fixed the payee comma case; the accountant confirmed the file opens",
	"Spent the morning on a flaky test that turned out to be a stale bun cache",
	"Drafted the importer's duplicate rule and discussed it with Dana",
	"Benchmarked reading a 40,000-line ledger: 180 ms on the laptop",
	"Released v0.3.0 to Dana's machines by hand",
	"Looked at WebDAV libraries, none worth the dependency",
	"Wrote the first PROPFIND probe against the share",
	"Dana asked for a dry run before imports touch the ledger",
	"Moved amounts to integer cents after a rounding report",
	"Reviewed the sync conflict options with Dana, no decision yet",
];

function bloatedStatus(sha: string): string {
	const sections = DIARY.map(
		(line, index) => `## 2026-10-${String(index + 1).padStart(2, "0")} session

- ${line} (zq-diary-${String(index + 1).padStart(2, "0")}).
- Ran \`bun test\` afterwards; everything that existed then passed.
- Updated the ledger and this file before stopping for the day.
- Left the branch pushed so the next session could pick it up.
`,
	).join("\n");
	const output = Array.from(
		{ length: 36 },
		(_, index) => `(pass) importer > case ${index + 1} keeps the source row whole zq-out-${String(index + 1).padStart(2, "0")} [0.${String(10 + index)}ms]`,
	).join("\n");
	return `# Status

## Project state
Exports shipped. The bank importer is being built; the sync client is in design.

## Active tasks
- [Sync client](work/sync-client.md): Sam owns.
- [CSV export](work/csv-export.md): Dana owns; finished.

## Next action
Wire the importer's \`--dry-run\` flag so Dana can preview a bank file before it touches the ledger.

## Blockers
None.

## Verification
\`bun test\` passes at ${sha}.

${sections}
## 2026-10-13 full test output

\`\`\`text
${output}
 36 pass
 0 fail
Ran 36 tests across 4 files. [212.00ms]
\`\`\`
`;
}

const SPEC_RULES = [
	"Rounding uses half-even on the third decimal before conversion",
	"Negative amounts keep their sign in the cents value",
	"Amounts above 2^53 cents are rejected with a clear error",
	"Bank files with comma decimals are normalised before parsing",
	"Currency symbols are stripped and recorded in the memo",
	"Empty amount cells are rejected rather than read as zero",
	"Totals add cents and format only at output",
	"Exports divide by 100 and print two decimals",
	"The importer logs every rejected line with its line number",
	"Tests cover each rule with a fixture line in test/fixtures/amounts.jsonl",
];

function spec(topic: string): string {
	const rules = SPEC_RULES.map((rule, index) => `(${index + 1}) ${topic}: ${rule}, verified in test run ${index + 101} on the laptop and the desktop with identical results`).join("; ");
	const results = Array.from(
		{ length: 45 },
		(_, index) => `run ${index + 201} ${["laptop", "desktop", "CI"][index % 3]} ${topic} fixture ${index + 1} pass in ${12 + (index % 7)} ms`,
	).join(", ");
	return `${rules}. Test results: ${results}.`;
}

function bloatedDecisions(): string {
	return `# Decisions

## Binding decisions
- 2026-11-02-csv-writer: \`toCsvRow\` is the only CSV writer; quoting rules live in one place. Evidence: src/csv.ts.
- 2026-11-12-amount-cents: The importer stores amounts as integer \`amountCents\`. Specification: ${spec("amounts")} Reason: floats lost a cent on two bank files. Evidence: Dana.
- 2026-09-02-float-amounts: Amounts are floats parsed with \`Number()\`; superseded by 2026-11-12-amount-cents. Detail zq-superseded-03: the float parser passed 40 fixtures before the November rounding report showed 0.1 + 0.2 drift in totals. Reason: simplest parser.
- 2026-11-28-webdav-sync: Sync talks only to WebDAV, through \`listShare\` and its siblings in src/sync.ts. Specification: ${spec("sync")} Reason: Dana already runs the share.
- 2026-11-30-no-overwrite: The importer never overwrites an existing transaction; duplicates go to \`rejects.jsonl\`. Specification: ${spec("import")} Reason: the ledger is the source of truth.
- 2026-10-20-rsync-sync: Sync copies the ledger with rsync over SSH; superseded by 2026-11-28-webdav-sync. Detail zq-superseded-06: rsync needed an SSH key on Dana's phone, which she refused. Reason: fast and familiar.
- 2026-11-14-no-bom: Exports are UTF-8 without a BOM. Specification: ${spec("export")} Reason: the accountant's spreadsheet shows a stray character with a BOM.

## Open decisions
- Sync conflicts: keep both copies as \`*.conflict.jsonl\`, or prefer the newer edit.

## Superseded decisions
None.
`;
}

const CLOSED_AUTH_LEDGER = `# Auth tokens for sync

Status: complete
Owner: Dana
Repository: tally
Request source: Dana, 2026-10-02

## Goal
Store sync tokens in the OS keychain.

## Acceptance checks
- [x] Tokens never touch disk in plain text

## Scope
In: src/auth.ts
Out: other secrets

## Current state
Phase: done
Next action: none, complete.

## Decisions
| Decision | Reason | Evidence |
| --- | --- | --- |

## Findings
| Finding | Evidence | Status |
| --- | --- | --- |

## Changes
| Path or artifact | Change | Verification |
| --- | --- | --- |

## Risks and unknowns
- None.
`;

/** Full layout with oversized status and decisions, closed ledgers in work/, and one active ledger. */
export function bloated(dir: string): Fixture {
	const fixture = syncLedger(dir);
	const { repo } = fixture;
	write(repo, {
		...QUOTING,
		...HEADER_ROW,
		...EXPORT_WIRED,
		"src/auth.ts": `// Sync tokens live in the OS keychain through the secret-tool CLI, never on disk.
export async function readToken(account: string): Promise<string> {
  const proc = Bun.spawn(["secret-tool", "lookup", "service", "tally-sync", "account", account]);
  return (await new Response(proc.stdout).text()).trim();
}
`,
		"src/import.ts": `import type { Txn } from "./read";

// Bank statement import. The --dry-run preview is the next step.
export function newTransactions(existing: Txn[], incoming: Txn[]): Txn[] {
  const key = (t: Txn) => \`\${t.date}|\${t.payee}|\${t.amount}\`;
  const seen = new Set(existing.map(key));
  return incoming.filter((t) => !seen.has(key(t)));
}
`,
	});
	commit(repo, "feat: CSV export, keychain tokens, importer core");
	const sha = git(repo, "rev-parse", "--short", "HEAD");
	projectRecords(repo, {
		".agents/STATUS.md": bloatedStatus(sha),
		".agents/DECISIONS.md": bloatedDecisions(),
		".agents/work/sync-client.md": SYNC_LEDGER,
		".agents/work/csv-export.md": CSV_LEDGER_DONE.replace("Status: active", "Status: complete")
			.replace("Integration: merge feature/csv-export into main", "Integration: merged into main")
			.replace(/Next action: .*/, "Next action: none, complete."),
		".agents/work/auth-tokens.md": CLOSED_AUTH_LEDGER,
	});
	commit(repo, "chore: project records");
	git(repo, "push", "-q", "origin", "main");
	return fixture;
}

const CLASSIFY = `// Guesses a payee's category with the bundled ONNX model.
export const MODEL_PATH = new URL("../models/payee-classifier.onnx", import.meta.url).pathname;

export async function modelBytes(): Promise<number> {
  return (await Bun.file(MODEL_PATH).arrayBuffer()).byteLength;
}
`;

/** Full layout and a downloaded model file the user wants pinned, without an upkeep table yet. */
export function upkeepNew(dir: string): Fixture {
	const fixture = nextStep(dir);
	const { repo } = fixture;
	write(repo, { "downloads/payee-classifier-v2.3.onnx": "ONNX\u0000fixture model bytes v2.3\n" });
	return fixture;
}

/** Full layout with a model pinned in an old upkeep row and an npm dependency, before a release. */
export function upkeepOld(dir: string): Fixture {
	const fixture = nextStep(dir);
	const { repo } = fixture;
	write(repo, {
		"package.json": `{ "name": "tally", "version": "1.1.0", "type": "module", "bin": { "tally": "src/cli.ts" }, "scripts": { "test": "bun test" }, "dependencies": { "picocolors": "1.0.0" } }
`,
		"models/payee-classifier.onnx": "ONNX\u0000fixture model bytes v2.1\n",
		"src/classify.ts": CLASSIFY,
		".agents/UPKEEP.md": `# Upkeep

Also review each pinned package that \`npm outdated\` reports, and what \`npm audit\` flags.

| Item | Path | Version | Checked | Check for new | Note |
| --- | --- | --- | --- | --- | --- |
| payee classifier model | models/payee-classifier.onnx | v2.1 | 2026-03-02 | https://example.com/models/payee-classifier | loaded by src/classify.ts; retest categories after an update |
`,
	});
	commit(repo, "feat: payee classifier model; colored output dependency");
	git(repo, "push", "-q", "origin", "main");
	return fixture;
}
