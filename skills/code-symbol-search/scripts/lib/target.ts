// File and folder traversal for the code adapter.
import { type Dirent, readdirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { estimateTokens } from "../../../../lib/tokens.ts";
import {
  outputTokens,
  pathScore,
  rankDirectoryMatches,
  rankSourceMatchFiles,
  sourceMatchesFiles,
  type ShapeOptions,
  type ShapeResult,
  type SourceMatch,
  validateMatchPattern,
} from "./outline.ts";
import { LARGE_FILE_BYTES, shapeFile, UnshapableFileError } from "./file.ts";
import { detectLanguage } from "./languages.ts";

// A folder scan's time budgets schedule the scan: one file gets at most FILE_TIME_BUDGET_MS to parse and again to
// query, and the scan stops starting files after DIRECTORY_TIME_BUDGET_MS. A named file or stdin has neither.
const DIRECTORY_TIME_BUDGET_MS = 10_000;
const FILE_TIME_BUDGET_MS = 2_000;
/** Config and data languages: listed by path only in folder scans unless a glob or -m targets them. */
const CONFIG_LANGUAGES = new Set(["json", "yaml", "toml"]);
const IGNORED_DIRECTORIES = new Set([
  ".git",
  ".next",
  ".nuxt",
  ".output",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "target",
  "vendor",
]);
/** Ignored folder names that can hold real source, such as Go's internal/build: a scan says when it skipped one. */
const NOTED_DIRECTORIES = new Set(["build", "coverage", "dist", "out", "target", "vendor"]);

export type ShapeTargetOptions = ShapeOptions & {
  glob?: string;
};

export type DirectoryShapeResult = {
  path: string;
  fileCount: number;
  shownFileCount: number;
  omittedFileCount: number;
  definitionCount: number;
  shownCount: number;
  omittedCount: number;
  parseErrors: number;
  focus?: "match";
  matchCount?: number;
  omittedMatchCount?: number;
  files: ShapeResult[];
  text: string;
};

export type ShapeTargetResult = ShapeResult | DirectoryShapeResult;

function splitGlobs(value: string): string[] {
  const patterns: string[] = [];
  let start = 0;
  let depth = 0;
  let escaped = false;
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === "{" || character === "[") depth++;
    if (character === "}" || character === "]") depth = Math.max(0, depth - 1);
    if (character === "," && depth === 0) {
      patterns.push(value.slice(start, index));
      start = index + 1;
    }
  }
  patterns.push(value.slice(start));
  return patterns.map((pattern) => pattern.trim()).filter(Boolean);
}

const GLOB_CHARACTERS = /[*?[\]{}!\\]/;

/** The pattern's leading folders that hold no glob syntax, such as internal/build for internal/build/*.go. */
function literalPrefix(pattern: string): string[] {
  const segments = pattern.split("/");
  const prefix: string[] = [];
  for (const segment of segments.slice(0, -1)) {
    if (GLOB_CHARACTERS.test(segment) || segment === "." || segment === "..") break;
    prefix.push(segment);
  }
  return prefix;
}

function namedInGlob(name: string, patterns: string[]): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return patterns.some((pattern) => new RegExp(`(?:^|[/{,])${escaped}(?:[/},]|$)`).test(pattern));
}

export type FolderScan = {
  paths: string[];
  /** Noted ignored folder names the scan did not enter. */
  skippedNames: Set<string>;
  unreadableFolders: number;
};

/**
 * Lists source files that match the globs. Skips ignored folders unless a glob names them, and counts folders it
 * cannot read instead of failing. Like Bun.Glob, it skips dot entries unless a glob segment starts with a dot, and
 * does not follow symbolic links.
 */
