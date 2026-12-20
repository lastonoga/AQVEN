import {
	AqvenConfigError,
	type AqvenErrorOptions,
	AqvenInvariantError,
	AqvenStateError,
	AqvenValidationError,
} from "@aqven/core";

export class MatcherConfigError extends AqvenConfigError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "matcher_config_error", ...options });
	}
}

export class MatcherExecutionError extends AqvenValidationError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "matcher_execution_error", ...options });
	}
}

export class EmbeddingContractError extends AqvenValidationError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "embedding_contract_error", ...options });
	}
}

export class MergeContractError extends AqvenStateError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "merge_contract_error", ...options });
	}
}

export class ExhaustiveMatchError extends AqvenInvariantError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "exhaustive_match_error", ...options });
	}
}
