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

import { AqvenError } from "./aqven-error";

export type ErrorClass =
	/** 429 / quota / CDN WAF rate limit — back off and retry (respect Retry-After when present). */
	| "rate_limited"
	/** OpenRouter route/pin unavailable ("No allowed providers…", "No endpoints found…"). */
	| "provider_unavailable"
	/** 5xx / 52x CDN / overloaded upstream provider (DeepInfra 500, Cloudflare 520-530, 529 Overloaded). */
	| "upstream_error"
	/** Our attempt timeout, 408/504/524 gateway timeout, or an upstream hold that never answered. */
	| "timeout"
	/** Socket/DNS/TLS/HTTP2/Undici stream-drop failure ("terminated", "other side closed", ECONNRESET). */
	| "network"
	/** Upstream safety/moderation/content-filter block (PROHIBITED_CONTENT, content_filter) — never retry same model; allow fallback model. */
	| "content_blocked"
	/** Input exceeded model context/payload ceiling (context_length_exceeded, HTTP 413) — never retry same model; allow larger-window fallback. */
	| "context_length_exceeded"
	/** Deterministic 4xx client/auth/modality rejection (401/402/403/404/422, invalid_api_key, unsupported image) — never retry same model. */
	| "invalid_request"
	/** Intentional abort — never retry and never fallback. */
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

export class PlatformError extends AqvenError {
	readonly class: ErrorClass;
	declare readonly retryable: boolean;
	readonly statusCode?: number;
	readonly url?: string;
	readonly responseBody?: string;
	readonly responseHeaders?: Record<string, string>;
	readonly causeChain: string[];
	readonly details: ErrorDetails;
	/** Read by VoltAgent's isRetryableError — the framework sees our classes. */
	declare readonly isRetryable: boolean;

