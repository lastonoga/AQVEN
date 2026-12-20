import { AqvenError } from "@aqven/core";

export type JournalErrorCode =
	| "invalid_argument"
	| "not_found"
	| "ambiguous_id"
	| "missing_body"
	| "invalid_encoding"
	| "terminal_run";

export class JournalCliError extends AqvenError {
	declare readonly code: JournalErrorCode;
	readonly candidates?: string[];

	constructor(code: JournalErrorCode, message: string, candidates?: string[]) {
		super(code, message);
		this.name = "JournalCliError";
		this.candidates = candidates;
	}
}

export function invalidArgument(message: string): JournalCliError {
	return new JournalCliError("invalid_argument", message);
}