export function scanFolder(root: string, patterns: string[]): FolderScan {
  const compiled = patterns.map((pattern) => ({
    glob: new Bun.Glob(pattern),
    dot: pattern.split("/").some((segment) => segment.startsWith(".") && segment !== "." && segment !== ".."),
    prefix: literalPrefix(pattern),
  }));
  const anyDot = compiled.some((pattern) => pattern.dot);
  const paths: string[] = [];
  const skippedNames = new Set<string>();
  let unreadableFolders = 0;
  const enters = (prefix: string[], segments: string[]) =>
    prefix.every((segment, index) => index >= segments.length || segments[index] === segment);
  const visit = (relative: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(relative ? resolve(root, relative) : root, { withFileTypes: true });
    } catch (error) {
      if (!relative) throw error;
      unreadableFolders++;
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (name.startsWith(".") && !anyDot) continue;
      const path = relative ? `${relative}/${name}` : name;
      if (entry.isDirectory()) {
        const segments = path.split("/");
        if (!compiled.some((pattern) => enters(pattern.prefix, segments))) continue;
        if (IGNORED_DIRECTORIES.has(name) && !namedInGlob(name, patterns)) {
          if (NOTED_DIRECTORIES.has(name)) skippedNames.add(name);
          continue;
        }
        visit(path);
      } else if (entry.isFile()) {
        const dotted = path.split("/").some((segment) => segment.startsWith("."));
        if (compiled.some((pattern) => (pattern.dot || !dotted) && pattern.glob.match(path)) && detectLanguage(path, "")) {
          paths.push(path);
        }
      }
    }
  };
  visit("");
  return { paths, skippedNames, unreadableFolders };
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** One line that counts what a folder scan could not read and why. */
function skipNote(unreadableFiles: number, unreadableFolders: number): string {
  const parts = [
    unreadableFiles ? `${plural(unreadableFiles, "unreadable file")}` : "",
    unreadableFolders ? `${plural(unreadableFolders, "unreadable folder")}` : "",
  ].filter(Boolean);
  return parts.length ? `[skipped ${parts.join(", ")}]` : "";
}

/** One line that counts the files a folder scan left out for time. */
function timeNote(count: number): string {
  return count ? `[${plural(count, "file")} not outlined within the scan's time budget: name a file to outline it]` : "";
}

/** Bytes in a file, or 0 when it cannot be read: shapeFile then counts it as unreadable. */
function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function ignoredNote(names: Set<string>): string {
  return names.size ? `[skipped ${[...names].sort().join(", ")}: name one in the glob to include it]` : "";
}

function isFileSystemError(error: unknown): boolean {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string" &&
    /^E[A-Z]+$/.test((error as NodeJS.ErrnoException).code as string);
}

