import assert from "node:assert/strict";
import test from "node:test";
import {
	AqvenConfigError,
	AqvenError,
	AqvenNotFoundError,
	AqvenStateError,
	AqvenTransportError,
	AqvenValidationError,
	InvalidRequestError,
	RateLimitedError,
} from "@aqven/core";
import { ApiError } from "./api/routes";
import { BatchPendingSignal } from "./batch/context";
import { ControllerRpcError } from "./controller/client";
import { ControllerLeaseHeldError } from "./controller/daemon";
import {
	BatchExecutionError,
	CheckpointHashMismatchError,
	CheckpointStateError,
	ControllerTransportError,
	DefinitionNotFoundError,
	EmptyPipelineItemsError,
	InvalidPipelineStageError,
	McpProtocolError,
	NonRetryableJobError,
	PipelineMismatchError,
	PipelineRetryConflictError,
	RunNotReplayableError,
	RuntimeConfigError,
	RuntimeStateError,
	RuntimeValidationError,
	SimulationError,
	SmokeGateError,
	httpStatusForJobErrorCode,
	isRuntimeJobErrorCode,
} from "./errors";
import { JournalCliError } from "./journal-read/errors";
import { JobCancelledError } from "./llm/broker";
import { PartitionExtractionError } from "./partition";
import { StageBlockedError } from "./pipeline/types";
import {
	AmbiguousEntityIdError,
	EntityNotFoundError,
	InvalidEntityIdError,
	TerminalRunError,
} from "./repositories";
import { RunGoldenRecomputeConflictError } from "./ui-actions";
import { classifyPermanentJobError } from "./worker/entry";

test("NonRetryableJobError hierarchy exposes instanceof, code, and deterministic HTTP status", () => {
	const instances: Array<{
		err: NonRetryableJobError;
		expectedCode: string;
		expectedStatus: 400 | 404 | 409;
	}> = [
		{
			err: new SmokeGateError("alpha.probe"),
			expectedCode: "smoke_gate",
			expectedStatus: 409,
		},
		{
			err: new DefinitionNotFoundError("probe", "alpha.probe"),
			expectedCode: "definition_not_found",
			expectedStatus: 404,
		},
		{
			err: new CheckpointHashMismatchError(
				"hash-a",
				"hash-b",
				"probe_hash mismatch",
			),
			expectedCode: "hash_mismatch",
			expectedStatus: 409,
		},
		{
			err: new InvalidPipelineStageError(
				"alpha.pipe",
				"bad-stage",
				"Stage not found",
			),
			expectedCode: "invalid_stage",
			expectedStatus: 400,
		},
		{
			err: new EmptyPipelineItemsError("alpha.pipe", "ds.json"),
			expectedCode: "empty_dataset_items",
			expectedStatus: 400,
		},
		{
			err: new PipelineRetryConflictError("pr-1", "currently running"),
			expectedCode: "retry_conflict",
			expectedStatus: 409,
		},
		{
			err: new PipelineMismatchError("pr-1", "wrong pipeline"),
			expectedCode: "pipeline_mismatch",
			expectedStatus: 400,
		},
		{
			err: new RunNotReplayableError("run is not replayable", "run-1"),
			expectedCode: "not_replayable",
			expectedStatus: 400,
		},
	];

	for (const { err, expectedCode, expectedStatus } of instances) {
		assert.ok(err instanceof Error);
		assert.ok(err instanceof AqvenError);
		assert.ok(err instanceof NonRetryableJobError);
		assert.equal(err.retryable, false);
		assert.equal(err.isRetryable, false);
		assert.equal(err.code, expectedCode);
		assert.equal(err.httpStatus, expectedStatus);
		assert.ok(isRuntimeJobErrorCode(err.code));
		assert.equal(httpStatusForJobErrorCode(err.code), expectedStatus);
	}
});

