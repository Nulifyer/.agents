#!/usr/bin/env bun
// Records and rechecks evidence identity. Never executes the recorded artifacts.
import { checkRecord, inputRecord, type JsonObject, MODES, ROLES, readRecord, resolveLoose, writeRecord } from "./lib/case.ts";
import { type Command, parse, UsageError } from "./lib/cli.ts";

const PROGRAM = "case.ts";
const DESCRIPTION = "Record and recheck evidence identity. Never execute the recorded artifacts.";

const COMMANDS: Record<string, Command> = {
	init: {
		help: "create a case without overwriting a file",
		positionals: [{ name: "case" }, { name: "artifact" }],
		options: {
			"--mode": { kind: "value", choices: MODES, default: "analysis" },
			"--question": { kind: "value", required: true },
			"--scope": { kind: "value", required: true },
			"--stop": { kind: "value", required: true },
		},
	},
	track: {
		help: "record a companion, source or result identity",
		positionals: [{ name: "case" }, { name: "file" }],
		options: {
			"--id": { kind: "value", required: true },
			"--role": { kind: "value", choices: ROLES, required: true },
			"--origin": { kind: "value", required: true },
		},
	},
	check: {
		help: "recheck hashes and evidence bookkeeping",
		positionals: [{ name: "case" }],
		options: { "--rebuild": { kind: "flag", help: "require differential validation references" } },
	},
};

export function main(argv: string[]): number {
	let parsed: ReturnType<typeof parse>;
	try {
		parsed = parse(argv, PROGRAM, DESCRIPTION, COMMANDS);
	} catch (error) {
		if (!(error instanceof UsageError)) throw error;
		console.error(`${PROGRAM}: error: ${error.message}`);
		return 2;
	}
	if ("help" in parsed) {
		console.log(parsed.help);
		return 0;
	}
	const args = parsed.values;
	const casePath = args["case"] as string;
	try {
		let result: JsonObject;
		if (parsed.command === "init") {
			const item = inputRecord("original", args["artifact"] as string, "artifact", "supplied original");
			const record: JsonObject = {
				version: 1,
				mode: args["--mode"] as string,
				question: args["--question"] as string,
				scope: args["--scope"] as string,
				stop_condition: args["--stop"] as string,
				inputs: [item],
				findings: [],
				unknowns: [],
				tools: [],
			};
			const errors = checkRecord(record, casePath);
			if (errors.length) throw new Error(errors.join("; "));
			writeRecord(casePath, record, true);
			result = { case: casePath, artifact_sha256: item["sha256"] as string };
		} else if (parsed.command === "track") {
			const record = readRecord(casePath);
			const errors = checkRecord(record, casePath);
			if (errors.length) throw new Error(`existing case needs repair: ${errors.join("; ")}`);
			const inputs = record["inputs"] as JsonObject[];
			if (inputs.some((item) => item["id"] === args["--id"])) throw new Error("input id already recorded; create a new case for a changed baseline");
			const item = inputRecord(args["--id"] as string, args["file"] as string, args["--role"] as string, args["--origin"] as string);
			if (item["path"] === resolveLoose(casePath)) throw new Error("case cannot record itself");
			inputs.push(item);
			writeRecord(casePath, record);
			result = { tracked: args["--id"] as string, sha256: item["sha256"] as string };
		} else {
			const errors = checkRecord(readRecord(casePath), casePath, args["--rebuild"] as boolean);
			console.log(
				JSON.stringify({
					identity_and_bookkeeping_ok: !errors.length,
					errors,
					limit: "Does not validate symbol matching, receipt contents, comparator correctness, runtime parity or clean-room independence.",
				}),
			);
			return errors.length ? 1 : 0;
		}
		console.log(JSON.stringify(result));
		return 0;
	} catch (error) {
		console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
		return 2;
	}
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
