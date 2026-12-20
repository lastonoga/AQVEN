/**
 * Root typed error hierarchy for all `@aqven/*` packages.
 *
 * Raw `new Error(...)` is forbidden across `@aqven/*` package sources so every
 * error is inspectable via `instanceof` and carries a machine-readable `code`.
 *
 * Note: `retryable` / `isRetryable` are intentionally left `undefined` unless
 * explicitly provided in `options.retryable` so VoltAgent's `isRetryableError`
 * (`typeof error?.isRetryable === "boolean"`) and Orchestrator `CrashLoopBackOff`
 * preserve their exact retry semantics unless an error subclass opts into
 * explicit `retryable: true | false`.
 */

export interface AqvenErrorOptions {
	code?: string;
	retryable?: boolean;
	httpStatus?: number;
	cause?: unknown;
	details?: Record<string, unknown>;
}

export abstract class AqvenError extends Error {
	readonly code: string;
	readonly retryable?: boolean;
	readonly isRetryable?: boolean;
	readonly httpStatus?: number;
	readonly errorDetails?: Record<string, unknown>;

	constructor(code: string, message: string, options?: AqvenErrorOptions) {
		super(
			message,
			options?.cause !== undefined ? { cause: options.cause } : undefined,
		);
		this.name = new.target.name;
		this.code = options?.code ?? code;
		if (options?.retryable !== undefined) {
			this.retryable = options.retryable;
			this.isRetryable = options.retryable;
		}
		if (options?.httpStatus !== undefined) {
			this.httpStatus = options.httpStatus;
		}
		if (options?.details !== undefined) {
			this.errorDetails = options.details;
		}
	}
}

export class AqvenConfigError extends AqvenError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(options?.code ?? "config_error", message, {
			httpStatus: 400,
			...options,
		});
	}
}

export class AqvenValidationError extends AqvenError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(options?.code ?? "validation_error", message, {
			httpStatus: 400,
			...options,
		});
	}
}

export class AqvenStateError extends AqvenError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(options?.code ?? "state_error", message, {
			httpStatus: 409,
			...options,
		});
	}
}

export class AqvenNotFoundError extends AqvenError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(options?.code ?? "not_found", message, {
			httpStatus: 404,
			...options,
		});
	}
}

export class AqvenInvariantError extends AqvenError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(options?.code ?? "invariant_error", message, {
			httpStatus: 500,
			...options,
		});
	}
}

export class AqvenTransportError extends AqvenError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(options?.code ?? "transport_error", message, options);
	}
}

export class PolicyConfigError extends AqvenConfigError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "policy_config_error", ...options });
	}
}