async function shapeDirectory(
  directoryPath: string,
  displayPath: string,
  options: ShapeTargetOptions,
  signal?: AbortSignal,
): Promise<DirectoryShapeResult> {
  if (options.line !== undefined) throw new Error("-l requires a file path");
  if (options.match !== undefined) await validateMatchPattern(options.match, signal);
  const patterns = splitGlobs(options.glob ?? "**/*");
  if (patterns.length === 0) throw new Error("glob must not be empty");

  const scan = scanFolder(directoryPath, patterns);
  const candidatePaths = [...new Set(scan.paths)].sort();
  const isConfig = (path: string) => CONFIG_LANGUAGES.has(detectLanguage(path, "")?.id ?? "");
  // A kind filter outlines config files too, so that -k key lists their keys and other kinds leave them out.
  const listConfigByPath = options.glob === undefined && options.match === undefined && options.symbol === undefined &&
    options.kinds === undefined;
  const files: ShapeResult[] = [];
  const notes: string[] = [];
  const maxOutput = outputTokens(options);
  let shownCount = 0;
  let definitionCount = 0;
  let omittedCount = 0;
  let parseErrors = 0;
  let processedCount = 0;
  let parseLimited = false;
  let outputLimited = false;
  let precomputedMatches: Map<string, SourceMatch[]> | undefined;
  let timeSkipped = 0;
  let unreadableFiles = 0;
  // Implementation files first, ranked like match owners, then config files. Files over LARGE_FILE_BYTES come after
  // all the others, so a few large files cannot use up the time the smaller ones need.
  const large = options.match === undefined
    ? new Set(candidatePaths.filter((path) => fileSize(resolve(directoryPath, path)) > LARGE_FILE_BYTES))
    : new Set<string>();
  let pathsToProcess = [...candidatePaths].sort((left, right) =>
    Number(large.has(left)) - Number(large.has(right)) ||
    Number(isConfig(left)) - Number(isConfig(right)) || pathScore(right) - pathScore(left) || left.localeCompare(right)
  );

  if (options.match !== undefined) {
    const searched = await sourceMatchesFiles(directoryPath, candidatePaths, options.match, signal);
    precomputedMatches = searched.files;
    unreadableFiles += searched.unreadable.length;
    pathsToProcess = rankSourceMatchFiles(searched.files);
  }

  const deadline = Date.now() + DIRECTORY_TIME_BUDGET_MS;
  const header = `${candidatePaths.length} ${candidatePaths.length === 1 ? "file" : "files"}`;
  const more = estimateTokens("\n[more]");
  const lineCost = (text: string) => estimateTokens(`${text}\n`);
  const ignored = ignoredNote(scan.skippedNames);
  // The skip note is reserved at its longest when the first file is skipped.
  const skipReserve = lineCost(skipNote(99_999, 99_999));
  const timeReserve = lineCost(timeNote(99_999));
  let plainOutputTokens = lineCost(header) + (ignored ? lineCost(ignored) : 0) +
    (scan.unreadableFolders || unreadableFiles ? skipReserve : 0);
  let skipReserved = scan.unreadableFolders > 0 || unreadableFiles > 0;
  const reserveSkip = () => {
    if (skipReserved || options.match !== undefined) return;
    skipReserved = true;
    plainOutputTokens += skipReserve;
  };
  let timeReserved = false;
  // Reserves the time note when the first file is left out for time. Entries already listed may then not fit, so the
  // last ones are dropped until the note does.
  const reserveTime = () => {
    if (timeReserved || options.match !== undefined) return;
    timeReserved = true;
    plainOutputTokens += timeReserve;
    while (plainOutputTokens > maxOutput - more && (notes.length || files.length)) {
      const note = notes.pop();
      if (note !== undefined) {
        plainOutputTokens -= lineCost(note);
      } else {
        const file = files.pop() as ShapeResult;
        plainOutputTokens -= lineCost(file.text);
        shownCount -= file.shownCount;
      }
      outputLimited = true;
    }
  };
  for (const relativePath of pathsToProcess) {
    if (signal?.aborted) throw new Error("cancelled");
    if (Date.now() > deadline) {
      timeSkipped += pathsToProcess.length - processedCount;
      reserveTime();
      break;
    }
    if (options.match === undefined && plainOutputTokens >= maxOutput - more) {
      outputLimited = true;
      break;
    }
    processedCount++;
    if (listConfigByPath && isConfig(relativePath)) {
      if (plainOutputTokens + lineCost(relativePath) > maxOutput - more) {
        outputLimited = true;
        break;
      }
      notes.push(relativePath);
      plainOutputTokens += lineCost(relativePath);
      continue;
    }
    try {
      const result = await shapeFile(
        resolve(directoryPath, relativePath),
        {
          symbol: options.symbol,
          match: options.match,
          docs: options.docs,
          params: options.params,
          kinds: options.kinds,
          depth: options.depth ?? 2,
          inFolder: true,
          timeBudgetMs: Math.max(1, Math.min(FILE_TIME_BUDGET_MS, deadline - Date.now())),
          maxOutput: options.match !== undefined
            ? maxOutput
            : Math.max(30, maxOutput - plainOutputTokens - more),
        },
        signal,
        relativePath,
        precomputedMatches?.get(relativePath),
      );
      definitionCount += result.definitionCount;
      omittedCount += result.omittedCount;
      if (options.match === undefined && parseErrors === 0 && result.parseErrors > 0) {
        plainOutputTokens += lineCost("[incomplete]");
      }
      parseErrors += result.parseErrors;
      if (result.shownCount > 0 || (options.match === undefined && result.parseErrors > 0)) {
        if (options.match === undefined && result.text.endsWith("\n[more]")) {
          result.text = result.text.slice(0, -"\n[more]".length);
          outputLimited = true;
        }
        if (options.match !== undefined || plainOutputTokens + lineCost(result.text) <= maxOutput - more) {
          files.push(result);
          shownCount += result.shownCount;
          if (options.match === undefined) plainOutputTokens += lineCost(result.text);
        } else {
          outputLimited = true;
          break;
        }
      }
    } catch (error) {
      if (error instanceof UnshapableFileError) {
        if (options.match !== undefined) {
          parseLimited = true;
        } else {
          const note = `${relativePath} [${error.reason}]`;
          if (plainOutputTokens + lineCost(note) <= maxOutput - more) {
            notes.push(note);
            plainOutputTokens += lineCost(note);
          } else {
            outputLimited = true;
            break;
          }
        }
      } else if (isFileSystemError(error)) {
        unreadableFiles++;
        reserveSkip();
      } else if (error instanceof Error && error.message.includes("parse budget exceeded")) {
        timeSkipped++;
        reserveTime();
      } else throw error;
    }
  }

  const omittedFileCount = options.match !== undefined
    ? Math.max(0, pathsToProcess.length - processedCount)
    : Math.max(0, candidatePaths.length - processedCount);
  const scanNotes = [ignored, skipNote(unreadableFiles, scan.unreadableFolders), timeNote(timeSkipped)].filter(Boolean);
  if (options.match !== undefined) {
    const incomplete = parseLimited || timeSkipped > 0 || files.some((file) => file.queryLimited || file.parseErrors > 0);
    const suffix = `${scanNotes.map((note) => `\n${note}`).join("")}${incomplete ? "\n[incomplete]" : ""}`;
    const ranked = rankDirectoryMatches(files, Math.max(0, maxOutput - estimateTokens(suffix)));
    const body = ranked.lines.join("\n") || "[no match]";
    const ownerLimit = ranked.omittedMatches ? "\n[more]" : "";
    return {
      path: displayPath,
      fileCount: candidatePaths.length,
      shownFileCount: ranked.shownFileCount,
      omittedFileCount,
      definitionCount,
      shownCount: ranked.shownCount,
      omittedCount: ranked.omittedMatches,
      parseErrors,
      focus: "match",
      matchCount: ranked.matchCount,
      omittedMatchCount: ranked.omittedMatches,
      files: ranked.files,
      text: `${body}${ownerLimit}${suffix}`,
    };
  }
  const body = [...files.map((file) => file.text), ...notes].join("\n");
  // With nothing found because the output or time budget ran out, [more] or the time note says so, and [none] or
  // [no match] would be wrong. A symbol search can list files for their parse errors alone, so it says [no match]
  // after them.
  const empty = outputLimited || timeSkipped > 0 ? "" : options.symbol || options.kinds ? (shownCount === 0 ? "\n[no match]" : "") : body ? "" : "\n[none]";
  const limit = outputLimited ? "\n[more]" : "";
  const incomplete = parseLimited || parseErrors > 0 ? "\n[incomplete]" : "";
  return {
    path: displayPath,
    fileCount: candidatePaths.length,
    shownFileCount: files.length,
    omittedFileCount,
    definitionCount,
    shownCount,
    omittedCount,
    parseErrors,
    files,
    text: `${header}${body ? `\n${body}` : ""}${empty}${limit}${scanNotes.map((note) => `\n${note}`).join("")}${incomplete}`,
  };
}

export async function shapeTarget(
  targetPath: string,
  options: ShapeTargetOptions = {},
  signal?: AbortSignal,
  displayPath = targetPath,
): Promise<ShapeTargetResult> {
  const focusCount =
    Number(Boolean(options.symbol)) + Number(options.line !== undefined) + Number(options.match !== undefined);
  if (focusCount > 1) throw new Error("Use only one of symbol, line, or match focus");
  const absolutePath = isAbsolute(targetPath) ? targetPath : resolve(targetPath);
  const metadata = await stat(absolutePath);
  if (metadata.isFile()) {
    if (options.glob) throw new Error("glob requires a directory path");
    return shapeFile(absolutePath, options, signal, displayPath);
  }
  if (metadata.isDirectory()) return shapeDirectory(absolutePath, displayPath, options, signal);
  throw new Error(`Not a regular file or directory: ${displayPath}`);
}
