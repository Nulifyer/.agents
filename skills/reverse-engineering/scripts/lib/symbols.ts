// Checks PE CodeView and local PDB GUID and age with the LLVM parsers.
import { fingerprint, type JsonObject } from "./case.ts";

function llvmOutput(command: string[]): string {
	const [tool] = command as [string];
	if (!Bun.which(tool)) throw new Error(`${tool} unavailable; install LLVM tools or inspect companion identity manually`);
	const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
	if (result.signalCode || result.exitCode === null) throw new Error(`${tool} stopped after 30 seconds or by ${result.signalCode ?? "a signal"}`);
	if (result.exitCode) throw new Error(`${tool} could not parse the input: ${result.stderr.toString()}`);
	return result.stdout.toString();
}

type Identity = { guid: string; age: number };

export function checkSymbols(artifact: string, pdb: string): JsonObject {
	const artifactBefore = fingerprint(artifact);
	const pdbBefore = fingerprint(pdb);
	const imageOutput = llvmOutput(["llvm-readobj", "--coff-debug-directory", artifact]);
	const pdbOutput = llvmOutput(["llvm-pdbutil", "dump", "--summary", pdb]);
	const records: Identity[] = [];
	for (const [, block = ""] of imageOutput.matchAll(/PDBInfo\s*\{([\s\S]*?)\n\s*\}/g)) {
		const guid = /PDBGUID:\s*\{([0-9A-Fa-f-]+)\}/.exec(block);
		const age = /PDBAge:\s*(\d+)/.exec(block);
		if (guid?.[1] && age?.[1]) records.push({ guid: guid[1].toLowerCase(), age: Number.parseInt(age[1], 10) });
	}
	const guid = /^\s*GUID:\s*\{([0-9A-Fa-f-]+)\}/m.exec(pdbOutput);
	const age = /^\s*Age:\s*(\d+)/m.exec(pdbOutput);
	if (!records.length || !guid?.[1] || !age?.[1]) {
		throw new Error("missing supported RSDS GUID/age identity; legacy or portable PDB needs its native identity route");
	}
	const companion: Identity = { guid: guid[1].toLowerCase(), age: Number.parseInt(age[1], 10) };
	const match = records.some((row) => row.guid === companion.guid && row.age === companion.age)
		? "exact"
		: records.some((row) => row.guid === companion.guid)
			? "guid-only"
			: "mismatch";
	if (fingerprint(artifact) !== artifactBefore || fingerprint(pdb) !== pdbBefore) throw new Error("input changed during symbol identity check");
	return {
		match,
		pe_codeview: records,
		pdb_identity: companion,
		artifact_sha256: artifactBefore,
		pdb_sha256: pdbBefore,
		pdb_stripped: /Is stripped:\s*true/.test(pdbOutput),
		tools: Object.fromEntries(["llvm-readobj", "llvm-pdbutil"].map((tool) => [tool, llvmOutput([tool, "--version"]).trim()])),
		limit: "Exact means recorded GUID and age match; guid-only is navigation evidence, not validated type/layout identity.",
	};
}
