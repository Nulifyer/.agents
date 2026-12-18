// Stand-ins for sqlgo and sqlcmd, put on PATH so tests see what schema-peek sends them without a server.
// On POSIX the Bun source runs through its shebang. Windows finds only .exe files this way, and Bun refuses to pass SQL
// text to a .cmd file, so there each tool is a compiled launcher that runs the source saved beside it.
import { link, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";

const LAUNCHER = `import { basename, dirname, join } from "node:path";
const script = join(dirname(process.execPath), basename(process.execPath, ".exe") + ".ts");
const child = Bun.spawn(["bun", script, ...process.argv.slice(2)], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
`;

const launchers = new Map<string, Promise<string>>();

/**
 * Compiles the launcher once per work folder. The work folder is the test's own, so its cleanup removes the build.
 * Call it from beforeAll with a long timeout: compiling takes longer than one test is given.
 */
export function prepareFakeTools(work: string): Promise<string | undefined> {
  if (process.platform !== "win32") return Promise.resolve(undefined);
  return launcher(work);
}

function launcher(work: string): Promise<string> {
  let built = launchers.get(work);
  if (!built) {
    built = (async () => {
      // The source has another name than the launcher, so the warm-up run below finds no script beside it and stops.
      const source = join(work, "fake-tool-launcher-source.ts");
      const exe = join(work, "fake-tool-launcher.exe");
      await writeFile(source, LAUNCHER);
      const build = Bun.spawnSync([process.execPath, "build", "--compile", source, "--outfile", exe], { stdout: "pipe", stderr: "pipe" });
      if (build.exitCode !== 0) throw new Error(`could not compile the fake tool launcher: ${build.stderr.toString()}`);
      // Windows scans a new executable on its first run, which took about 5 seconds in a test VM. Hard links to the
      // scanned file start at once, so one run here keeps that delay out of the tests.
      Bun.spawnSync([exe], { stdout: "ignore", stderr: "ignore" });
      return exe;
    })();
    launchers.set(work, built);
  }
  return built;
}

/** Writes the tool `name` into `bin`. `source` is a Bun script that starts with `#!/usr/bin/env bun`. */
export async function writeFakeTool(bin: string, name: string, source: string, work: string): Promise<void> {
  if (process.platform !== "win32") {
    await writeFile(join(bin, name), source, { mode: 0o755 });
    return;
  }
  await writeFile(join(bin, `${name}.ts`), source);
  await link(await launcher(work), join(bin, `${name}.exe`));
}

/** A PATH holding only the fake tools and Bun, so no installed sqlgo or sqlcmd is found. */
export function fakeToolPath(bin: string): string {
  return `${bin}${delimiter}${dirname(process.execPath)}`;
}
