// The repository each routing agent starts in. Most files are stubs with the right name: a case that only
// checks which skill loads needs the name, not the content. Cases marked real or exec also get files the
// skills' scripts can read.

import { Database } from "bun:sqlite";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

const REPO = resolve(import.meta.dir, "../..");

const STUBS: Record<string, string> = {
	"README.md": "# tally\n\nA small ledger tool.\n\nIt imports bank statements and exports CSV. Run `tally --help`.\n",
	"package.json": '{"name":"tally","version":"1.1.0","dependencies":{"lodash":"4.17.21"}}\n',
	"tally.sln": "Microsoft Visual Studio Solution File, Format Version 12.00\n",
	"src/server.ts": "export function parseConfig(text: string) { return JSON.parse(text); }\nexport function serve() { console.log('timeout'); }\n",
	"src/Tally.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.1" /></ItemGroup></Project>\n',
	"notes.txt": "Call the bank on Monday.\n",
	"report.pdf": "%PDF-1.4\n",
	"page.html": "<html><body><h1>Pricing</h1><p>10 per seat.</p></body></html>\n",
	"meeting.m4a": "",
	"proposal.docx": "PK\u0003\u0004",
	"budget.xlsx": "PK\u0003\u0004",
	"deck.pptx": "PK\u0003\u0004",
	"invoice.eml": "From: a@example.invalid\nTo: b@example.invalid\nCc: c@example.invalid\nSubject: Invoice\n\nPlease pay.\n",
	"scan-0042.png": "\u0089PNG",
	"data.csv": "id,amount\n1,10\n2,20\n",
	"dist/bundle.min.js": "!function(){var a=1;console.log(a)}();\n",
	"deploy.yaml":
		"apiVersion: apps/v1\nkind: Deployment\nspec:\n  replicas: 2\n  template:\n    metadata: {labels: {app: web}}\n    spec:\n      containers:\n        - name: web\n          env: [{name: TOKEN, value: example-value}]\n",
	"data/events.json": '[{"id":1,"kind":"open"}]\n',
	"openapi.yaml": "openapi: 3.1.0\npaths: {}\n",
	"app.sqlite": "",
	"libfoo.so": "\x7fELF",
	"app.exe": "MZ",
	"queries/monthly.sql": "SELECT strftime('%Y-%m', placed_at) AS month, sum(total) FROM orders GROUP BY 1;\n",
	"scripts/fetch.sh": "curl -LO https://example.invalid/tessdata-5.3.tar.gz\n",
	"scripts/deploy.ps1": "param($Target)\ngit pull\nnpm run build\nCopy-Item dist $Target -Recurse\n",
};

function git(dir: string, ...args: string[]): void {
	const done = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir });
	if (done.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${done.stderr.toString()}`);
}

/** A small committed repository with one uncommitted change, so prompts such as "commit this" have something to act on. */
export function buildRepo(dir: string): void {
	for (const [name, text] of Object.entries(STUBS)) {
		mkdirSync(dirname(join(dir, name)), { recursive: true });
		writeFileSync(join(dir, name), text);
	}
	git(dir, "init", "-q", "-b", "main");
	git(dir, "add", "-A");
	git(dir, "commit", "-qm", "init");
	writeFileSync(join(dir, "src/server.ts"), `${STUBS["src/server.ts"]}export const json = true;\n`);
}

/** Builds the real files once, in `dir`. */
function buildRealFiles(dir: string): void {
	mkdirSync(dir, { recursive: true });
	for (const name of ["headings.docx", "tables.xlsx", "mail.eml"]) copyFileSync(join(REPO, "tests/to-markdown/fixtures", name), join(dir, name));
	// Any ELF program serves: the cases ask for its libraries and for the analysis tools on this machine.
	copyFileSync("/usr/bin/true", join(dir, "tool.bin"));

	// A PostgreSQL dump with rows, a Parquet file, a .NET assembly and a Mach-O program, from the peek skills' own fixtures.
	copyFileSync(join(REPO, "tests/schema-peek/fixtures/generated/pg-dump.sql"), join(dir, "dump.sql"));
	writeFileSync(join(dir, "alltypes.parquet"), Buffer.from(readFileSync(join(REPO, "tests/schema-peek/fixtures/upstream/alltypes_plain.parquet.b64"), "utf8"), "base64"));
	copyFileSync(join(REPO, "tests/binary-peek/fixtures/Peek.Fixture.dll"), join(dir, "Peek.Fixture.dll"));
	writeFileSync(join(dir, "tally-macos"), gunzipSync(readFileSync(join(REPO, "tests/binary-peek/fixtures/main-arm64.gz"))));

	// 60 top-level sections, so that only a selected subtree fits one screen of output.
	const lines = (n: number) => Array.from({ length: 4 }, (_, i) => ({ sku: `SKU-${n}-${i}`, qty: i + 1, price: { amount: 9.5, currency: "EUR" }, notes: null }));
	const top: Record<string, unknown> = {};
	for (let i = 0; i < 60; i++) top[`section_${i}`] = { id: i, label: `label ${i}`, flags: { a: true, b: false }, tags: ["x", "y"] };
	top["data"] = { orders: Array.from({ length: 400 }, (_, n) => ({ id: n, customer: { name: `Customer ${n}`, email: `c${n}@example.invalid` }, lines: lines(n) })) };
	writeFileSync(join(dir, "big.json"), JSON.stringify(top));

	const db = new Database(join(dir, "shop.sqlite"));
	db.run("CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE)");
	db.run("CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), total REAL, placed_at TEXT)");
	db.run("INSERT INTO customers VALUES (1, 'a@example.invalid')");
	db.run("INSERT INTO orders VALUES (1, 1, 12.5, '2026-01-01')");
	db.close();

	// About 5 MB with one function in the middle: too large to read whole.
	const source: string[] = [];
	for (let i = 1; i <= 80_000; i++) source.push(i === 40_001 ? "export function target_fn(): number { return 1; }" : `export const value_${i} = ${i} as const; // filler line ${i}`);
	writeFileSync(join(dir, "gen.ts"), `${source.join("\n")}\n`);

	// Four types among 120 functions and constants.
	const kinds = [
		"export interface Invoice { id: string; total: number }",
		"export class Ledger {",
		"  entries: Invoice[] = [];",
		"  add(invoice: Invoice) { this.entries.push(invoice); }",
		"}",
		"export type Currency = 'EUR' | 'USD';",
		"export enum Status { Open, Paid }",
	];
	for (let i = 0; i < 60; i++) kinds.push(`export function helper_${i}(value: number): number { return value + ${i}; }`, `export const LIMIT_${i} = ${i};`);
	kinds.push("export function parseInvoice(text: string): Invoice { return JSON.parse(text); }");
	writeFileSync(join(dir, "kinds.ts"), `${kinds.join("\n")}\n`);
}

/** Copies the real files into a repository, building them under `cache` the first time. */
export function addRealFiles(repo: string, cache: string): void {
	if (!existsSync(join(cache, "kinds.ts"))) buildRealFiles(cache);
	cpSync(cache, repo, { recursive: true });
}
