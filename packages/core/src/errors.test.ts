import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AbortRunError,
	AttemptTimeoutError,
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
