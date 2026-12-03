/**
 * Unified error registry for the platform: all errors are typed in a single
 * registry across packages.
 *
 * Why: raw provider/SDK errors arrive as plain Errors with a message
 * string — classification ("retry or not"), journaling and the UI all
 * worked off substrings, retries silently did not fire and debugging had
 * no response body. Every error crossing a platform boundary is rethrown
 * as a PlatformError via classifyError(): typed class + inheritance +
 * `isRetryable` (the exact flag VoltAgent's own isRetryableError() reads —
 * the framework sees our classes natively).
 */

export type ErrorClass =
	/** 429 / quota — back off and retry (respect Retry-After when present). */
	| "rate_limited"
	/** OpenRouter route/pin unavailable ("No allowed providers…"). */
	| "provider_unavailable"
	/** 5xx from the upstream provider (DeepInfra 500 storm 2026-11-20). */
	| "upstream_error"
	/** Our attempt timeout or an upstream hold that never answered. */
	| "timeout"
	/** Socket/DNS/connection-level failure. */
	| "network"
	/** Intentional abort — never retry. */
	| "abort"
	/** Output failed the zod schema / could not be parsed — model output
	 * derp: transient in practice (VoltAgent retries
	 * STRUCTURED_OUTPUT_NOT_GENERATED; production 2026-11-20 — derps recover
	 * on retry), so retryable. */
	| "schema_validation"
	/** Output could not be parsed. */
	| "parse"
	/** Output hit maxOutputTokens / finishReason=length before completing JSON. */
	| "truncated"
	/** Unclassified — conservative: retryable (transient-optimistic). */
	| "unknown";

export interface ErrorDetails {
	class: ErrorClass;
	retryable: boolean;
	message: string;
	statusCode?: number;
	url?: string;
	/** Raw upstream body, capped at 8KB — the debugging payload. */
	responseBody?: string;
	responseHeaders?: Record<string, string>;
	/** The upstream's own isRetryable flag, when it carried one. */
	upstreamRetryable?: boolean;
	/** Nested causes / RetryError member messages, outermost first. */
	causeChain: string[];
}

const BODY_CAP = 8 * 1024;

export class PlatformError extends Error {
	readonly class: ErrorClass;
	readonly retryable: boolean;
	readonly statusCode?: number;
	readonly url?: string;
	readonly responseBody?: string;
	readonly responseHeaders?: Record<string, string>;
	readonly causeChain: string[];
	readonly details: ErrorDetails;
	/** Read by VoltAgent's isRetryableError — the framework sees our classes. */
	readonly isRetryable: boolean;

	constructor(details: ErrorDetails, options?: { cause?: unknown }) {
		super(`[${details.class}] ${details.message}`, options);
		this.name = new.target.name;
		this.class = details.class;
		this.retryable = details.retryable;
		this.isRetryable = details.retryable;
		this.statusCode = details.statusCode;
		this.url = details.url;
		this.responseBody = details.responseBody;
		this.responseHeaders = details.responseHeaders;
		this.causeChain = details.causeChain;
		this.details = details;
	}
}

// ---- subclasses (inheritance: instanceof-driven handling) ----

export class RateLimitedError extends PlatformError {}
export class ProviderUnavailableError extends PlatformError {}
export class UpstreamServerError extends PlatformError {}
export class AttemptTimeoutError extends PlatformError {}
export class NetworkError extends PlatformError {}
export class AbortRunError extends PlatformError {}
export class SchemaValidationError extends PlatformError {}
export class OutputParseError extends PlatformError {}
export class OutputTruncatedError extends PlatformError {}
export class UnknownPlatformError extends PlatformError {}

const CLASS_TO_CTOR: Record<
	ErrorClass,
	new (
		details: ErrorDetails,
		options?: { cause?: unknown },
	) => PlatformError
> = {
	rate_limited: RateLimitedError,
	provider_unavailable: ProviderUnavailableError,
	upstream_error: UpstreamServerError,
	timeout: AttemptTimeoutError,
	network: NetworkError,
	abort: AbortRunError,
	schema_validation: SchemaValidationError,
	parse: OutputParseError,
	truncated: OutputTruncatedError,
	unknown: UnknownPlatformError,
};

const RETRYABLE: Record<ErrorClass, boolean> = {
	rate_limited: true,
	provider_unavailable: true,
	upstream_error: true,
	timeout: true,
	network: true,
	abort: false,
	schema_validation: true, // transient model schema slip (see class comment)
	parse: true,
	truncated: true,
	unknown: true, // transient-optimistic, matching the VoltAgent default
};

// ---- raw-shape readers (structural, no SDK import) ----

interface RawErrorShape {
	name?: string;
	message?: string;
	statusCode?: number;
	finishReason?: string;
	isRetryable?: boolean;
	url?: string;
	responseBody?: string;
	responseHeaders?: Record<string, string>;
	cause?: unknown;
	errors?: unknown[];
	data?: unknown;
}