	constructor(details: ErrorDetails, options?: { cause?: unknown }) {
		super(details.class, `[${details.class}] ${details.message}`, {
			retryable: details.retryable,
			httpStatus: details.statusCode,
			...(options?.cause !== undefined ? { cause: options.cause } : {}),
		});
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
export class ContentBlockedError extends PlatformError {}
export class ContextLengthExceededError extends PlatformError {}
export class InvalidRequestError extends PlatformError {}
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
	content_blocked: ContentBlockedError,
	context_length_exceeded: ContextLengthExceededError,
	invalid_request: InvalidRequestError,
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
	content_blocked: false, // deterministic safety/moderation filter; skip same-model retry, allow model fallback
	context_length_exceeded: false, // deterministic window overflow; skip same-model retry, allow larger-window fallback
	invalid_request: false, // deterministic 4xx auth/modality/parameter error
	abort: false,
	schema_validation: true, // transient model schema slip (see class comment)
	parse: true,
	truncated: true,
	unknown: true, // transient-optimistic, matching the VoltAgent default
};

// ---- raw-shape readers (structural, no SDK import) ----

interface RawErrorShape {
	name?: string;
	code?: string | number;
	message?: string;
	statusCode?: number;
	httpStatus?: number;
	status?: number;
	finishReason?: string;
	isRetryable?: boolean;
	url?: string;
	responseBody?: string;
	responseHeaders?: Record<string, string>;
	cause?: unknown;
	errors?: unknown[];
	data?: unknown;
}

function numericStatusOf(shape: RawErrorShape): number | undefined {
	for (const candidate of [shape.statusCode, shape.httpStatus, shape.status]) {
		if (typeof candidate === "number" && Number.isFinite(candidate)) {
			return candidate;
		}
	}
	return undefined;
}

function asShape(error: unknown): RawErrorShape {
	if (!error || typeof error !== "object") return { message: String(error) };
	return error as RawErrorShape;
}

function causeChainOf(error: unknown, depth = 0): string[] {
	if (depth > 4 || !error || typeof error !== "object") return [];
	const shape = asShape(error);
	const codeSuffix =
		typeof shape.code === "string" &&
		shape.code.length > 0 &&
		!(shape.message ?? "").includes(shape.code)
			? ` (${shape.code})`
			: "";
	const self =
		(shape.message ? String(shape.message) : String(error)) + codeSuffix;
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

const CONTENT_BLOCKED_PATTERN =
	/\b(?:prohibited_content|image_safety|content_filter|content-filter|responsibleaipolicyviolation|moderation_blocked|safety_blocked|spii|blocklist)\b|blocked (?:the )?request:\s*(?:safety|recitation|other)|content management policy|violates (?:our |the )?(?:usage|safety|content) policy|blocked by (?:safety|content|moderation)|safety settings|flagged (?:by|as) (?:moderation|potentially violating)/i;

const CONTEXT_LENGTH_PATTERN =
	/\bcontext_length_exceeded\b|maximum context length|context (?:length|window) (?:exceeded|is \d+)|prompt is too long|input is too long|exceeds the maximum number of tokens|request entity too large|payload too large|too many tokens/i;

const CDN_RATE_LIMIT_PATTERN =
	/rate[ -]limit|\btoo many requests\b|\bresource_exhausted\b|\bquota exceeded\b|\berror 1015\b|you are being rate limited/i;

const TIMEOUT_PATTERN =
	/timed out|\btimeout\b|gateway time-?out|\b524:?\s*a timeout occurred\b|\berror code:?\s*524\b|\betimedout\b|\bund_err_(?:connect|headers|body)_timeout\b|\bdeadline_exceeded\b/i;

const PROVIDER_UNAVAILABLE_PATTERN =
	/no allowed providers|no endpoints found|no providers available|model is currently loading|model_not_ready/i;

const UPSTREAM_OVERLOAD_OR_CDN_PATTERN =
	/upstream error|internal server error|\bbad gateway\b|service temporarily unavailable|\boverloaded_error\b|\bengine_overloaded\b|\bserver is overloaded\b|\bmodel is overloaded\b|upstream connect error or disconnect\/reset before headers|no healthy upstream|worker threw exception|web server is down|origin is unreachable|ssl handshake failed|origin dns error|\berror code:?\s*52[0123569]\b|\berror code:?\s*530\b/i;

const NETWORK_TRANSPORT_PATTERN =
	/fetch failed|\beconnrefused\b|\beconnreset\b|\beconnaborted\b|\bepipe\b|\behostunreach\b|\behostdown\b|\benetunreach\b|\benetdown\b|\benetreset\b|\benonet\b|\beshutdown\b|\beaddrnotavail\b|\beai_again\b|\beai_noname\b|\beai_nodata\b|\beai_fail\b|\beai_system\b|\benotfound\b|\bsocket\b|\bdns\b|other side closed|failed to process successful response|premature close|\bterminated\b|\bund_err_(?:socket|aborted|connect|closed|destroyed)\b|\berr_http2_(?:goaway_session|stream_error)\b|\berr_ssl_[a-z0-9_]+\b|tls handshake|connection (?:reset|closed|aborted)/i;

const INVALID_REQUEST_PATTERN =
	/\binvalid_api_key\b|incorrect api key|\binsufficient_quota\b|\binsufficient credits\b|unsupported (?:image|mime|media|file|format)|invalid image|does not support (?:image|vision|audio|video)|no endpoints found that can handle the requested parameters/i;

function classOf(
	shape: RawErrorShape,
	message: string,
	causeChain: readonly string[],
): ErrorClass {
	if (shape.name === "AbortError") return "abort";

	const finishLower =
		typeof shape.finishReason === "string"
			? shape.finishReason.toLowerCase()
			: "";
	if (
		finishLower === "length" ||
		/finish[\s_-]?reason\s*[:=]\s*["']?length\b/i.test(message)
	) {
		return "truncated";
	}
	if (
		finishLower === "content-filter" ||
		finishLower === "content_filter" ||
		finishLower === "safety" ||
		finishLower === "prohibited_content" ||
		finishLower === "image_safety"
	) {
		return "content_blocked";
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

	const combined = [
		message,
		typeof shape.code === "string" ? shape.code : "",
		typeof shape.responseBody === "string" ? shape.responseBody : "",
		...causeChain,
	]
		.filter((part) => part.length > 0)
		.join("\n");

	const statusCode = numericStatusOf(shape);

	// Content moderation & context-window checks run BEFORE statusCode 4xx/5xx
	// because gateways often wrap PROHIBITED_CONTENT or context_length_exceeded
	// inside generic 400, 422, or 502 "Provider returned error" envelopes.
	if (CONTENT_BLOCKED_PATTERN.test(combined)) {
		return "content_blocked";
	}
	if (statusCode === 413 || CONTEXT_LENGTH_PATTERN.test(combined)) {
		return "context_length_exceeded";
	}

	if (
		statusCode === 429 ||
		statusCode === 425 ||
		CDN_RATE_LIMIT_PATTERN.test(combined)
	) {
		return "rate_limited";
	}
	if (
		statusCode === 408 ||
		statusCode === 524 ||
		TIMEOUT_PATTERN.test(combined)
	) {
		return "timeout";
	}
	if (INVALID_REQUEST_PATTERN.test(combined)) {
		return "invalid_request";
	}
	if (PROVIDER_UNAVAILABLE_PATTERN.test(combined)) {
		return "provider_unavailable";
	}
	if (
		(typeof statusCode === "number" && statusCode >= 500 && statusCode < 600) ||
		/\bHTTP\s+5\d\d\b/i.test(combined) ||
		UPSTREAM_OVERLOAD_OR_CDN_PATTERN.test(combined)
	) {
		return "upstream_error";
	}
	if (NETWORK_TRANSPORT_PATTERN.test(combined)) {
		return "network";
	}
	if (
		statusCode === 401 ||
		statusCode === 402 ||
		statusCode === 403 ||
		statusCode === 404 ||
		statusCode === 422
	) {
		return "invalid_request";
	}

	const lowerMessage = message.toLowerCase();
	if (lowerMessage.includes("parse") || lowerMessage.includes("json")) {
		return "parse";
	}
	return "unknown";
}

/** Any raw error → typed PlatformError (idempotent for PlatformError). */
export function classifyError(error: unknown): PlatformError {
	if (error instanceof PlatformError) return error;
	const shape = asShape(error);
	const message = stripClassPrefix(shape.message ?? String(error));
	const causeChain = causeChainOf(error);
	const errorClass = classOf(shape, message, causeChain);
	// Upstream flag overrides the table only toward "do not retry" on generic
	// unclassified/400 errors (e.g. raw 400 "bad request" with isRetryable=false),
	// never vetoing explicitly diagnosed transient classes (truncated, rate_limited
	// on Cloudflare 403/1015, timeout on 408/524, network stream drops, or HTTP 200 SSE failures).
	const TRANSIENT_OVERRIDE_CLASSES: ReadonlySet<ErrorClass> = new Set([
		"truncated",
		"rate_limited",
		"timeout",
		"upstream_error",
		"provider_unavailable",
		"network",
	]);
	const resolvedStatus = numericStatusOf(shape);
	const upstreamVeto =
		!TRANSIENT_OVERRIDE_CLASSES.has(errorClass) &&
		shape.isRetryable === false &&
		resolvedStatus !== 200;
	const retryable = upstreamVeto ? false : RETRYABLE[errorClass];
	const details: ErrorDetails = {
		class: errorClass,
		retryable,
		message,
		statusCode: resolvedStatus,
		url: shape.url,
		responseBody:
			typeof shape.responseBody === "string"
				? shape.responseBody.slice(0, BODY_CAP)
				: undefined,
		responseHeaders: shape.responseHeaders,
		upstreamRetryable:
			typeof shape.isRetryable === "boolean" ? shape.isRetryable : undefined,
		causeChain,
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

/**
 * True when an error represents a transient network, DNS, socket, gateway
 * timeout, or upstream 5xx/425/429 connectivity condition (eligible for
 * non-destructive backoff without burning application crash budgets).
 */
export function isNetworkConnectivityError(error: unknown): boolean {
	const classified = classifyError(error);
	return (
		classified.class === "network" ||
		classified.class === "timeout" ||
		classified.class === "upstream_error" ||
		classified.class === "rate_limited" ||
		classified.class === "provider_unavailable"
	);
}

/**
 * Equal-jitter exponential backoff (`0.5 * exp + random(0, 0.5 * exp)`),
 * preventing thundering-herd retry storms across waves and worker pods.
 */
export function computeJitteredBackoffMs(
	attempt: number,
	options?: {
		baseMs?: number;
		maxMs?: number;
		factor?: number;
		jitterRatio?: number;
	},
): number {
	const baseMs = Math.max(50, options?.baseMs ?? 2_000);
	const maxMs = Math.max(baseMs, options?.maxMs ?? 180_000);
	const factor = options?.factor ?? 2;
	const jitterRatio = Math.min(1, Math.max(0, options?.jitterRatio ?? 0.5));
	const step = Math.max(0, Math.floor(attempt) - 1);
	const capped = Math.min(maxMs, baseMs * factor ** Math.min(step, 20));
	if (jitterRatio === 0) return Math.round(capped);
	const fixedPart = capped * (1 - jitterRatio);
	const randomPart = Math.random() * capped * jitterRatio;
	return Math.max(50, Math.round(fixedPart + randomPart));
}