test("Runtime AqvenError subclasses preserve retryable=undefined and transient CrashLoopBackOff semantics", () => {
	const domainErrors: Array<{
		err: AqvenError;
		expectedCode: string;
		expectedParent: abstract new (...args: never[]) => AqvenError;
	}> = [
		{
			err: new RuntimeConfigError("bad port"),
			expectedCode: "runtime_config_error",
			expectedParent: AqvenConfigError,
		},
		{
			err: new RuntimeValidationError("bad field"),
			expectedCode: "runtime_validation_error",
			expectedParent: AqvenValidationError,
		},
		{
			err: new RuntimeStateError("bad state"),
			expectedCode: "runtime_state_error",
			expectedParent: AqvenStateError,
		},
		{
			err: new CheckpointStateError("missing checkpoint"),
			expectedCode: "checkpoint_state_error",
			expectedParent: AqvenStateError,
		},
		{
			err: new BatchExecutionError("batch failed"),
			expectedCode: "batch_execution_error",
			expectedParent: AqvenError,
		},
		{
			err: new ControllerTransportError("rpc timeout"),
			expectedCode: "controller_transport_error",
			expectedParent: AqvenTransportError,
		},
		{
			err: new McpProtocolError("codec missing"),
			expectedCode: "mcp_protocol_error",
			expectedParent: AqvenValidationError,
		},
		{
			err: new SimulationError("chaos: provider failure (selftest)"),
			expectedCode: "simulation_error",
			expectedParent: AqvenError,
		},
	];

	for (const { err, expectedCode, expectedParent } of domainErrors) {
		assert.ok(err instanceof Error);
		assert.ok(err instanceof AqvenError);
		assert.ok(err instanceof expectedParent);
		assert.equal(err.code, expectedCode);
		assert.equal(err.retryable, undefined);
		assert.equal(err.isRetryable, undefined);
		assert.deepEqual(classifyPermanentJobError(err), { permanent: false });
	}

	// Verify standalone runtime custom error classes all inherit from AqvenError:
	const apiErr = new ApiError(409, "conflict", { code: "CUSTOM_CONFLICT" });
	assert.ok(apiErr instanceof AqvenError);
	assert.equal(apiErr.name, "ApiError");
	assert.equal(apiErr.status, 409);
	assert.equal(apiErr.code, "CUSTOM_CONFLICT");

	const rpcWithoutCode = new ControllerRpcError(500, "boom");
	assert.ok(rpcWithoutCode instanceof AqvenTransportError);
	assert.equal(rpcWithoutCode.name, "ControllerRpcError");
	assert.equal(rpcWithoutCode.status, 500);
	assert.equal(rpcWithoutCode.code, "");

	const rpcWithCode = new ControllerRpcError(409, "mismatch", "hash_mismatch");
	assert.equal(rpcWithCode.code, "hash_mismatch");

	const leaseErr = new ControllerLeaseHeldError(1234, "ctl-1");
	assert.ok(leaseErr instanceof AqvenStateError);
	assert.equal(leaseErr.name, "ControllerLeaseHeldError");

	const signal = new BatchPendingSignal("stage-a", "hash-1");
	assert.ok(signal instanceof AqvenError);
	assert.equal(signal.name, "AbortError");
	assert.equal(signal.message, "WORKFLOW_CANCELLED");
	assert.equal(signal.isRetryable, false);

	assert.ok(
		new EntityNotFoundError("run", "r-1") instanceof AqvenNotFoundError,
	);
	assert.ok(new InvalidEntityIdError("run") instanceof AqvenValidationError);
	assert.ok(
		new AmbiguousEntityIdError("run", "a", ["a1", "a2"]) instanceof
			AqvenValidationError,
	);
	assert.ok(new TerminalRunError("r-1", "done") instanceof AqvenStateError);
	assert.ok(new JobCancelledError("j-1") instanceof AqvenStateError);
	assert.ok(new StageBlockedError("s-1", ["c-1"]) instanceof AqvenStateError);
	assert.ok(
		new PartitionExtractionError("invalid_shape", "bad") instanceof
			AqvenValidationError,
	);
	assert.ok(new JournalCliError("not_found", "missing") instanceof AqvenError);
	assert.ok(
		new RunGoldenRecomputeConflictError("r-1") instanceof AqvenStateError,
	);
});

test("classifyPermanentJobError uses instanceof without message-string regexes", () => {
	assert.deepEqual(
		classifyPermanentJobError(new SmokeGateError("alpha.probe")),
		{ permanent: true, code: "smoke_gate" },
	);
	assert.deepEqual(
		classifyPermanentJobError(
			new DefinitionNotFoundError("pipeline", "alpha.pipe"),
		),
		{ permanent: true, code: "definition_not_found" },
	);
	assert.deepEqual(
		classifyPermanentJobError(
			new CheckpointHashMismatchError("h1", "h2", "hash mismatch"),
		),
		{ permanent: true, code: "hash_mismatch" },
	);
	assert.deepEqual(
		classifyPermanentJobError(new EntityNotFoundError("run", "r-1")),
		{ permanent: true, code: "not_found" },
	);
	assert.deepEqual(classifyPermanentJobError(new InvalidEntityIdError("run")), {
		permanent: true,
		code: "invalid_argument",
	});
	assert.deepEqual(
		classifyPermanentJobError(
			new AmbiguousEntityIdError("run", "abc", ["abc1", "abc2"]),
		),
		{ permanent: true, code: "ambiguous_id" },
	);
	assert.deepEqual(
		classifyPermanentJobError(new TerminalRunError("r-1", "done")),
		{ permanent: true, code: "terminal_run" },
	);
	assert.deepEqual(classifyPermanentJobError(new JobCancelledError("job-1")), {
		permanent: true,
		code: "cancelled",
	});
	assert.deepEqual(
		classifyPermanentJobError(
			new InvalidRequestError({
				class: "invalid_request",
				retryable: false,
				message: "bad schema",
				causeChain: [],
			}),
		),
		{ permanent: true, code: "invalid_request" },
	);

	// Retryable PlatformError, SQLite lock errors, and plain Error instances (even with matching words!) stay transient:
	assert.deepEqual(
		classifyPermanentJobError(
			new RateLimitedError({
				class: "rate_limited",
				retryable: true,
				message: "429 too many requests",
				causeChain: [],
			}),
		),
		{ permanent: false },
	);
	const sqliteBusy = Object.assign(
		new Error("SQLITE_BUSY: database is locked"),
		{
			code: "SQLITE_BUSY",
		},
	);
	assert.deepEqual(classifyPermanentJobError(sqliteBusy), { permanent: false });
	assert.deepEqual(
		classifyPermanentJobError(new Error('Unknown probe "spoofed-plain-error"')),
		{ permanent: false },
	);
});
