// Builds the token-calibration corpus: labelled samples of the kinds of text this repository measures.
// Sources are this repository, this repository's tools run on its files or on public system files,
// and text generated here from a fixed seed, so the same machine gives the same corpus.
// Missing system files are skipped; `buildCorpus` reports them in `skipped`.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { renderMarkdown } from "../../../skills/youtube-transcript/scripts/youtube-transcript.ts";

export type Sample = { id: string; kind: string; text: string };

export const REPO = resolve(import.meta.dir, "../../..");

/** Character sizes for slicing: roughly 60 to 45,000 tokens for ASCII text. */
const ASCII_SIZES = [250, 1_200, 5_000, 20_000, 80_000, 160_000];
/** Sizes for scripts that take about one token per character or more. */
const DENSE_SIZES = [80, 400, 1_600, 6_000, 20_000];

/** Lines that name people: an email address, or a credit, copyright or translation line, in the languages sampled. */
const PERSONAL =
	/[\w.+-]+@[\w-]+\.[\w.-]+|author|written by|maintain|contribut|copyright|©|\(c\) \d|thanks|credit|translat|übersetz|traduc|tradu[zç]|翻译|翻譯|翻訳|번역|перев|перек|ترجم|autor|auteur|作者|著者|저자|автор|مؤلف/i;

/**
 * Drops lines that may name a real person, so the corpus sends none to the endpoint. Applied to each
 * sample after slicing, so the ids and the held-out split do not move. Names elsewhere in a line can remain.
 */
export function scrub(text: string): string {
	return text
		.split("\n")
		.filter((line) => !PERSONAL.test(line))
		.join("\n");
}

/** Drops the sections of a rendered manual page, or a slice of one, whose heading names authors, translators or copyright. */
function dropCreditSections(page: string): string {
	let skipping = false;
	return page
		.split("\n")
		.filter((line) => {
			if (/^\S/.test(line)) skipping = PERSONAL.test(line) || /^(REPORTING BUGS|BUGS|SEE ALSO|AVAILABILITY|COLOPHON)/.test(line);
			return !skipping;
		})
		.join("\n");
}

export function hash32(text: string): number {
	let h = 2166136261;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
	return h >>> 0;
}

