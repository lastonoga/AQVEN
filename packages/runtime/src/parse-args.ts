/**
 * CLI argument parsing — shared by every platform command.
 *
 * Both `--flag value` and single-dash `-flag value` forms are recognised
 * (battle defect 2026-11-25: the UI/API invocation sends `stabilize … -n 3`,
 * but the old parser only understood `--` tokens — `-n 3` fell through to
 * positionals and stabilizeCommand silently used its default n=10).
 * `--` semantics are unchanged; a bare `-` stays a positional; flag values
 * are never polluted into positionals.
 */

export interface ParsedArgs {
	command?: string;
	positionals: string[];
	flags: Map<string, string>;
}

export function parseArgs(argv: string[]): ParsedArgs {
	const [command, ...rest] = argv;
	const parsed: ParsedArgs = {
		command,
		positionals: [],
		flags: new Map(),
	};
	for (let index = 0; index < rest.length; index += 1) {
		const token = rest[index];
		if (token.startsWith("--")) {
			const value = rest[index + 1];
			if (!value || value.startsWith("--")) {
				parsed.flags.set(token, "true");
			} else {
				parsed.flags.set(token, value);
				index += 1;
			}
		} else if (token.length > 1 && token.startsWith("-")) {
			// Single-dash flag with a value (-n 3). A following token that is
			// itself a flag leaves this one bare ("true"), same as `--`.
			const value = rest[index + 1];
			if (!value || value.startsWith("-")) {
				parsed.flags.set(token, "true");
			} else {
				parsed.flags.set(token, value);
				index += 1;
			}
		} else {
			parsed.positionals.push(token);
		}
	}
	return parsed;
}
