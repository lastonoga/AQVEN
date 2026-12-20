import assert from "node:assert/strict";
import test from "node:test";
import {
	AqvenConfigError,
	AqvenError,
	AqvenStateError,
	AqvenValidationError,
} from "@aqven/core";
import {
	PatternConfigError,
	PatternContractError,
	PatternExecutionError,
	ViolationsError,
	allowedEnum,
	promptedEnum,
	stepOutput,
} from "./index";

test("pattern error classes extend AqvenError hierarchy with undefined retryable defaults", () => {
	const cause = new TypeError("underlying");
	const cfg = new PatternConfigError("bad config", { cause });
	assert.ok(cfg instanceof PatternConfigError);
	assert.ok(cfg instanceof AqvenConfigError);
	assert.ok(cfg instanceof AqvenError);
	assert.ok(cfg instanceof Error);
	assert.equal(cfg.name, "PatternConfigError");
	assert.equal(cfg.code, "pattern_config_error");
	assert.equal(cfg.message, "bad config");
	assert.equal(cfg.cause, cause);
	assert.equal(cfg.retryable, undefined);
	assert.equal(cfg.isRetryable, undefined);

	const contract = new PatternContractError("bad contract");
	assert.ok(contract instanceof PatternContractError);
	assert.ok(contract instanceof AqvenValidationError);
	assert.ok(contract instanceof AqvenError);
	assert.equal(contract.name, "PatternContractError");
	assert.equal(contract.code, "pattern_contract_error");
	assert.equal(contract.retryable, undefined);
	assert.equal(contract.isRetryable, undefined);

	const exec = new PatternExecutionError("bad state");
	assert.ok(exec instanceof PatternExecutionError);
	assert.ok(exec instanceof AqvenStateError);
	assert.ok(exec instanceof AqvenError);
	assert.equal(exec.name, "PatternExecutionError");
	assert.equal(exec.code, "pattern_execution_error");
	assert.equal(exec.retryable, undefined);
	assert.equal(exec.isRetryable, undefined);

	const violations = new ViolationsError([
		{ check: "unique", detail: "duplicate id a" },
	]);
	assert.ok(violations instanceof ViolationsError);
	assert.ok(violations instanceof PatternContractError);
	assert.ok(violations instanceof AqvenValidationError);
	assert.ok(violations instanceof AqvenError);
	assert.equal(violations.name, "ViolationsError");
	assert.equal(violations.code, "pattern_contract_error");
	assert.equal(violations.violations.length, 1);
	assert.equal(violations.retryable, undefined);
	assert.equal(violations.isRetryable, undefined);
});

test("pattern helpers throw typed Pattern*Error subclasses preserving exact messages", () => {
	assert.throws(
		() => promptedEnum("Empty", []),
		(err: unknown) =>
			err instanceof PatternConfigError &&
			err.message === "promptedEnum requires at least one entry" &&
			err.isRetryable === undefined,
	);
	assert.throws(
		() => allowedEnum([]),
		(err: unknown) =>
			err instanceof PatternContractError &&
			err.message === "Allowed set cannot be empty" &&
			err.isRetryable === undefined,
	);
	assert.throws(
		() => stepOutput(undefined, "draft"),
		(err: unknown) =>
			err instanceof PatternExecutionError &&
			err.message === 'step "draft" produced no output' &&
			err.isRetryable === undefined,
	);
});
