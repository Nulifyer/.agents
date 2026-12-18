// A small subcommand parser: positionals, --name value, --name=value, flags and repeated options.

export type Option = {
	/** "value" takes one argument, "flag" takes none, "append" collects every use. */
	kind: "value" | "flag" | "append";
	required?: boolean;
	choices?: readonly string[];
	parse?: (value: string) => unknown;
	default?: unknown;
	metavar?: string;
	help?: string;
};

export type Command = { help: string; positionals: { name: string; help?: string }[]; options: Record<string, Option> };

export type Parsed = { command: string; values: Record<string, unknown> };

/** A command-line mistake. The caller prints the message with the usage and exits 2. */
export class UsageError extends Error {}

export function positive(value: string): number {
	const number = /^\s*[+-]?\d+\s*$/.test(value) ? Number(value) : Number.NaN;
	if (!Number.isSafeInteger(number)) throw new UsageError(`invalid int value: '${value}'`);
	if (number < 1) throw new UsageError("must be positive");
	return number;
}

export function nonnegative(value: string): number {
	const number = /^\s*[+-]?\d+\s*$/.test(value) ? Number(value) : Number.NaN;
	if (!Number.isSafeInteger(number)) throw new UsageError(`invalid int value: '${value}'`);
	if (number < 0) throw new UsageError("must be nonnegative");
	return number;
}

/** A help row: the label padded to a column, or followed by two spaces when it is wider. */
function row(label: string, help: string): string {
	return `  ${label.length >= 26 ? `${label}  ` : label.padEnd(28)}${help}`.trimEnd();
}

function optionUsage(name: string, option: Option): string {
	if (option.kind === "flag") return name;
	const value = option.choices ? `{${option.choices.join(",")}}` : (option.metavar ?? name.slice(2).toUpperCase().replaceAll("-", "_"));
	return `${name} ${value}`;
}

export function commandUsage(program: string, name: string, command: Command): string {
	const options = Object.entries(command.options).map(([flag, option]) => (option.required ? optionUsage(flag, option) : `[${optionUsage(flag, option)}]`));
	const lines = [`usage: ${program} ${name} ${[...command.positionals.map((p) => p.name), ...options].join(" ")}`, "", command.help];
	if (command.positionals.length) lines.push("", "positional arguments:", ...command.positionals.map((p) => row(p.name, p.help ?? "")));
	lines.push("", "options:", row("-h, --help", "show this help message and exit"));
	for (const [flag, option] of Object.entries(command.options)) {
		const notes = [option.help, option.default !== undefined && option.kind === "value" ? `(default ${option.default})` : ""].filter(Boolean).join(" ");
		lines.push(row(optionUsage(flag, option), notes));
	}
	return lines.join("\n");
}

export function programUsage(program: string, description: string, commands: Record<string, Command>): string {
	const names = Object.keys(commands);
	const width = Math.max(...names.map((name) => name.length)) + 4;
	return [
		`usage: ${program} {${names.join(",")}} ...`,
		"",
		description,
		"",
		"commands:",
		...names.map((name) => `  ${name.padEnd(width)}${commands[name]?.help ?? ""}`),
		"",
		`Run ${program} COMMAND --help for a command's arguments.`,
	].join("\n");
}

/** Parses argv against the commands. A help request returns the text to print in `help`. */
export function parse(argv: string[], program: string, description: string, commands: Record<string, Command>): Parsed | { help: string } {
	const [name, ...rest] = argv;
	if (name === undefined) throw new UsageError(`the following arguments are required: command\n${programUsage(program, description, commands).split("\n", 1)[0]}`);
	if (name === "-h" || name === "--help") return { help: programUsage(program, description, commands) };
	const command = commands[name];
	if (!command) throw new UsageError(`invalid choice: '${name}' (choose from ${Object.keys(commands).join(", ")})\n${programUsage(program, description, commands).split("\n", 1)[0]}`);
	const usage = commandUsage(program, name, command);
	const fail = (message: string) => new UsageError(`${message}\n${usage.split("\n", 1)[0]}`);
	const values: Record<string, unknown> = {};
	for (const [flag, option] of Object.entries(command.options)) values[flag] = option.kind === "append" ? [] : option.kind === "flag" ? false : option.default;
	const positionals: string[] = [];
	let literal = false;
	for (let index = 0; index < rest.length; index++) {
		const argument = rest[index] as string;
		if (literal || argument === "-" || !argument.startsWith("-")) {
			positionals.push(argument);
			continue;
		}
		if (argument === "--") {
			literal = true;
			continue;
		}
		if (argument === "-h" || argument === "--help") return { help: usage };
		const equals = argument.indexOf("=");
		const flag = equals > 0 ? argument.slice(0, equals) : argument;
		const option = command.options[flag];
		if (!option) throw fail(`unrecognized arguments: ${argument}`);
		if (option.kind === "flag") {
			if (equals > 0) throw fail(`argument ${flag}: ignored explicit argument '${argument.slice(equals + 1)}'`);
			values[flag] = true;
			continue;
		}
		let raw: string | undefined;
		if (equals > 0) raw = argument.slice(equals + 1);
		else {
			raw = rest[++index];
			if (raw === undefined || (raw.startsWith("-") && raw !== "-")) throw fail(`argument ${optionUsage(flag, option)}: expected one argument`);
		}
		if (option.choices && !option.choices.includes(raw)) {
			throw fail(`argument ${optionUsage(flag, option)}: invalid choice: '${raw}' (choose from ${option.choices.join(", ")})`);
		}
		let value: unknown = raw;
		if (option.parse) {
			try {
				value = option.parse(raw);
			} catch (error) {
				throw fail(`argument ${optionUsage(flag, option)}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (option.kind === "append") (values[flag] as unknown[]).push(value);
		else values[flag] = value;
	}
	if (positionals.length > command.positionals.length) throw fail(`unrecognized arguments: ${positionals.slice(command.positionals.length).join(" ")}`);
	const missing = [
		...command.positionals.slice(positionals.length).map((p) => p.name),
		...Object.entries(command.options)
			.filter(([flag, option]) => option.required && values[flag] === undefined)
			.map(([flag]) => flag),
	];
	if (missing.length) throw fail(`the following arguments are required: ${missing.join(", ")}`);
	command.positionals.forEach((p, index) => {
		values[p.name] = positionals[index];
	});
	return { command: name, values };
}
