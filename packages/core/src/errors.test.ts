import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AbortRunError,
	AttemptTimeoutError,
	ContentBlockedError,
	ContextLengthExceededError,
	InvalidRequestError,
	NetworkError,
	OutputParseError,
	OutputTruncatedError,
	PlatformError,
	ProviderUnavailableError,
	RateLimitedError,
	SchemaValidationError,
	UpstreamServerError,
	classifyError,
	errorDetails,
} from "./errors";

test("5xx → UpstreamServerError, retryable, with response body for debugging", () => {
	const body = JSON.stringify({
		error: { message: "upstream OOM", code: 500 },
	});
	const error = classifyError({
		name: "APICallError",
		message: "Upstream error from DeepInfra: Internal server error",
		statusCode: 500,
		url: "https://openrouter.ai/api/v1/chat/completions",
		responseBody: body,
		isRetryable: true,
	});
	assert.ok(error instanceof UpstreamServerError);
	assert.ok(error instanceof PlatformError);
	assert.equal(error.class, "upstream_error");
	assert.equal(error.retryable, true);
	assert.equal(error.isRetryable, true, "VoltAgent reads isRetryable");
	assert.equal(error.details.responseBody, body, "full body journaled");
});

test("429 → RateLimitedError retryable; upstream isRetryable=false wins (no retry)", () => {
	const rate = classifyError({ message: "rate limited", statusCode: 429 });
	assert.ok(rate instanceof RateLimitedError);
	assert.equal(rate.retryable, true);

	const hard400 = classifyError({
		message: "bad request",
		statusCode: 400,
		isRetryable: false,
	});
	assert.equal(hard400.retryable, false, "explicit upstream flag respected");
});

test("HTTP 200 response failures stay retryable by their classified class", () => {
	const network = classifyError({
		message: "Failed to process successful response",
		statusCode: 200,
		isRetryable: false,
	});
	assert.equal(network.class, "network");
	assert.equal(network.retryable, true);
	assert.equal(network.details.upstreamRetryable, false);

	const unknown = classifyError({
		message: "Forbidden",
		statusCode: 200,
		isRetryable: false,
	});
	assert.equal(unknown.class, "unknown");
	assert.equal(unknown.retryable, true);
	assert.equal(unknown.details.upstreamRetryable, false);
});

test("timeout / network / provider-unavailable / abort classes", () => {
	assert.ok(
		classifyError(new Error("LLM call timed out after 30000ms")) instanceof
			AttemptTimeoutError,
	);
	assert.ok(
		classifyError({
			message: "fetch failed",
			cause: { code: "ECONNRESET" },
		}) instanceof NetworkError,
	);
	assert.ok(
		classifyError(
			new Error("No allowed providers are available for the selected model"),
		) instanceof ProviderUnavailableError,
	);
	const abort = classifyError(
		Object.assign(new Error("aborted"), { name: "AbortError" }),
	);
	assert.ok(abort instanceof AbortRunError);
	assert.equal(abort.retryable, false, "abort is never retried");
});

test("schema/parse classes are retryable (model output derps are transient)", () => {
	// VoltAgent сам ретраит STRUCTURED_OUTPUT_NOT_GENERATED; в проде дерпы
	// выхода восстанавливаются ретраем (2026-11-20) — значит retryable.
	const zodLike = classifyError({
		name: "ZodError",
		message: "invalid output",
	});
	assert.ok(zodLike instanceof SchemaValidationError);
	assert.equal(zodLike.retryable, true);
	const parse = classifyError(new Error("Failed to parse JSON output"));
	assert.ok(parse instanceof OutputParseError);
	assert.equal(parse.retryable, true);
});

