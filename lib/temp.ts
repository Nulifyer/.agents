// The folder a skill keeps its generated files in: caches and work files. It is under the system temp folder, so the
// system clears it and nothing a skill generates builds up in the user's home folder.
import { lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Creates and returns the temp folder of one skill. On POSIX the parent folder is named after the user and only that
 * user can open it, because the system temp folder is shared: another user's folder of the same name would otherwise
 * block this one, and a cache another user can write is not safe to read back.
 */
export function skillTempDir(skill: string, base = tmpdir()): string {
	const uid = process.getuid?.();
	const root = join(base, uid === undefined ? "agent-tools" : `agent-tools-${uid}`);
	const dir = join(root, skill);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (uid !== undefined) {
		for (const path of [root, dir]) {
			const found = lstatSync(path);
			if (!found.isDirectory() || found.uid !== uid || (found.mode & 0o022) !== 0) {
				throw new Error(`${path} is not a folder that only you can write. Remove it, or set TMPDIR to a folder of your own`);
			}
		}
	}
	return dir;
}
