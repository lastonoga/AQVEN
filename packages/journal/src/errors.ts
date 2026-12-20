import {
	type AqvenErrorOptions,
	AqvenInvariantError,
	AqvenNotFoundError,
	AqvenStateError,
	AqvenValidationError,
} from "@aqven/core";

export class GoldenValidationError extends AqvenValidationError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "golden_validation_error", ...options });
	}
}

export class GoldenSetNotFoundError extends AqvenNotFoundError {
	readonly goldenRef: string;

	constructor(
		goldenRef: string,
		message?: string,
		options?: AqvenErrorOptions,
	) {
		super(message ?? `Golden set ${goldenRef} not found`, {
			code: "golden_set_not_found",
			...options,
		});
		this.goldenRef = goldenRef;
	}
}

export class GoldenSetStateError extends AqvenStateError {
	readonly goldenId: string;

	constructor(goldenId: string, message: string, options?: AqvenErrorOptions) {
		super(message, { code: "golden_set_state_error", ...options });
		this.goldenId = goldenId;
	}
}

export class JournalAttemptStateError extends AqvenInvariantError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "journal_attempt_state_error", ...options });
	}
}
