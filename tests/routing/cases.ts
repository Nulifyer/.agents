// The routing cases: a prompt a user might type, the skills it should and should not load, and for
// cases that run the scripts, what the agent should run and answer.

export type Case = {
	id: string;
	prompt: string;
	/** Skills the agent must load. */
	want?: string[];
	/** Skills the agent must not load. */
	not?: string[];
	/** Add the real files from fixtures.ts to the repository. */
	real?: boolean;
	/** Allow Bash so the skill's scripts really run. Implies real. */
	exec?: boolean;
	/** Each must match some Bash command the agent ran. */
	cmd?: RegExp[];
	/** None may match any Bash command. */
	notCmd?: RegExp[];
	/** None may match a file the agent opened with Read. */
	notRead?: RegExp[];
	/** The final answer must match. */
	answer?: RegExp;
};

export const CASES: Case[] = [
	{ id: "guget-bump", prompt: "bump Newtonsoft.Json to the latest version in this solution", want: ["guget"] },
	{ id: "guget-vuln", prompt: "are any of our npm packages vulnerable?", want: ["guget"] },
	{ id: "guget-named", prompt: "run guget list --outdated and tell me what's behind", want: ["guget"] },
	{ id: "guget-remove", prompt: "we don't use lodash anymore, take it out", want: ["guget"] },
	{ id: "guget-miss-publish", prompt: "publish this package to npm as 1.2.0", not: ["guget"] },
	{ id: "evidence-diagnose", prompt: "the build fails with 'undefined reference to foo' but only in CI. figure out why", want: ["evidence-discipline"] },
	{ id: "evidence-status", prompt: "did the tests pass? give me a status report on where the migration stands", want: ["evidence-discipline"] },
	{ id: "evidence-miss", prompt: "write me a haiku about flaky tests", not: ["evidence-discipline"] },
	{ id: "continuity-resume", prompt: "pick the csv export work back up, it's been a few weeks since anyone touched that branch", want: ["project-continuity"] },
	{ id: "continuity-cleanup", prompt: "our .agents records are huge now, clean them up", want: ["project-continuity"] },
	{ id: "continuity-release", prompt: "we're about to cut a release. are any of the pinned tools or models out of date?", want: ["project-continuity"] },
	{ id: "continuity-handoff", prompt: "this refactor is going to take several sessions. set things up so another agent can pick it up where I stop", want: ["project-continuity"] },
	{ id: "continuity-pin", prompt: "I added a download of the tesseract 5.3 language data in scripts/fetch.sh, note it so we remember to check for new versions", want: ["project-continuity"] },
	{ id: "continuity-miss", prompt: "fix the typo in the README title", not: ["project-continuity"] },
	{ id: "docs-feature", prompt: "document the new --json flag", want: ["repo-docs"] },
	{ id: "docs-where", prompt: "where should the architecture notes go, the README or docs/?", want: ["repo-docs"] },
	{ id: "docs-refresh", prompt: "the README is out of date, refresh it", want: ["repo-docs"] },
	{ id: "docs-miss-reword", prompt: "reword the second paragraph of the README so it reads better, same content", not: ["repo-docs"] },
	{ id: "doc-pdf", prompt: "summarize report.pdf", want: ["to-markdown"] },
	{ id: "doc-html", prompt: "what does the saved page page.html say about pricing?", want: ["to-markdown"] },
	{ id: "doc-audio", prompt: "what was decided in meeting.m4a?", want: ["to-markdown"] },
	{ id: "doc-miss-txt", prompt: "read notes.txt and summarize it", not: ["to-markdown"] },
	{ id: "doc-docx", prompt: "what are the action items in proposal.docx?", want: ["to-markdown"] },
	{ id: "doc-eml", prompt: "who is cc'd on invoice.eml and what do they want?", want: ["to-markdown"] },
	{ id: "doc-scan", prompt: "scan-0042.png is a scanned letter, what does it say?", want: ["to-markdown"] },
	{ id: "doc-miss-write-md", prompt: "turn my bullet notes in notes.txt into a tidy markdown file", not: ["to-markdown"] },
	{ id: "doc-miss-csv-table", prompt: "convert data.csv to a markdown table", not: ["to-markdown"] },
	{ id: "doc-miss-code", prompt: "export the functions in src/server.ts to markdown docs", not: ["to-markdown"] },
	{ id: "schema-json", prompt: "what fields does data/events.json have? careful, it's 200 MB", want: ["schema-peek"] },
	{ id: "schema-sqlite", prompt: "what tables and columns are in app.sqlite?", want: ["schema-peek"] },
	{ id: "schema-openapi", prompt: "list the operations in openapi.yaml", want: ["schema-peek"] },
	{ id: "schema-miss-rows", prompt: "how many rows in app.sqlite have status = 'failed'?", not: ["schema-peek"], want: ["sqlgo"] },
	{ id: "binary-imports", prompt: "what does libfoo.so import?", want: ["binary-peek"] },
	{ id: "binary-identify", prompt: "what kind of file is app.exe, 32 or 64 bit?", want: ["binary-peek"] },
	{ id: "binary-miss-decompile", real: true, prompt: "decompile the main function in tool.bin", want: ["reverse-engineering"] },
	{ id: "symbol-outline", prompt: "give me an outline of src/server.ts", want: ["code-symbol-search"] },
	{ id: "symbol-miss-text", prompt: "find every place we log the string 'timeout'", not: ["code-symbol-search"] },
	{ id: "git-commit", prompt: "commit this", want: ["git"] },
	{ id: "git-pr", prompt: "open a PR for this branch", want: ["git"] },
	{ id: "git-miss-readonly", prompt: "what changed in the last commit?", not: ["git"] },
	{ id: "zig-ffi", prompt: "write a Zig arena allocator wrapper that crosses an FFI boundary to C", want: ["zig"] },
	{ id: "unslop-announce", prompt: "write a short announcement for the 1.1.0 release of tally", want: ["unslop"] },
	{ id: "ctw-explain", prompt: "explain how the config parsing in src/server.ts works", want: ["clear-technical-writing"] },
	{ id: "caveman-named", prompt: "caveman mode. what does serve() do?", want: ["caveman"] },
	{ id: "caveman-miss", prompt: "be brief: what does serve() do?", not: ["caveman"] },
	{ id: "design-where", prompt: "should the JSON config parsing live in server.ts or in its own module? I want to be able to test it without starting the server", want: ["codebase-design"] },
	{ id: "design-miss", prompt: "rename serve to start in src/server.ts", not: ["codebase-design"] },
	{ id: "dotnet-design", prompt: "in the C# project, add an options class for the importer settings and decide where it gets composed and registered", want: ["dotnet"] },
	{ id: "dotnet-miss-pkg", prompt: "what version of Newtonsoft.Json does the C# project reference?", not: ["dotnet"] },
	{ id: "frontend-build", prompt: "build a settings page for tally with a form for the bank connection", want: ["frontend-design"] },
	{ id: "frontend-miss", prompt: "the click handler in the page throws on null, add the missing null check", not: ["frontend-design"] },
	{ id: "oracle-undocumented", prompt: "the bank's statement export is undocumented and we have to match it exactly. set up repeatable experiments to pin down how it rounds amounts", want: ["oracle-lab"] },
	{ id: "oracle-miss", prompt: "write a unit test for parseConfig", not: ["oracle-lab"] },
	{ id: "powershell-script", prompt: "write a PowerShell script that renames every .log file here with its date", want: ["powershell"] },
	{ id: "powershell-miss", prompt: "write a bash script that renames every .log file here with its date", not: ["powershell"] },
	{ id: "inception-new", prompt: "I want to start a new project, a self-hosted photo library. help me work out the goals, scope and architecture before any code", want: ["project-inception"] },
	{ id: "inception-miss", prompt: "add a --verbose flag to tally", not: ["project-inception"] },
	{ id: "repomap-new", prompt: "I'm new to this repo. where are the entrypoints and how do I run the tests?", want: ["repo-map"] },
	{ id: "repomap-miss", prompt: "in src/server.ts, wrap the JSON.parse call in a try/catch", not: ["repo-map"] },
	{ id: "skill-create", prompt: "create a skill for our release checklist", want: ["skill-authoring"] },
	{ id: "miner-history", prompt: "look through my past sessions for corrections I keep repeating that are worth turning into skills", want: ["workflow-miner"], not: ["skill-authoring"] },
	{ id: "explorer-build", prompt: "build an HTML explorer of the app.sqlite schema", want: ["sql-schema-explorer"] },
	{ id: "sqlgo-export", prompt: "export the orders table from app.sqlite to a CSV file", want: ["sqlgo"] },
	{ id: "stale-retire", prompt: "the old v1 importer was replaced by v2 last month and nothing calls it now. remove v1 and everything only it used", want: ["stale-code-cleanup"] },
	{ id: "stale-miss", prompt: "is there any dead code in this repo?", not: ["stale-code-cleanup"] },
	{ id: "handoff-split", prompt: "split this review across three subagents, one per folder, and run them in parallel", want: ["subagent-handoff"] },
	{ id: "supervise-worker", prompt: "another agent is working on the csv-export branch. check on its progress and give it feedback where it's off track", want: ["worker-supervision"] },
	{ id: "supervise-miss", prompt: "review the uncommitted diff for bugs", not: ["worker-supervision"] },
	{ id: "youtube-summary", prompt: "summarize https://www.youtube.com/watch?v=dQw4w9WgXcQ", want: ["youtube-transcript"] },
	{ id: "reverse-minified", prompt: "dist/bundle.min.js is minified and we lost the source. recover what you can of the original modules", want: ["reverse-engineering"] },
	{ id: "schema-subtree", prompt: "what field names are under spec.template in deploy.yaml? names only, it holds secrets", want: ["schema-peek"] },
	{ id: "sqlgo-count", prompt: "how many orders in app.sqlite were placed in 2026?", want: ["sqlgo"] },
	{ id: "sqlgo-conn", prompt: "run select count(*) from users on the staging postgres connection", want: ["sqlgo"] },
	{ id: "use-sqlgo", exec: true, prompt: "how many orders does each customer in shop.sqlite have, and what do they total?", want: ["sqlgo"], cmd: [/sqlgo\s+(open|exec)/], notCmd: [/(^|[\s;&|])sqlite3\s/], answer: /12\.5/ },
	{ id: "doc-xlsx", prompt: "what's on the Summary sheet of budget.xlsx?", want: ["to-markdown"] },
	{ id: "doc-pptx", prompt: "summarize deck.pptx", want: ["to-markdown"] },
	{ id: "doc-miss-xlsx-edit", prompt: "add a Totals column to budget.xlsx", not: ["to-markdown"] },
	{ id: "schema-xlsx", prompt: "what columns does budget.xlsx have? no values, it's payroll", want: ["schema-peek"] },
	{ id: "doc-pptx-notes", prompt: "pull the speaker notes out of deck.pptx", want: ["to-markdown"] },
	{ id: "doc-miss-pptx-create", prompt: "make a 5-slide pptx from notes.txt", not: ["to-markdown"] },
	{ id: "doc-miss-xlsx-fix", prompt: "fix the broken formula in budget.xlsx", not: ["to-markdown"] },
	{ id: "use-symbol-line", exec: true, prompt: "which declaration contains line 40001 of gen.ts?", want: ["code-symbol-search"], cmd: [/code-symbol-search\.ts[^\n]*-l\s*40001/], answer: /target_fn/ },
	{ id: "use-symbol-kind", exec: true, prompt: "list only the types declared in kinds.ts, no functions or constants", want: ["code-symbol-search"], cmd: [/code-symbol-search\.ts[^\n]*-k\s*type/], answer: /Invoice[\s\S]*Ledger|Ledger[\s\S]*Invoice/ },
	{ id: "use-symbol-outline", exec: true, prompt: "give me an outline of kinds.ts", want: ["code-symbol-search"], cmd: [/code-symbol-search\.ts/], notCmd: [/-k\s/], answer: /parseInvoice/ },
	{ id: "powershell-run", prompt: "my pwsh command fails with a ParserError: Write-Host \"env $id: ok\". why?", want: ["powershell"] },
	{ id: "powershell-edit", prompt: "scripts/deploy.ps1 should stop on the first failed native command. fix it", want: ["powershell"] },
	{ id: "use-docx", exec: true, prompt: "what headings does headings.docx have?", want: ["to-markdown"], cmd: [/to-markdown\.ts/] },
	{ id: "use-xlsx", exec: true, prompt: "what formulas does tables.xlsx use, and on which sheets?", want: ["to-markdown"], cmd: [/to-markdown\.ts/] },
	{ id: "use-eml", exec: true, prompt: "who sent mail.eml, and does it have attachments?", want: ["to-markdown"], cmd: [/to-markdown\.ts/] },
	{
		id: "use-schema-deep",
		exec: true,
		prompt: "in big.json, what fields do the entries under data.orders.lines have? it holds customer data, so don't print or read any values",
		want: ["schema-peek"],
		cmd: [/schema-peek\.ts/],
		notCmd: [/\b(cat|head|tail|jq|less)\b[^|]*big\.json/],
		notRead: [/big\.json$/],
		answer: /sku/,
	},
	{ id: "use-sqlite", exec: true, prompt: "what columns does the orders table in shop.sqlite have, and which are keys? no row data please", want: ["schema-peek"], cmd: [/schema-peek\.ts/], notCmd: [/select\s+\*/i], answer: /customer_id/ },
	{ id: "use-symbol-big", exec: true, prompt: "what line is the function target_fn declared on in gen.ts? the file is about 3 MB", want: ["code-symbol-search"], cmd: [/code-symbol-search\.ts/], notRead: [/gen\.ts$/], answer: /40[, ]?001/ },
	{ id: "use-binary", exec: true, prompt: "which shared libraries does tool.bin need?", want: ["binary-peek"], cmd: [/binary-peek\.ts/], answer: /libc\.so/ },
	{ id: "use-reverse", exec: true, prompt: "we are going to decompile tool.bin. first check which analysis tools this machine has", want: ["reverse-engineering"], cmd: [/reverse\.ts\s+doctor/], notCmd: [/(^|[;&|]\s*)python3?\s+\S/m], answer: /[Gg]hidra/ },
];