test("AI SDK structured-output wrappers keep schema/parse classes", () => {
	const schema = classifyError({
		name: "AI_NoObjectGeneratedError",
		message: "No object generated: response did not match schema.",
		cause: { name: "ZodError", message: "invalid cover" },
	});
	assert.ok(schema instanceof SchemaValidationError);
	assert.equal(schema.retryable, true);

	const parse = classifyError({
		name: "AI_NoObjectGeneratedError",
		message: "No object generated: could not parse the response.",
	});
	assert.ok(parse instanceof OutputParseError);
	assert.equal(parse.retryable, true);
});

test("unknown errors stay retryable (transient-optimistic), idempotent reclassify", () => {
	const unknown = classifyError(new Error("weird"));
	assert.equal(unknown.class, "unknown");
	assert.equal(unknown.retryable, true);
	assert.strictEqual(
		classifyError(unknown),
		unknown,
		"reclassify is idempotent",
	);
});

test("cause chain: RetryError members and nested causes are collected", () => {
	const details = errorDetails({
		message: "RetryError: all attempts failed",
		errors: [
			{ message: "first: 500" },
			{ message: "second: 500", cause: { message: "socket hang up" } },
		],
	});
	assert.deepEqual(details.causeChain, [
		"RetryError: all attempts failed",
		"first: 500",
		"second: 500",
		"socket hang up",
	]);
});

test("responseBody is capped at 8KB", () => {
	const details = errorDetails({
		message: "x",
		statusCode: 500,
		responseBody: "b".repeat(10 * 1024),
	});
	assert.equal(details.responseBody?.length, 8 * 1024);
});

test("classifyError: connection-massacre and dead-stream are network, not unknown", async () => {
	const { classifyError } = await import("./errors");
	assert.equal(
		classifyError(new Error("Cannot connect to API: other side closed")).class,
		"network",
	);
	assert.equal(
		classifyError(new Error("Failed to process successful response")).class,
		"network",
	);
	assert.equal(
		classifyError(new Error("Cannot connect to API: other side closed"))
			.retryable,
		true,
	);
});

test("finishReason: length errors classify as OutputTruncatedError and stay retryable", () => {
	const voltagentTruncated = classifyError({
		name: "NoObjectGeneratedError",
		message:
			"Structured output was requested but no final output was generated (finishReason: length). Ensure the model emits a final response that matches the requested output schema.",
		isRetryable: false,
	});
	assert.ok(voltagentTruncated instanceof OutputTruncatedError);
	assert.equal(voltagentTruncated.class, "truncated");
	assert.equal(voltagentTruncated.retryable, true);
	assert.equal(voltagentTruncated.isRetryable, true);

	const aiSdkTruncated = classifyError({
		name: "AI_NoObjectGeneratedError",
		message: "No object generated: response did not match schema.",
		finishReason: "length",
	});
	assert.ok(aiSdkTruncated instanceof OutputTruncatedError);
	assert.equal(aiSdkTruncated.class, "truncated");
	assert.equal(aiSdkTruncated.retryable, true);
});

test("content_blocked classifies safety/moderation blocks as non-retryable (skips same-model retries, triggers model fallback)", () => {
	const geminiBlocked = classifyError(
		new Error(
			"[Google AI Studio] Gemini blocked the request: PROHIBITED_CONTENT",
		),
	);
	assert.ok(geminiBlocked instanceof ContentBlockedError);
	assert.equal(geminiBlocked.class, "content_blocked");
	assert.equal(geminiBlocked.retryable, false);
	assert.equal(geminiBlocked.isRetryable, false);

	const wrappedInBody = classifyError({
		name: "APICallError",
		message: "Provider returned error",
		statusCode: 400,
		responseBody: JSON.stringify({
			error: {
				message: "Provider returned error",
				metadata: { raw: "IMAGE_SAFETY: blocked by safety settings" },
			},
		}),
	});
	assert.ok(wrappedInBody instanceof ContentBlockedError);
	assert.equal(wrappedInBody.class, "content_blocked");
	assert.equal(wrappedInBody.retryable, false);

	const finishFiltered = classifyError({
		message: "No content generated",
		finishReason: "content-filter",
	});
	assert.ok(finishFiltered instanceof ContentBlockedError);
	assert.equal(finishFiltered.retryable, false);
});