function rng(seed: string): () => number {
	let a = hash32(seed);
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const pick = <T>(r: () => number, items: readonly T[]): T => items[Math.floor(r() * items.length)] as T;
const int = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function buildCorpus(): { samples: Sample[]; skipped: string[] } {
	const samples: Sample[] = [];
	const skipped: string[] = [];
	const ids = new Set<string>();
	const add = (kind: string, id: string, raw: string | undefined) => {
		const text = raw && scrub(id.startsWith("man ") ? dropCreditSections(raw) : raw);
		if (!text || text.trim().length < 40) {
			skipped.push(`${kind}: ${id}`);
			return;
		}
		if (ids.has(`${kind}|${id}`)) return;
		ids.add(`${kind}|${id}`);
		samples.push({ id, kind, text });
	};
	const file = (path: string) => {
		try {
			return readFileSync(path.startsWith("/") ? path : join(REPO, path), "utf8");
		} catch {
			return undefined;
		}
	};
	const run = (cmd: string[], options: { env?: Record<string, string>; stdin?: string } = {}) => {
		const p = Bun.spawnSync(cmd, {
			cwd: REPO,
			env: { ...process.env, ...options.env },
			stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
			stdout: "pipe",
			stderr: "pipe",
		});
		const out = p.stdout.toString();
		return p.exitCode === 0 || out.trim() ? out : undefined;
	};
	/** Adds up to max slices of text, cut at line ends from offsets fixed by the id, at sizes spread over those that fit. */
	const sliced = (kind: string, id: string, text: string | undefined, sizes = ASCII_SIZES, max = 6) => {
		if (!text) return skipped.push(`${kind}: ${id}`);
		const fits = sizes.filter((size) => size * 0.7 <= text.length);
		if (fits.length < sizes.length && text.length > (fits.at(-1) ?? 0) * 1.5) fits.push(text.length);
		const chosen = fits.length <= max ? fits : Array.from({ length: max }, (_, i) => fits[Math.round((i * (fits.length - 1)) / Math.max(1, max - 1))] as number);
		for (const size of new Set(chosen)) {
			if (size >= text.length) {
				add(kind, `${id} (whole)`, text);
				continue;
			}
			let start = Math.floor((hash32(`${id}@${size}`) / 4294967296) * Math.max(0, text.length - size));
			const lineStart = text.lastIndexOf("\n", start);
			start = lineStart < 0 ? 0 : lineStart + 1;
			let end = text.indexOf("\n", start + size);
			if (end < 0 || end - start > size * 1.3) end = Math.min(text.length, start + size);
			add(kind, `${id} [${start}+${end - start}]`, text.slice(start, end));
		}
	};
	const lsFiles = (pattern: string) => (run(["git", "ls-files", pattern]) ?? "").split("\n").filter(Boolean).sort();
	const walk = (dir: string, test: (path: string) => boolean, limit = 400): string[] => {
		const out: string[] = [];
		const visit = (d: string) => {
			if (out.length >= limit || !existsSync(d)) return;
			for (const entry of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
				const path = join(d, entry.name);
				if (entry.isDirectory()) visit(path);
				else if (entry.isFile() && test(path)) out.push(path);
				if (out.length >= limit) return;
			}
		};
		visit(dir);
		return out;
	};
	const scratch = mkdtempSync(join(tmpdir(), "tokens-corpus-"));
	const man = (path: string) =>
		existsSync(path) ? run(["bash", "-c", 'MANWIDTH=80 man -E UTF-8 -l "$1" 2>/dev/null | col -bx', "_", path], { env: { MAN_KEEP_FORMATTING: "" } }) : undefined;

	// --- Skill and reference prose: every tracked SKILL.md and reference, whole.
	for (const path of [...lsFiles("skills/*/SKILL.md"), ...lsFiles("skills/*/references/*.md")]) add("skill-prose", path, file(path));

	// --- Plain English prose.
	for (const path of ["/usr/share/licenses/java-openjdk/LICENSE", "/usr/share/doc/gc/finalization.md", "/usr/share/doc/sudo/README.md"]) sliced("english-prose", path, file(path), [600, 3_000, 12_000, 60_000], 3);
	for (const page of ["/usr/share/man/man1/bash.1.gz", "/usr/share/man/man7/signal.7.gz", "/usr/share/man/man1/git.1.gz", "/usr/share/man/man5/proc.5.gz"])
		sliced("english-prose", `man ${page}`, man(page), [400, 2_500, 10_000, 45_000, 160_000], 3);
	sliced("english-prose", "generated essay", generatedProse("essay", 120), [300, 1_500, 8_000], 3);
	sliced("english-prose", "generated typographic essay", typographic(generatedProse("typo", 120), "typo"), [300, 1_500, 8_000], 3);

	// --- Markdown with tables, lists and code fences.
	for (const path of ["README.md", ...lsFiles("tests/*/fixtures/README.md")]) sliced("markdown", path, file(path), [800, 4_000, 15_000], 2);
	for (const path of ["/usr/share/doc/gc/gcinterface.md", "/usr/share/doc/pkgconf/README.md", "/usr/share/doc/flex/README.md", "/usr/share/doc/gc/porting.md"])
		sliced("markdown", path, file(path), [600, 3_000, 12_000], 2);
	for (let i = 0; i < 4; i++) add("markdown", `generated markdown ${i}`, generatedMarkdown(`md${i}`, [6, 20, 60, 200][i] as number));

	// --- to-markdown output.
	const docCache = join(scratch, "doc-cache");
	const doc = (path: string, extra: string[] = []) =>
		run(["bun", "skills/to-markdown/scripts/to-markdown.ts", path, "--budget", "400000", "--ocr", "off", ...extra], { env: { TO_MARKDOWN_CACHE_DIR: docCache } });
	for (const name of readdirSync(join(REPO, "tests/to-markdown/fixtures")).sort()) {
		if (/\.(txt|md|wav|png)$/.test(name)) continue;
		const kind = /\.(xlsx|xls|ods)$/.test(name) ? "doc-markdown-sheet" : "doc-markdown";
		sliced(kind, `to-markdown ${name}`, doc(join("tests/to-markdown/fixtures", name)), [300, 1_500, 6_000, 30_000], kind === "doc-markdown" ? 2 : 4);
	}
	for (const [path, part] of [
		["/usr/share/doc/glm/manual.pdf", "1-40"],
		["/usr/share/doc/speex/manual.pdf", "1-30"],
		["/usr/share/doc/wavpack/WavPack5FileFormat.pdf", "1-20"],
		["/usr/share/doc/wavpack/WavPack5LibraryDoc.pdf", "1-20"],
		["/usr/share/doc/bash/bashref.html", undefined],
		["/usr/share/doc/readline/readline.html", undefined],
		["/usr/share/doc/zstd/zstd_manual.html", undefined],
	] as const)
		sliced("doc-markdown", `to-markdown ${path}`, existsSync(path) ? doc(path, part ? ["--part", part] : []) : undefined, [500, 2_500, 10_000, 40_000, 150_000], 4);
	const sheet = join(scratch, "ledger.csv");
	writeFileSync(sheet, generatedCsv("sheet", 400, ","));

	// --- Source code.
	const code = (lang: string, paths: string[], sizes = [250, 1_500, 6_000, 25_000, 100_000], per = 3) => {
		for (const path of paths) sliced(`code-${lang}`, path, file(path), sizes, per);
	};
	code("ts", ["lib/zip.ts", "skills/code-symbol-search/scripts/lib/outline.ts", "skills/to-markdown/scripts/to-markdown.ts", "tests/schema-peek/schema-peek.test.ts", "setup.ts"]);
	code("js", ["/usr/share/texi2any/js/info.js", "/usr/share/doc/datrie/html/jquery.js", "/usr/lib/zig/docs/main.js", "/usr/share/doc/fish/_static/english-stemmer.js"]);
	code("python", ["/usr/lib/python3.14/json/decoder.py", "/usr/lib/python3.14/argparse.py", "/usr/lib/python3.14/subprocess.py", "/usr/lib/python3.14/dataclasses.py"]);
	code("c", ["/usr/include/stdio.h", "/usr/lib/go/src/runtime/cgo/gcc_linux_amd64.c", "/usr/include/stdlib.h", "/usr/include/sqlite3.h", ...walk("/usr/lib/go/src/runtime/cgo", (p) => p.endsWith(".c"), 3)]);
	code("cpp", ["/usr/include/c++/16/bits/stl_vector.h", "/usr/include/c++/16/bits/shared_ptr_base.h", "/usr/include/c++/16/optional", "/usr/include/lua.hpp"]);
	code("go", ["/usr/lib/go/src/sort/sort.go", "/usr/lib/go/src/net/http/server.go", "/usr/lib/go/src/strings/builder.go", "/usr/lib/go/src/encoding/json/decode.go"]);
	code("rust", walk("/usr/share", (p) => p.endsWith(".rs"), 6), [250, 1_500, 6_000], 2);
	add("code-rust", "generated rust", generatedRust("rust", 1));
	add("code-rust", "generated rust large", generatedRust("rust-large", 8));
	code("zig", ["/usr/lib/zig/std/mem.zig", "/usr/lib/zig/std/array_list.zig", "/usr/lib/zig/std/base64.zig", "/usr/lib/zig/std/fmt.zig"]);
	for (const [i, n] of [1, 2, 4, 8, 24, 60].entries()) add("code-csharp", `generated csharp ${n}`, generatedCSharp(`cs${i}`, n));
	code("java", ["/usr/share/bison/skeletons/lalr1.java", "/usr/share/doc/source-highlight/SimpleClass.java"], [250, 1_500, 6_000, 25_000], 3);
	for (const [i, n] of [1, 4, 12, 40].entries()) add("code-java", `generated java ${n}`, generatedJava(`java${i}`, n));
	code("shell", ["/usr/bin/xdg-open", "/usr/bin/ldd", "/usr/bin/zgrep", "/usr/bin/gettext.sh", "/usr/bin/makepkg"]);
	for (const [i, n] of [1, 2, 4, 12, 40, 100].entries()) add("code-sql", `generated sql ${n}`, generatedSql(`sql${i}`, n));
	code("sql", ["/usr/share/licenses/java-openjdk/java.sql"], [250, 1_500], 2);
	code("html", ["/usr/share/doc/bash/bashref.html", "/usr/share/doc/zstd/zstd_manual.html", "/usr/share/doc/readline/history.html", "/usr/share/doc/Linux-PAM/adg-interface-by-app-expected.html"]);
	code("css", ["/usr/share/lv2specgen/style.css", "/usr/share/doc/ffmpeg/style.min.css", "/usr/share/doc/phodav-3.0/solarized-dark.css", "/usr/share/doc/source-highlight/default.css", "/usr/share/doc/ffmpeg/bootstrap.min.css"], [250, 1_500, 6_000, 25_000], 2);

	// --- code-symbol-search output in each mode.
	const css = (args: string[]) => run(["bun", "skills/code-symbol-search/scripts/code-symbol-search.ts", ...args, "-o", "40000"]);
	for (const [label, args] of [
		["outline lib", ["lib"]],
		["outline skills", ["skills"]],
		["outline outline.ts", ["skills/code-symbol-search/scripts/lib/outline.ts"]],
		["outline outline.ts --docs -p", ["skills/code-symbol-search/scripts/lib/outline.ts", "--docs", "-p"]],
		["outline python json", ["/usr/lib/python3.14/json"]],
		["outline go sort", ["/usr/lib/go/src/sort"]],
		["outline zig mem.zig", ["/usr/lib/zig/std/mem.zig"]],
		["outline stl_vector.h", ["/usr/include/c++/16/bits/stl_vector.h"]],
		["outline argparse.py -p", ["/usr/lib/python3.14/argparse.py", "-p"]],
		["-m token", [".", "-m", "token"]],
		["-m estimate|budget", ["skills", "-m", "estimate|budget"]],
		["-m Parse go json", ["/usr/lib/go/src/encoding/json", "-m", "^Unmarshal|decode"]],
		["-s estimateTokens", ["lib/tokens.ts", "-s", "estimateTokens"]],
		["-s tokenCounter", ["lib", "-s", "tokenCounter"]],
		["-s ArgumentParser", ["/usr/lib/python3.14/argparse.py", "-s", "ArgumentParser"]],
		["-s Sort", ["/usr/lib/go/src/sort/sort.go", "-s", "Sort"]],
		["-l 30 tokens.ts", ["lib/tokens.ts", "-l", "30"]],
	] as const)
		sliced("code-symbol-search", label, css([...args]), [300, 2_000, 10_000, 60_000], 2);

	// --- schema-peek output in each mode.
	const sp = (args: string[], stdin?: string) => run(["bun", "skills/schema-peek/scripts/schema-peek.ts", ...args, "-o", "40000"], { stdin });
	const b64 = (path: string) => {
		const text = file(path);
		return text === undefined ? undefined : Buffer.from(text.replace(/\s+/g, ""), "base64").toString("utf8");
	};
	const db = join(scratch, "shop.sqlite");
	makeSqlite(db);
	writeFileSync(join(scratch, "records.json"), generatedJson("records", 200, "mixed", true));
	writeFileSync(join(scratch, "events.jsonl"), generatedJsonl("events", 200));
	for (const [label, args, stdin] of [
		["package.json", ["package.json"]],
		["tsconfig.json", ["tsconfig.json"]],
		["bun.lock", ["bun.lock", "--as", "json"]],
		["tables.xlsx", ["tests/to-markdown/fixtures/tables.xlsx"]],
		["petstore.yaml", ["-", "petstore.yaml"], b64("tests/schema-peek/fixtures/upstream/petstore.yaml.b64")],
		["described-schema.graphql", ["tests/schema-peek/fixtures/generated/described-schema.graphql"]],
		["service.proto", ["tests/schema-peek/fixtures/generated/service.proto"]],
		["ledger.csv", [sheet]],
		["records.json", [join(scratch, "records.json")]],
		["events.jsonl", [join(scratch, "events.jsonl")]],
		["cmake presets schema.yaml", ["/usr/share/cmake/Help/manual/presets/schema.yaml"]],
		["freedesktop mime xml", ["/usr/share/mime/packages/freedesktop.org.xml"]],
		["sqlite tables", [db]],
		["sqlite -s orders", [db, "-s", "orders"]],
		["sqlite --names hash", [db, "--names", "hash"]],
	] as [string, string[], string?][])
		sliced("schema-peek", label, sp(args, stdin), [300, 2_000, 10_000, 60_000], 2);

	// --- binary-peek output in each mode; hex dumps are their own kind.
	const bp = (path: string, args: string[]) => (existsSync(path) ? run(["bun", "skills/binary-peek/scripts/binary-peek.ts", path, ...args, "-o", "60000"]) : undefined);
	const dll = "/usr/share/dotnet/shared/Microsoft.NETCore.App/11.0.1/Microsoft.CSharp.dll";
	const wasm = join(REPO, "node_modules/web-tree-sitter/web-tree-sitter.wasm");
	for (const [path, views] of [
		["/usr/bin/bash", [[], ["--segments"], ["--symbols"], ["--imports"], ["--exports"], ["--strings"], ["--strings", "-m", "error"]]],
		["/usr/lib/libz.so.1", [[], ["--exports"], ["--symbols"]]],
		["/usr/lib/libboost_python314.a", [[], ["--symbols"]]],
		[dll, [[], ["--imports"], ["--strings"]]],
		[wasm, [[], ["--imports"], ["--exports"]]],
	] as [string, string[][]][])
		for (const view of views) sliced("binary-peek", `${path.split("/").pop()} ${view.join(" ") || "head"}`, bp(path, view), [300, 2_000, 10_000, 60_000], 2);
	for (const [path, offsets] of [
		["/usr/bin/bash", ["0", "0x1000", "0x40000", "0x100000"]],
		[dll, ["0", "0x2000"]],
		[wasm, ["0", "0x8000"]],
		["/usr/lib/libz.so.1", ["0x3000"]],
	] as [string, string[]][]) {
		const parts = offsets.map((o, i) => bp(path, ["--hex", `${o}:${[64, 512, 4096, 4096][i % 4]}`]));
		for (const [i, part] of parts.entries()) add("hex-dump", `${path.split("/").pop()} --hex ${offsets[i]}`, part);
	}

	// --- Structured data.
	sliced("json-pretty", "package.json", file("package.json"), [400, 2_000], 2);
	sliced("json-pretty", "tsconfig.json", file("tsconfig.json"), [400, 2_000], 1);
	sliced("json-pretty", "bun.lock", file("bun.lock"), [300, 2_000, 10_000, 40_000], 4);
	for (const [i, n] of [5, 40, 150, 400].entries()) {
		add("json-pretty", `generated numeric pretty ${n}`, generatedJson(`jn${i}`, n, "numeric", true));
		add("json-pretty", `generated string pretty ${n}`, generatedJson(`js${i}`, n, "string", true));
		add("json-compact", `generated numeric compact ${n}`, generatedJson(`jcn${i}`, n, "numeric", false));
		add("json-compact", `generated string compact ${n}`, generatedJson(`jcs${i}`, n, "string", false));
		add("json-compact", `generated mixed compact ${n}`, generatedJson(`jcm${i}`, n, "mixed", false));
	}
	for (const path of walk(join(REPO, "node_modules"), (p) => p.endsWith("/package.json"), 6)) add("json-compact", `${path.slice(REPO.length + 1)} compact`, JSON.stringify(JSON.parse(file(path) ?? "{}")));
	for (const [i, n] of [4, 12, 30, 120, 350].entries()) add("jsonl", `generated events ${n}`, generatedJsonl(`jl${i}`, n));
	for (const path of ["/usr/share/cmake/Help/manual/presets/schema.yaml", "/usr/share/containers/registries.d/default.yaml", "/usr/share/perl5/core_perl/CPAN/Kwalify/distroprefs.yml", "/usr/share/wireguard-tools/examples/external-tests/haskell/package.yaml"])
		sliced("yaml", path, file(path), [300, 1_500, 6_000, 25_000], 2);
	for (const [i, n] of [3, 25, 150].entries()) add("yaml", `generated config ${n}`, generatedYaml(`y${i}`, n));
	for (const path of walk("/usr/share", (p) => p.endsWith(".toml"), 4)) add("toml", path, file(path));
	for (const [i, n] of [2, 10, 40, 160].entries()) add("toml", `generated toml ${n}`, generatedToml(`t${i}`, n));
	for (const path of ["/usr/share/mime/packages/freedesktop.org.xml", "/usr/share/xml/iso-codes/iso_639-3.xml", "/usr/share/dbus-1/interfaces/org.freedesktop.portal.FileChooser.xml"]) sliced("xml", path, file(path), [300, 2_000, 10_000, 50_000], 3);
	for (const path of walk("/usr/share/xml", (p) => p.endsWith(".xml") && statSync(p).size > 2_000, 3)) sliced("xml", path, file(path), [1_000, 8_000], 1);
	for (const [i, n] of [5, 15, 40, 120, 300, 800].entries()) add("csv", `generated ledger ${n}`, generatedCsv(`csv${i}`, n, ","));
	sliced("csv", "doc fixture tables csv", file("tests/schema-peek/fixtures/generated/ragged.csv"), [400], 1);
	for (const [i, n] of [5, 15, 40, 120, 300, 800].entries()) add("tsv", `generated ledger tsv ${n}`, generatedCsv(`tsv${i}`, n, "\t"));
	for (const path of ["/usr/share/zoneinfo/zone1970.tab", "/usr/share/zoneinfo/iso3166.tab"]) sliced("tsv", path, file(path)?.replace(/^#.*\n/gm, ""), [400, 3_000, 12_000], 2);

	// --- Logs, stack traces, git.
	for (const [i, n] of [5, 40, 150, 450].entries()) {
		add("logs", `generated syslog ${n}`, generatedLog(`log${i}`, n, "syslog"));
		add("logs", `generated access ${n}`, generatedLog(`acc${i}`, n, "access"));
		add("logs", `generated app ${n}`, generatedLog(`app${i}`, n, "app"));
	}
	for (const [i, style] of ["python", "node", "java", "go", "rust", "dotnet", "python", "node", "java", "go"].entries())
		add("stack-traces", `generated ${style} trace ${i}`, generatedTrace(`tr${i}`, style, [1, 2, 4, 8, 2, 3, 12, 20, 6, 10][i] as number));
	const gitText = (args: string[]) => (run(["git", ...args]) ?? "").replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "dev@example.com");
	sliced("git", "git log --stat", gitText(["log", "--format=commit %H%nDate:   %ad%n%n    %s%n%n%w(0,4,4)%b", "--stat", "-80"]), [500, 3_000, 12_000, 50_000], 4);
	sliced("git", "git log --oneline", gitText(["log", "--oneline", "-400"]), [300, 2_000, 12_000], 3);
	for (const rev of ["HEAD~1", "HEAD~3", "HEAD~6", "HEAD~10", "HEAD~20"]) sliced("git", `git show ${rev}`, gitText(["show", "--format=%s%n", rev]), [500, 4_000, 20_000, 80_000], 2);
	add("git", "git status", gitText(["status"]));
	add("git", "git status --short -uall", gitText(["status", "--short"]));
	sliced("git", "git ls-files", gitText(["ls-files"]), [400, 3_000], 1);

	// --- Identifiers.
	const usrPaths = walk("/usr/include", () => true, 3_000).join("\n");
	sliced("paths-urls", "paths under /usr/include", usrPaths, [300, 2_000, 10_000, 50_000], 3);
	sliced("paths-urls", "repo files", lsFiles("*").join("\n"), [300, 2_000, 8_000], 2);
	const urls = [...new Set((file("/usr/share/doc/bash/bashref.html") ?? "").match(/https?:\/\/[^"'<> ]+/g) ?? [])];
	add("paths-urls", "urls generated", generatedUrls("urls", 400) + urls.join("\n"));
	add("paths-urls", "urls generated small", generatedUrls("urls-s", 15));
	for (const [i, n] of [4, 40, 400].entries()) {
		add("ids-hashes", `uuids ${n}`, generatedIds(`u${i}`, n, "uuid"));
		add("ids-hashes", `sha ${n}`, generatedIds(`h${i}`, n, "sha"));
		add("ids-hashes", `base64 ${n}`, generatedIds(`b${i}`, n, "base64"));
	}
	const bin = existsSync("/usr/bin/bash") ? readFileSync("/usr/bin/bash").subarray(0x2000, 0x2000 + 60_000).toString("base64").replace(/(.{76})/g, "$1\n") : undefined;
	sliced("ids-hashes", "base64 of bash bytes", bin, [300, 3_000, 20_000], 3);
	for (const [i, n] of [4, 10, 30, 100, 300, 1_000].entries()) add("number-tables", `generated table ${n}`, generatedNumbers(`n${i}`, n));

	// --- Transcripts like youtube-transcript prints.
	for (const [i, n] of [8, 25, 60, 200, 500, 2_000].entries()) add("transcripts", `generated transcript ${n}`, generatedTranscript(`yt${i}`, n));

	// --- Whitespace-heavy, emoji.
	add("whitespace", "deeply indented ts", deepIndent(file("lib/tokens.ts") ?? "", "    ", 6));
	add("whitespace", "deeply indented python tabs", deepIndent((file("/usr/lib/python3.14/json/decoder.py") ?? "").slice(0, 6_000), "\t", 5));
	add("whitespace", "aligned columns", generatedAligned("al", 200));
	add("whitespace", "aligned columns small", generatedAligned("al2", 12));
	add("whitespace", "blank-line heavy", (file("skills/git/SKILL.md") ?? "").replace(/\n/g, "\n\n\n  \n"));
	add("whitespace", "box drawing tree", boxTree(lsFiles("skills/*")));
	add("whitespace", "box drawing tree small", boxTree(lsFiles("tests/lib/*")));
	add("whitespace", "box drawing tree system", boxTree(walk("/usr/lib/python3.14/json", () => true, 40).map((p) => p.slice(1))));
	for (const [i, n] of [4, 25, 150].entries()) add("whitespace", `box table ${n}`, boxTable(`bt${i}`, n));
	add("whitespace", "trailing spaces", generatedProse("ws", 30).replace(/\n/g, "        \n\t\t\n"));
	for (const [i, n] of [3, 8, 20, 60, 150, 500].entries()) add("emoji", `generated emoji ${n}`, generatedEmoji(`e${i}`, n));

	// --- Non-Latin text, by script, from translated manual pages plus generated Greek.
	const lang = (kind: string, dirs: string[]) => {
		for (const dir of dirs) {
			const pages = walk(dir, (p) => p.endsWith(".gz"), 400);
			const big = pages.map((p) => ({ p, size: statSync(p).size })).sort((a, b) => b.size - a.size || (a.p < b.p ? -1 : 1));
			for (const { p } of [big[0], big[3], big[10], big[30]].filter(Boolean) as { p: string }[]) sliced(kind, `man ${p}`, man(p), DENSE_SIZES, 3);
		}
	};
	lang("chinese", ["/usr/share/man/zh_CN", "/usr/share/man/zh_TW"]);
	lang("japanese", ["/usr/share/man/ja"]);
	lang("korean", ["/usr/share/man/ko"]);
	lang("cyrillic", ["/usr/share/man/ru", "/usr/share/man/uk"]);
	lang("arabic", ["/usr/share/man/ar"]);
	lang("accented-latin", ["/usr/share/man/de", "/usr/share/man/fr", "/usr/share/man/pt_BR"]);
	for (const [i, n] of [1, 2, 4, 10, 25, 60].entries()) add("greek", `generated greek ${n}`, generatedGreek(`el${i}`, n));

	rmSync(scratch, { recursive: true, force: true });
	return { samples, skipped };
}

// ---------------------------------------------------------------- generators

/**
 * Every word of the tracked skill files, repeats kept, so generated text has real English word frequencies.
 * A short list of common words would be too cheap: the tokenizer spends one token on each of them.
 */
const WORDS = (() => {
	const files = Bun.spawnSync(["git", "ls-files", "skills/*/SKILL.md"], { cwd: REPO }).stdout.toString().split("\n").filter(Boolean).sort();
	const words = files.flatMap((path) => readFileSync(join(REPO, path), "utf8").replace(/^---[\s\S]*?\n---\n/, "").match(/[A-Za-z]+(?:'[a-z]+)?/g) ?? []);
	return words.length ? words : ["the", "file", "token", "budget"];
})();
function generatedProse(seed: string, paragraphs: number): string {
	const r = rng(seed);
	const out: string[] = [];
	for (let p = 0; p < paragraphs; p++) {
		const sentences: string[] = [];
		for (let s = int(r, 2, 6); s > 0; s--) {
			const words = Array.from({ length: int(r, 6, 22) }, () => pick(r, WORDS));
			if (r() < 0.2) words.splice(int(r, 1, words.length - 1), 0, String(int(r, 2, 2_000)));
			const sentence = words.join(" ");
			sentences.push(`${sentence[0]?.toUpperCase()}${sentence.slice(1)}${r() < 0.15 ? "," : ""}${pick(r, [".", ".", ".", "?", ";", ":"]).replace(/[;:]/, ".")}`);
		}
		out.push(sentences.join(" "));
	}
	return out.join("\n\n");
}
function generatedMarkdown(seed: string, blocks: number): string {
	const r = rng(seed);
	const out = [`# ${generatedProse(`${seed}t`, 1).split(".")[0]}`];
	for (let b = 0; b < blocks; b++) {
		const k = b % 5;
		if (k === 0) out.push(`## Section ${b + 1}: ${pick(r, WORDS)} ${pick(r, WORDS)}`);
		if (k === 1) out.push(generatedProse(`${seed}${b}`, 1));
		if (k === 2)
			out.push(
				Array.from({ length: int(r, 3, 7) }, (_, i) => `${r() < 0.5 ? "-" : `${i + 1}.`} **${pick(r, WORDS)}**: ${Array.from({ length: int(r, 4, 12) }, () => pick(r, WORDS)).join(" ")}`).join("\n"),
			);
		if (k === 3) {
			const cols = int(r, 3, 5);
			const rows = [Array.from({ length: cols }, () => pick(r, WORDS)), Array.from({ length: cols }, () => "---")];
			for (let i = int(r, 3, 9); i > 0; i--) rows.push(Array.from({ length: cols }, (_, c) => (c === 0 ? `\`${pick(r, WORDS)}\`` : r() < 0.5 ? String(int(r, 0, 99_999)) : pick(r, WORDS))));
			out.push(rows.map((row) => `| ${row.join(" | ")} |`).join("\n"));
		}
		if (k === 4) out.push(`\`\`\`${pick(r, ["bash", "ts", "json"])}\n${pick(r, ["bun run check", "const total = items.reduce((a, b) => a + b.size, 0);", '{ "name": "demo", "version": "1.2.3" }', "git log --oneline -5\nbun test tests/lib"])}\n\`\`\``);
	}
	return out.join("\n\n");
}
function generatedJson(seed: string, n: number, flavor: "numeric" | "string" | "mixed", pretty: boolean): string {
	const r = rng(seed);
	const rows = Array.from({ length: n }, (_, i) => {
		if (flavor === "numeric") return { id: i, x: Number((r() * 1000 - 500).toFixed(4)), y: Number((r() * 1e6).toFixed(2)), n: int(r, 0, 1e9), v: [int(r, 0, 255), int(r, 0, 255), int(r, 0, 255)], t: 1_700_000_000 + int(r, 0, 9e7) };
		if (flavor === "string") return { name: `${pick(r, WORDS)}-${pick(r, WORDS)}`, title: Array.from({ length: int(r, 3, 9) }, () => pick(r, WORDS)).join(" "), tags: [pick(r, WORDS), pick(r, WORDS)], path: `src/${pick(r, WORDS)}/${pick(r, WORDS)}.ts`, status: pick(r, ["active", "archived", "draft"]) };
		return { id: `${seed}-${i}`, ok: r() < 0.5, score: Number((r() * 100).toFixed(2)), at: `2026-${pad(int(r, 1, 12))}-${pad(int(r, 1, 28))}T${pad(int(r, 0, 23))}:${pad(int(r, 0, 59))}:00Z`, note: r() < 0.3 ? null : Array.from({ length: int(r, 2, 6) }, () => pick(r, WORDS)).join(" ") };
	});
	return JSON.stringify({ count: n, items: rows }, null, pretty ? pick(r, [2, 4, "\t"]) : undefined);
}
function generatedJsonl(seed: string, n: number): string {
	const r = rng(seed);
	return Array.from({ length: n }, (_, i) =>
		JSON.stringify({ ts: `2026-11-${pad(int(r, 1, 30))}T${pad(int(r, 0, 23))}:${pad(int(r, 0, 59))}:${pad(int(r, 0, 59))}.${pad(int(r, 0, 999), 3)}Z`, level: pick(r, ["info", "warn", "error", "debug"]), msg: Array.from({ length: int(r, 3, 10) }, () => pick(r, WORDS)).join(" "), req: i, ms: Number((r() * 900).toFixed(1)), route: `/api/${pick(r, WORDS)}/${int(r, 1, 9999)}` }),
	).join("\n");
}
function generatedYaml(seed: string, n: number): string {
	const r = rng(seed);
	const out = ["version: 3", "services:"];
	for (let i = 0; i < n; i++) {
		out.push(`  ${pick(r, WORDS)}-${i}:`, `    image: registry.example.com/${pick(r, WORDS)}:${int(r, 1, 20)}.${int(r, 0, 9)}`, "    ports:", `      - "${int(r, 1000, 9999)}:${int(r, 80, 9000)}"`, "    environment:");
		for (let k = int(r, 1, 4); k > 0; k--) out.push(`      ${pick(r, WORDS).toUpperCase()}_${pick(r, WORDS).toUpperCase()}: ${r() < 0.5 ? int(r, 0, 65535) : `"${pick(r, WORDS)}"`}`);
		if (r() < 0.5) out.push(`    # ${Array.from({ length: int(r, 3, 9) }, () => pick(r, WORDS)).join(" ")}`);
		out.push(`    restart: ${pick(r, ["always", "unless-stopped", "no"])}`);
	}
	return out.join("\n");
}
function generatedToml(seed: string, n: number): string {
	const r = rng(seed);
	const out = ['[package]', `name = "${pick(r, WORDS)}-${pick(r, WORDS)}"`, 'version = "0.4.1"', 'edition = "2024"', "", "[dependencies]"];
	for (let i = 0; i < n; i++) {
		if (r() < 0.6) out.push(`${pick(r, WORDS)}-${pick(r, WORDS)} = "${int(r, 0, 3)}.${int(r, 0, 40)}.${int(r, 0, 20)}"`);
		else out.push(`${pick(r, WORDS)} = { version = "${int(r, 0, 3)}.${int(r, 0, 40)}", features = ["${pick(r, WORDS)}", "${pick(r, WORDS)}"], optional = ${r() < 0.5} }`);
		if (r() < 0.1) out.push("", `[profile.${pick(r, WORDS)}]`, `opt-level = ${int(r, 0, 3)}`, `lto = ${r() < 0.5}`, "");
	}
	return out.join("\n");
}
function generatedCsv(seed: string, n: number, sep: string): string {
	const r = rng(seed);
	const out = [["date", "account", "payee", "amount", "balance", "category", "memo"].join(sep)];
	let balance = 5_000;
	for (let i = 0; i < n; i++) {
		const amount = Number((r() * 900 - 600).toFixed(2));
		balance += amount;
		out.push([`2026-${pad(int(r, 1, 12))}-${pad(int(r, 1, 28))}`, `ACC-${int(r, 1000, 9999)}`, `${pick(r, WORDS)} ${pick(r, WORDS)}`, amount.toFixed(2), balance.toFixed(2), pick(r, WORDS), r() < 0.5 ? "" : `"${pick(r, WORDS)} ${pick(r, WORDS)} ${int(r, 1, 99)}"`].join(sep));
	}
	return out.join("\n");
}
function generatedLog(seed: string, n: number, style: "syslog" | "access" | "app"): string {
	const r = rng(seed);
	const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
	return Array.from({ length: n }, () => {
		const words = Array.from({ length: int(r, 3, 11) }, () => pick(r, WORDS)).join(" ");
		if (style === "syslog") return `${pick(r, months)} ${pad(int(r, 1, 28))} ${pad(int(r, 0, 23))}:${pad(int(r, 0, 59))}:${pad(int(r, 0, 59))} host-${int(r, 1, 9)} ${pick(r, ["systemd", "kernel", "sshd", "NetworkManager", "dbus-daemon"])}[${int(r, 1, 65535)}]: ${words}`;
		if (style === "access") return `10.${int(r, 0, 255)}.${int(r, 0, 255)}.${int(r, 1, 254)} - - [${pad(int(r, 1, 28))}/${pick(r, months)}/2026:${pad(int(r, 0, 23))}:${pad(int(r, 0, 59))}:${pad(int(r, 0, 59))} +0000] "${pick(r, ["GET", "POST", "PUT"])} /${pick(r, WORDS)}/${int(r, 1, 99999)}?q=${pick(r, WORDS)} HTTP/1.1" ${pick(r, [200, 200, 304, 404, 500])} ${int(r, 0, 99999)} "-" "Mozilla/5.0 (X11; Linux x86_64)"`;
		return `2026-12-${pad(int(r, 1, 28))} ${pad(int(r, 0, 23))}:${pad(int(r, 0, 59))}:${pad(int(r, 0, 59))}.${pad(int(r, 0, 999), 3)} ${pick(r, ["INFO ", "WARN ", "ERROR", "DEBUG"])} [${pick(r, ["main", "worker-1", "worker-2", "http-nio-8080-exec-3"])}] ${pick(r, ["c.e.api.OrderService", "db.pool", "auth.session", "cache"])} - ${words} id=${int(r, 1, 1e6)} took=${int(r, 1, 5000)}ms`;
	}).join("\n");
}
function generatedTrace(seed: string, style: string, depth: number): string {
	const r = rng(seed);
	const name = () => `${pick(r, WORDS)}_${pick(r, WORDS)}`;
	const camel = () => `${pick(r, WORDS)}${(pick(r, WORDS) as string).replace(/^./, (c) => c.toUpperCase())}`;
	const frames = Array.from({ length: depth * 3 }, () => 0);
	if (style === "python")
		return `Traceback (most recent call last):\n${frames.map(() => `  File "/srv/app/${pick(r, WORDS)}/${name()}.py", line ${int(r, 1, 900)}, in ${name()}\n    ${name()} = self.${name()}(${pick(r, WORDS)}, timeout=${int(r, 1, 60)})`).join("\n")}\nKeyError: '${name()}'`;
	if (style === "node")
		return `TypeError: Cannot read properties of undefined (reading '${camel()}')\n${frames.map(() => `    at ${camel()} (/srv/app/src/${pick(r, WORDS)}/${camel()}.ts:${int(r, 1, 900)}:${int(r, 1, 80)})`).join("\n")}\n    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)`;
	if (style === "java")
		return `Exception in thread "main" java.lang.IllegalStateException: ${pick(r, WORDS)} ${pick(r, WORDS)}\n${frames.map(() => `\tat com.example.${pick(r, WORDS)}.${camel().replace(/^./, (c) => c.toUpperCase())}.${camel()}(${camel()}.java:${int(r, 1, 900)})`).join("\n")}\nCaused by: java.io.IOException: ${pick(r, WORDS)}\n\t... ${int(r, 3, 40)} more`;
	if (style === "go")
		return `panic: runtime error: index out of range [${int(r, 1, 9)}] with length ${int(r, 0, 1)}\n\ngoroutine ${int(r, 1, 99)} [running]:\n${frames.map(() => `main.${camel()}(0xc000${int(r, 100000, 999999)}, 0x${int(r, 1, 255).toString(16)})\n\t/home/build/app/${pick(r, WORDS)}.go:${int(r, 1, 900)} +0x${int(r, 16, 4095).toString(16)}`).join("\n")}\nexit status 2`;
	if (style === "rust")
		return `thread 'main' panicked at src/${pick(r, WORDS)}.rs:${int(r, 1, 900)}:${int(r, 1, 80)}:\ncalled \`Option::unwrap()\` on a \`None\` value\nstack backtrace:\n${frames.map((_, i) => `  ${String(i).padStart(2)}: ${pick(r, WORDS)}::${name()}::${name()}\n             at ./src/${pick(r, WORDS)}.rs:${int(r, 1, 900)}:${int(r, 1, 80)}`).join("\n")}`;
	return `Unhandled exception. System.InvalidOperationException: ${pick(r, WORDS)} ${pick(r, WORDS)}\n${frames.map(() => `   at Example.${camel().replace(/^./, (c) => c.toUpperCase())}.${camel().replace(/^./, (c) => c.toUpperCase())}(String ${pick(r, WORDS)}, Int32 ${pick(r, WORDS)}) in /src/${camel()}.cs:line ${int(r, 1, 900)}`).join("\n")}`;
}
function generatedUrls(seed: string, n: number): string {
	const r = rng(seed);
	return Array.from({ length: n }, () => {
		if (r() < 0.5) return `https://${pick(r, ["docs", "api", "www", "cdn"])}.example.${pick(r, ["com", "org", "dev"])}/${pick(r, WORDS)}/${pick(r, WORDS)}-${int(r, 1, 999)}?${pick(r, WORDS)}=${int(r, 1, 1e6)}&lang=en#${pick(r, WORDS)}`;
		return `${pick(r, ["/usr/lib", "/var/log", "/etc", "./src", "C:\\Users\\Public\\Documents"])}/${pick(r, WORDS)}/${pick(r, WORDS)}_${int(r, 1, 99)}.${pick(r, ["ts", "log", "conf", "json", "so.1"])}`;
	}).join("\n");
}
function generatedIds(seed: string, n: number, flavor: "uuid" | "sha" | "base64"): string {
	const r = rng(seed);
	const hex = (len: number) => Array.from({ length: len }, () => "0123456789abcdef"[Math.floor(r() * 16)]).join("");
	return Array.from({ length: n }, (_, i) => {
		if (flavor === "uuid") return `${hex(8)}-${hex(4)}-4${hex(3)}-${pick(r, ["8", "9", "a", "b"])}${hex(3)}-${hex(12)}`;
		if (flavor === "sha") return `${hex(r() < 0.5 ? 40 : 64)}  ${pick(r, WORDS)}/${pick(r, WORDS)}-${i}.tar.gz`;
		return `${pick(r, WORDS)}: ${Buffer.from(Array.from({ length: int(r, 12, 60) }, () => int(r, 0, 255))).toString("base64")}`;
	}).join("\n");
}
function generatedNumbers(seed: string, n: number): string {
	const r = rng(seed);
	const out = ["   step      loss    accuracy        lr     grad_norm   tokens/s"];
	for (let i = 0; i < n; i++)
		out.push(`${String(i * 50).padStart(7)} ${(r() * 3).toFixed(4).padStart(9)} ${(r() * 100).toFixed(2).padStart(11)} ${(r() * 1e-3).toExponential(2).padStart(9)} ${(r() * 10).toFixed(3).padStart(13)} ${int(r, 1_000, 99_999).toLocaleString("en-US").padStart(10)}`);
	return out.join("\n");
}
function generatedTranscript(seed: string, n: number): string {
	const r = rng(seed);
	let t = 0;
	const segments = Array.from({ length: n }, () => {
		t += r() * 4 + 0.8;
		return { start: t, duration: 3, text: Array.from({ length: int(r, 4, 12) }, () => pick(r, WORDS)).join(" ") };
	});
	return renderMarkdown({ videoId: "dQw4w9WgXcQ", language: "English", languageCode: "en", isGenerated: r() < 0.5, isTranslated: false } as never, segments as never, 30);
}
function deepIndent(text: string, unit: string, depth: number): string {
	return text
		.split("\n")
		.map((line) => (line.trim() ? `${unit.repeat(depth)}${line.replace(/^\t+/, (m) => unit.repeat(m.length * 2))}` : line))
		.join("\n");
}
function generatedAligned(seed: string, n: number): string {
	const r = rng(seed);
	return Array.from({ length: n }, () => `${pick(r, WORDS).padEnd(18)}${pick(r, WORDS).padEnd(14)}${String(int(r, 0, 99999)).padStart(12)}        ${pick(r, ["yes", "no", "-"]).padEnd(8)}${pick(r, WORDS)}`).join("\n");
}
function generatedEmoji(seed: string, n: number): string {
	const r = rng(seed);
	const emoji = ["✅", "❌", "🚀", "🔥", "🎉", "👍", "😀", "🤖", "📦", "⚠️", "🐛", "✨", "👩‍💻", "🇯🇵", "🇺🇸", "❤️", "🧪", "📝", "🔒", "⏱️", "👨‍👩‍👧", "🏳️‍🌈", "🙂", "💡"];
	return Array.from({ length: n }, () => {
		const words = Array.from({ length: int(r, 3, 10) }, () => (r() < 0.3 ? pick(r, emoji) : pick(r, WORDS)));
		return `${r() < 0.5 ? `- ${pick(r, emoji)} ` : ""}${words.join(" ")}${r() < 0.4 ? ` ${pick(r, emoji)}${pick(r, emoji)}` : ""}`;
	}).join("\n");
}
const GREEK = [
	"Η γλώσσα είναι το βασικό εργαλείο της επικοινωνίας και αλλάζει μαζί με την κοινωνία που τη χρησιμοποιεί.",
	"Το σύστημα αποθηκεύει τα αρχεία σε ξεχωριστούς φακέλους, ώστε ο χρήστης να βρίσκει εύκολα ό,τι χρειάζεται.",
	"Πριν από την εγκατάσταση, ελέγξτε ότι ο υπολογιστής έχει αρκετό ελεύθερο χώρο στον δίσκο.",
	"Η Αθήνα είναι η πρωτεύουσα της Ελλάδας και μία από τις αρχαιότερες πόλεις του κόσμου.",
	"Οι μαθητές διάβασαν το κείμενο προσεκτικά και απάντησαν στις ερωτήσεις του καθηγητή.",
	"Αν η εντολή αποτύχει, το πρόγραμμα εμφανίζει ένα μήνυμα σφάλματος με τον κωδικό και την αιτία.",
	"Το καλοκαίρι οι παραλίες γεμίζουν με επισκέπτες από όλη την Ευρώπη.",
	"Κάθε ενότητα του εγχειριδίου εξηγεί μία λειτουργία και δίνει ένα σύντομο παράδειγμα χρήσης.",
	"Η ομάδα συναντήθηκε την Τρίτη για να συζητήσει το χρονοδιάγραμμα και τον προϋπολογισμό του έργου.",
	"Οι ρυθμίσεις αποθηκεύονται αυτόματα και εφαρμόζονται την επόμενη φορά που θα ανοίξετε την εφαρμογή.",
];
function generatedGreek(seed: string, paragraphs: number): string {
	const r = rng(seed);
	return Array.from({ length: paragraphs }, () => Array.from({ length: int(r, 3, 6) }, () => pick(r, GREEK)).join(" ")).join("\n\n");
}
function generatedCSharp(seed: string, classes: number): string {
	const r = rng(seed);
	const out = ["using System;", "using System.Collections.Generic;", "using System.Linq;", "using System.Threading.Tasks;", "", `namespace Example.${pick(r, ["Orders", "Billing", "Inventory"])};`, ""];
	for (let c = 0; c < classes; c++) {
		const name = `${pick(r, ["Order", "Invoice", "Customer", "Shipment", "Report"])}${pick(r, ["Service", "Repository", "Handler", "Validator"])}${c}`;
		out.push(
			"/// <summary>",
			`/// ${Array.from({ length: int(r, 5, 12) }, () => pick(r, WORDS)).join(" ")}.`,
			"/// </summary>",
			`public sealed class ${name}(ILogger<${name}> logger, IDbContextFactory<AppDbContext> factory) : I${name}`,
			"{",
			`    private const int MaxRetries = ${int(r, 2, 9)};`,
			`    private readonly Dictionary<string, decimal> _cache = new(StringComparer.Ordinal);`,
			"",
			`    public async Task<IReadOnlyList<${pick(r, ["OrderDto", "LineItem", "Result<Guid>"])}>> GetAsync(Guid id, CancellationToken ct = default)`,
			"    {",
			"        await using var db = await factory.CreateDbContextAsync(ct);",
			`        var items = await db.${pick(r, ["Orders", "Invoices", "Lines"])}.Where(x => x.OwnerId == id && x.Total > ${int(r, 0, 500)}m).OrderBy(x => x.CreatedAt).ToListAsync(ct);`,
			`        logger.LogInformation("Loaded {Count} items for {Id}", items.Count, id);`,
			`        if (items.Count == 0) throw new InvalidOperationException($"No ${pick(r, WORDS)} for {id}");`,
			"        return items.Select(x => x.ToDto()).ToList();",
			"    }",
			"",
			`    public bool TryGet(string key, out decimal value) => _cache.TryGetValue(key, out value);`,
			"}",
			"",
		);
	}
	return out.join("\n");
}
function generatedJava(seed: string, classes: number): string {
	const r = rng(seed);
	const out = [`package com.example.${pick(r, WORDS)};`, "", "import java.util.*;", "import java.util.stream.Collectors;", ""];
	for (let c = 0; c < classes; c++) {
		const name = `${pick(r, ["Account", "Ledger", "Parser", "Cache"])}${pick(r, ["Manager", "Factory", "Impl"])}${c}`;
		out.push(
			"/**",
			` * ${Array.from({ length: int(r, 5, 14) }, () => pick(r, WORDS)).join(" ")}.`,
			" */",
			`public class ${name} implements Comparable<${name}> {`,
			`    private static final long SERIAL = ${int(r, 1, 1e9)}L;`,
			"    private final Map<String, List<Integer>> index = new HashMap<>();",
			"",
			"    @Override",
			`    public int compareTo(${name} other) {`,
			"        return Integer.compare(this.index.size(), other.index.size());",
			"    }",
			"",
			"    public List<String> keys(int limit) {",
			"        return index.keySet().stream().sorted().limit(limit).collect(Collectors.toList());",
			"    }",
			"}",
			"",
		);
	}
	return out.join("\n");
}
function generatedRust(seed: string, items: number): string {
	const r = rng(seed);
	const out = ["use std::collections::HashMap;", "use std::fmt;", ""];
	for (let i = 0; i < items; i++) {
		const name = `${pick(r, ["Token", "Span", "Node", "Entry"])}${i}`;
		out.push(
			`/// ${Array.from({ length: int(r, 5, 12) }, () => pick(r, WORDS)).join(" ")}.`,
			"#[derive(Debug, Clone, PartialEq)]",
			`pub struct ${name}<'a> {`,
			"    pub text: &'a str,",
			"    pub start: usize,",
			`    pub tags: HashMap<String, Vec<u${pick(r, [8, 16, 32, 64])}>>,`,
			"}",
			"",
			`impl<'a> ${name}<'a> {`,
			"    pub fn new(text: &'a str, start: usize) -> Self {",
			"        Self { text, start, tags: HashMap::new() }",
			"    }",
			"",
			"    pub fn end(&self) -> Option<usize> {",
			`        self.start.checked_add(self.text.len()).filter(|&e| e <= ${int(r, 100, 1 << 20)})`,
			"    }",
			"}",
			"",
			`impl fmt::Display for ${name}<'_> {`,
			"    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {",
			'        write!(f, "{}@{}", self.text, self.start)',
			"    }",
			"}",
			"",
		);
	}
	return out.join("\n");
}
function generatedSql(seed: string, tables: number): string {
	const r = rng(seed);
	const out: string[] = [];
	for (let t = 0; t < tables; t++) {
		const table = `${pick(r, WORDS)}_${pick(r, ["orders", "items", "events", "users"])}${t}`;
		out.push(
			`CREATE TABLE IF NOT EXISTS ${table} (`,
			"    id          BIGSERIAL PRIMARY KEY,",
			`    owner_id    BIGINT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,`,
			`    status      VARCHAR(${int(r, 8, 64)}) NOT NULL DEFAULT '${pick(r, ["new", "open", "done"])}',`,
			`    amount      NUMERIC(12, 2) CHECK (amount >= 0),`,
			"    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()",
			");",
			`CREATE INDEX idx_${table}_owner ON ${table} (owner_id, created_at DESC);`,
			"",
			`-- ${Array.from({ length: int(r, 4, 10) }, () => pick(r, WORDS)).join(" ")}`,
			`SELECT o.id, o.status, SUM(o.amount) AS total, COUNT(*) FILTER (WHERE o.status = 'done') AS done`,
			`FROM ${table} o JOIN owners w ON w.id = o.owner_id`,
			`WHERE o.created_at >= DATE '2026-${pad(int(r, 1, 12))}-01' AND w.region IN ('eu', 'us')`,
			"GROUP BY o.id, o.status",
			`HAVING SUM(o.amount) > ${int(r, 10, 10_000)}`,
			"ORDER BY total DESC LIMIT 50;",
			"",
			`INSERT INTO ${table} (owner_id, status, amount) VALUES (${int(r, 1, 999)}, 'new', ${(r() * 999).toFixed(2)}), (${int(r, 1, 999)}, 'open', ${(r() * 999).toFixed(2)});`,
			"",
		);
	}
	return out.join("\n");
}
function makeSqlite(path: string): void {
	const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
	const db = new Database(path);
	db.run("CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE, created_at TEXT DEFAULT CURRENT_TIMESTAMP)");
	db.run("CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), total NUMERIC(10,2) NOT NULL, status TEXT CHECK (status IN ('new','paid','shipped')), placed_at TEXT)");
	db.run("CREATE INDEX orders_customer ON orders(customer_id, placed_at)");
	db.run("CREATE TABLE order_lines (order_id INTEGER REFERENCES orders(id), line_no INTEGER, sku TEXT, qty INTEGER, price REAL, PRIMARY KEY (order_id, line_no))");
	db.run("CREATE TABLE products (sku TEXT PRIMARY KEY, title TEXT, weight_g INTEGER, active INTEGER DEFAULT 1)");
	db.run("CREATE VIEW order_totals AS SELECT customer_id, SUM(total) AS spent FROM orders GROUP BY customer_id");
	db.close();
}
function boxTree(paths: string[]): string {
	const out: string[] = [];
	let last = "";
	for (const path of paths.slice(0, 400)) {
		const parts = path.split("/");
		const dir = parts.slice(0, -1).join("/");
		if (dir !== last) out.push(`${"│   ".repeat(Math.max(0, parts.length - 2))}├── ${parts.at(-2)}/`);
		last = dir;
		out.push(`${"│   ".repeat(parts.length - 1)}└── ${parts.at(-1)}`);
	}
	return out.join("\n");
}
function boxTable(seed: string, n: number): string {
	const r = rng(seed);
	const widths = [6, 22, 12, 10];
	const rule = (l: string, m: string, rr: string) => `${l}${widths.map((w) => "─".repeat(w + 2)).join(m)}${rr}`;
	const row = (cells: string[]) => `│ ${cells.map((c, i) => c.padEnd(widths[i] as number)).join(" │ ")} │`;
	const out = [rule("┌", "┬", "┐"), row(["id", "name", "status", "amount"]), rule("├", "┼", "┤")];
	for (let i = 0; i < n; i++) out.push(row([String(i + 1), `${pick(r, WORDS)} ${pick(r, WORDS)}`.slice(0, 22), pick(r, ["active", "paused", "failed"]), (r() * 9999).toFixed(2)]));
	out.push(rule("└", "┴", "┘"));
	return out.join("\n");
}
/** Curly quotes, dashes, ellipses and bullets, as in documents written in a word processor. */
function typographic(text: string, seed: string): string {
	const r = rng(seed);
	return text
		.split(" ")
		.map((w) => (r() < 0.04 ? `“${w}”` : r() < 0.03 ? `${w} —` : r() < 0.02 ? `${w}’s` : r() < 0.01 ? `${w}…` : w))
		.join(" ")
		.replace(/\n\n/g, () => (r() < 0.3 ? "\n\n• " : "\n\n"));
}
