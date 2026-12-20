/**
 * Browser-safe typed error hierarchy shared between `@aqven/shared` and
 * `@aqven/studio` (zero Node.js built-ins).
 */

export interface StudioErrorOptions {
	code?: string;
	httpStatus?: number;
	endpoint?: string;
	cause?: unknown;
}

export abstract class StudioError extends Error {
	readonly code: string;
	readonly httpStatus?: number;
	readonly endpoint?: string;

	constructor(code: string, message: string, options?: StudioErrorOptions) {
		super(
			message,
			options?.cause !== undefined ? { cause: options.cause } : undefined,
		);
		this.name = new.target.name;
		this.code = options?.code ?? code;
		if (options?.httpStatus !== undefined) {
			this.httpStatus = options.httpStatus;
		}
		if (options?.endpoint !== undefined) {
			this.endpoint = options.endpoint;
		}
	}
}

export class StudioApiError extends StudioError {
	readonly status: number;

	constructor(
		status: number,
		message: string,
		options?: Omit<StudioErrorOptions, "httpStatus">,
	) {
		super(options?.code ?? "studio_api_error", message, {
			...options,
			httpStatus: status,
		});
		this.status = status;
	}
}

export class StudioStreamError extends StudioError {
	constructor(message: string, options?: StudioErrorOptions) {
		super(options?.code ?? "studio_stream_error", message, options);
	}
}

export class StudioValidationError extends StudioError {
	constructor(message: string, options?: StudioErrorOptions) {
		super(options?.code ?? "studio_validation_error", message, {
			httpStatus: 400,
			...options,
		});
	}
}

export class StudioMountError extends StudioError {
	constructor(message: string, options?: StudioErrorOptions) {
		super(options?.code ?? "studio_mount_error", message, options);
	}
}
