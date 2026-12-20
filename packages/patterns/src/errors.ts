import {
	AqvenConfigError,
	type AqvenErrorOptions,
	AqvenStateError,
	AqvenValidationError,
} from "@aqven/core";

/**
 * Thrown when builder or declaration options passed to `@aqven/patterns`
 * combinators or schema helpers are invalid.
 */
export class PatternConfigError extends AqvenConfigError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "pattern_config_error", ...options });
	}
}

/**
 * Thrown when runtime data, ID conservation, exact-cover, partition,
 * completeness, allowed-set, JSON-durability, or merge-graph contracts are
 * violated.
 */
export class PatternContractError extends AqvenValidationError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "pattern_contract_error", ...options });
	}
}

/**
 * Thrown when sub-workflow, step-context, critic-loop, or divergent step
 * execution fails or encounters missing execution state.
 */
export class PatternExecutionError extends AqvenStateError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "pattern_execution_error", ...options });
	}
}
