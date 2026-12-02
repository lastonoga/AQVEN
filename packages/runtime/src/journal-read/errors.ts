export type JournalErrorCode =
	| "invalid_argument"
	| "not_found"
	| "ambiguous_id"
	| "missing_body"
	| "invalid_encoding"
	| "terminal_run";

export class JournalCliError extends Error {
	constructor(
		readonly code: JournalErrorCode,
		message: string,
		readonly candidates?: string[],
	) {
		super(message);
		this.name = "JournalCliError";
	}
}

export function invalidArgument(message: string): JournalCliError {
	return new JournalCliError("invalid_argument", message);
}