function asShape(error: unknown): RawErrorShape {
	if (!error || typeof error !== "object") return { message: String(error) };
	return error as RawErrorShape;
}

function causeChainOf(error: unknown, depth = 0): string[] {
	if (depth > 4 || !error || typeof error !== "object") return [];
	const shape = asShape(error);
	const self = shape.message ? String(shape.message) : String(error);
	const nested: string[] = [];
	if (Array.isArray(shape.errors)) {
		for (const member of shape.errors) {
			nested.push(...causeChainOf(member, depth + 1));
		}
	}
	if (shape.cause !== undefined) {
		nested.push(...causeChainOf(shape.cause, depth + 1));
	}
	return [self, ...nested];
}

const CLASS_PREFIX = /^\[([a-z_]+)\]\s+/;

function stripClassPrefix(message: string): string {
	const match = CLASS_PREFIX.exec(message);
	if (match && match[1] in RETRYABLE) return message.slice(match[0].length);
	return message;
}

function classOf(shape: RawErrorShape, message: string): ErrorClass {
	if (shape.name === "AbortError") return "abort";
	if (shape.statusCode === 429) return "rate_limited";
	if (
		typeof shape.statusCode === "number" &&
		shape.statusCode >= 500 &&
		shape.statusCode < 600
	) {
		return "upstream_error";
	}
	if (
		shape.finishReason === "length" ||
		/finish[\s_-]?reason\s*[:=]\s*["']?length\b/i.test(message)
	) {
		return "truncated";
	}
	if (shape.name === "ZodError" || shape.name === "SchemaValidationError") {
		return "schema_validation";
	}
	// AI SDK wraps both JSON parse and schema failures in one typed error;
	// preserve the distinction so inference repair can handle both classes.
	if (shape.name === "AI_NoObjectGeneratedError") {
		return message.toLowerCase().includes("schema")
			? "schema_validation"
			: "parse";
	}
	const lower = message.toLowerCase();
	if (lower.includes("timed out") || lower.includes("timeout"))
		return "timeout";
	if (lower.includes("rate limit") || lower.includes("rate-limited")) {
		return "rate_limited";
	}
	if (lower.includes("no allowed providers")) return "provider_unavailable";
	if (
		lower.includes("upstream error") ||
		lower.includes("internal server error")
	) {
		return "upstream_error";
	}
	if (
		lower.includes("fetch failed") ||
		lower.includes("econnrefused") ||
		lower.includes("econnreset") ||
		lower.includes("socket") ||
		lower.includes("dns") ||
		// "Cannot connect to API: other side closed" — connection dropped by
		// provider (DeepInfra mass-close, 2026-11-21); "Failed to process
		// successful response" — stream/response died mid-processing. Both are
		// transient network failures rather than "unknown" (honest circuit class).
		lower.includes("other side closed") ||
		lower.includes("failed to process successful response")
	) {
		return "network";
	}
	if (lower.includes("parse") || lower.includes("json")) return "parse";
	return "unknown";
}

/** Any raw error → typed PlatformError (idempotent for PlatformError). */
export function classifyError(error: unknown): PlatformError {
	if (error instanceof PlatformError) return error;
	const shape = asShape(error);
	const message = stripClassPrefix(shape.message ?? String(error));
	const errorClass = classOf(shape, message);
	// Upstream flag overrides the table only toward "do not retry": upstream
	// may set isRetryable=false (e.g. 400), whereas we do not trust default true
	// without an error class. Exception — HTTP 200: AI SDK derives false purely
	// from the status code even though processing a successful response can abort
	// transiently; here the error class governs, not the HTTP status.
	const upstreamVeto =
		errorClass !== "truncated" &&
		shape.isRetryable === false &&
		shape.statusCode !== 200;
	const retryable = upstreamVeto ? false : RETRYABLE[errorClass];
	const details: ErrorDetails = {
		class: errorClass,
		retryable,
		message,
		statusCode: shape.statusCode,
		url: shape.url,
		responseBody:
			typeof shape.responseBody === "string"
				? shape.responseBody.slice(0, BODY_CAP)
				: undefined,
		responseHeaders: shape.responseHeaders,
		upstreamRetryable:
			typeof shape.isRetryable === "boolean" ? shape.isRetryable : undefined,
		causeChain: causeChainOf(error),
	};
	return new CLASS_TO_CTOR[errorClass](details, { cause: error });
}

/** Short display message (journal/CLI one-liners). */
export function errorMessage(error: unknown): string {
	const classified = classifyError(error);
	return classified.message;
}

/** Full typed details for journaling (error_details_json). */
export function errorDetails(error: unknown): ErrorDetails {
	return classifyError(error).details;
}