test("context_length_exceeded and invalid_request classify deterministic client/window limits as non-retryable", () => {
	const ctxErr = classifyError({
		message: "Provider returned error",
		statusCode: 400,
		responseBody:
			'{"error":{"code":"context_length_exceeded","message":"This model\'s maximum context length is 131072 tokens."}}',
	});
	assert.ok(ctxErr instanceof ContextLengthExceededError);
	assert.equal(ctxErr.class, "context_length_exceeded");
	assert.equal(ctxErr.retryable, false);

	const payload413 = classifyError({
		message: "Payload Too Large",
		statusCode: 413,
	});
	assert.ok(payload413 instanceof ContextLengthExceededError);
	assert.equal(payload413.retryable, false);

	const badImage = classifyError({
		message: "Unsupported image MIME type: image/tiff",
		statusCode: 400,
	});
	assert.ok(badImage instanceof InvalidRequestError);
	assert.equal(badImage.class, "invalid_request");
	assert.equal(badImage.retryable, false);
});

test("CDN, edge gateway, Envoy, and Node/Undici stream-drop errors classify into accurate retryable classes", () => {
	// Cloudflare WAF Error 1015 (arrives with HTTP 403 and isRetryable=false in SDKs)
	const cf1015 = classifyError({
		message: "Access denied",
		statusCode: 403,
		isRetryable: false,
		responseBody:
			"<html><title>Error 1015</title>You are being rate limited</html>",
	});
	assert.ok(cf1015 instanceof RateLimitedError);
	assert.equal(cf1015.class, "rate_limited");
	assert.equal(cf1015.retryable, true);

	// Cloudflare 524 origin timeout & Undici headers timeout
	const cf524 = classifyError({
		message: "Origin error",
		statusCode: 524,
		isRetryable: false,
	});
	assert.ok(cf524 instanceof AttemptTimeoutError);
	assert.equal(cf524.retryable, true);

	const undiciTimeout = classifyError({
		message: "fetch failed",
		cause: {
			message: "Headers Timeout Error",
			code: "UND_ERR_HEADERS_TIMEOUT",
		},
	});
	assert.ok(undiciTimeout instanceof AttemptTimeoutError);
	assert.equal(undiciTimeout.retryable, true);

	// Cloudflare 522 HTML & Anthropic/SSE overloaded_error inside HTTP 200 stream
	const sseOverloaded = classifyError({
		message: "Stream error",
		statusCode: 200,
		isRetryable: false,
		responseBody:
			'{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
	});
	assert.ok(sseOverloaded instanceof UpstreamServerError);
	assert.equal(sseOverloaded.class, "upstream_error");
	assert.equal(sseOverloaded.retryable, true);

	const envoyReset = classifyError(
		new Error(
			"upstream connect error or disconnect/reset before headers. reset reason: connection termination",
		),
	);
	assert.ok(envoyReset instanceof UpstreamServerError);
	assert.equal(envoyReset.retryable, true);

	// Node/Undici mid-stream CDN termination & HTTP/2 GOAWAY
	const terminated = classifyError(new TypeError("terminated"));
	assert.ok(terminated instanceof NetworkError);
	assert.equal(terminated.class, "network");
	assert.equal(terminated.retryable, true);

	const h2Goaway = classifyError({
		message: "request failed",
		cause: {
			code: "ERR_HTTP2_GOAWAY_SESSION",
			message: "The remote peer sent GOAWAY",
		},
	});
	assert.ok(h2Goaway instanceof NetworkError);
	assert.equal(h2Goaway.retryable, true);

	const noEndpoints = classifyError(
		new Error("No endpoints found matching your data policy and parameters"),
	);
	assert.ok(noEndpoints instanceof ProviderUnavailableError);
	assert.equal(noEndpoints.retryable, true);
});
