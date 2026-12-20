/**
 * Typed domain, validation, precondition, and checkpoint contract errors for
 * `@aqven/runtime` execution, pipelines, and Orchestrator Worker Pods.
 *
 * Replaces brittle `error.message` regex/substring heuristics with `instanceof`
 * checks in-process and structured `RuntimeJobErrorCode` values across IPC/RPC.
 */

import {
	AqvenConfigError,
	AqvenError,
	type AqvenErrorOptions,
	AqvenStateError,
	AqvenTransportError,
	AqvenValidationError,
} from "@aqven/core";

export const RUNTIME_JOB_ERROR_CODES = [
	"smoke_gate",
	"definition_not_found",
	"entity_not_found",
	"not_found",
	"invalid_argument",
	"ambiguous_id",
	"terminal_run",
	"hash_mismatch",
	"invalid_stage",
	"empty_dataset_items",
	"retry_conflict",
	"not_replayable",
	"pipeline_mismatch",
] as const;

export type RuntimeJobErrorCode = (typeof RUNTIME_JOB_ERROR_CODES)[number];

export function isRuntimeJobErrorCode(
	value: unknown,
): value is RuntimeJobErrorCode {
	return (
		typeof value === "string" &&
		(RUNTIME_JOB_ERROR_CODES as readonly string[]).includes(value)
	);
}

export function httpStatusForJobErrorCode(
	code: RuntimeJobErrorCode,
): 400 | 404 | 409 {
	switch (code) {
		case "definition_not_found":
		case "entity_not_found":
		case "not_found":
			return 404;
		case "smoke_gate":
		case "hash_mismatch":
		case "retry_conflict":
		case "terminal_run":
			return 409;
		case "invalid_argument":
		case "ambiguous_id":
		case "invalid_stage":
		case "empty_dataset_items":
		case "not_replayable":
		case "pipeline_mismatch":
			return 400;
	}
}

/**
 * Base class for deterministic domain, definition, checkpoint, and precondition
 * errors that cannot recover by respawning an Orchestrator Worker Pod.
 */
export class NonRetryableJobError extends AqvenError {
	declare readonly retryable: false;
	declare readonly isRetryable: false;
	declare readonly code: RuntimeJobErrorCode;
	declare readonly httpStatus: 400 | 404 | 409;

	constructor(
		code: RuntimeJobErrorCode,
		message: string,
		options?: { httpStatus?: 400 | 404 | 409; cause?: unknown },
	) {
		const httpStatus = options?.httpStatus ?? httpStatusForJobErrorCode(code);
		super(code, message, {
			retryable: false,
			httpStatus,
			...(options?.cause !== undefined ? { cause: options.cause } : {}),
		});
	}
}

export class SmokeGateError extends NonRetryableJobError {
	readonly targetId: string;

	constructor(probeId: string) {
		super(
			"smoke_gate",
			`Full run of "${probeId}" is blocked: no done smoke run exists for this probe_hash. Run a smoke first, or pass --force (it will be recorded).`,
			{ httpStatus: 409 },
		);
		this.targetId = probeId;
	}
}

export class DefinitionNotFoundError extends NonRetryableJobError {
	readonly kind: "probe" | "pipeline";
	readonly definitionId: string;

	constructor(
		kind: "probe" | "pipeline",
		definitionId: string,
		message?: string,
	) {
		super(
			"definition_not_found",
			message ?? `Unknown ${kind} "${definitionId}"`,
			{ httpStatus: 404 },
		);
		this.kind = kind;
		this.definitionId = definitionId;
	}
}

export class CheckpointHashMismatchError extends NonRetryableJobError {
	readonly storedHash: string;
	readonly liveHash: string;

	constructor(storedHash: string, liveHash: string, message: string) {
		super("hash_mismatch", message, { httpStatus: 409 });
		this.storedHash = storedHash;
		this.liveHash = liveHash;
	}
}

export class InvalidPipelineStageError extends NonRetryableJobError {
	readonly pipelineId: string;
	readonly stageId: string;

	constructor(pipelineId: string, stageId: string, message: string) {
		super("invalid_stage", message, { httpStatus: 400 });
		this.pipelineId = pipelineId;
		this.stageId = stageId;
	}
}

export class EmptyPipelineItemsError extends NonRetryableJobError {
	readonly pipelineId: string;
	readonly datasetRef: string;

	constructor(pipelineId: string, datasetRef: string, message?: string) {
		super(
			"empty_dataset_items",
			message ??
				`Pipeline "${pipelineId}" prepared 0 items from "${datasetRef}"`,
			{ httpStatus: 400 },
		);
		this.pipelineId = pipelineId;
		this.datasetRef = datasetRef;
	}
}

export class PipelineRetryConflictError extends NonRetryableJobError {
	readonly pipelineRunId: string;

	constructor(
		pipelineRunId: string,
		message: string,
		httpStatus: 400 | 409 = 409,
	) {
		super("retry_conflict", message, { httpStatus });
		this.pipelineRunId = pipelineRunId;
	}
}

export class PipelineMismatchError extends NonRetryableJobError {
	readonly pipelineRunId: string;

	constructor(pipelineRunId: string, message: string) {
		super("pipeline_mismatch", message, { httpStatus: 400 });
		this.pipelineRunId = pipelineRunId;
	}
}

export class RunNotReplayableError extends NonRetryableJobError {
	readonly runId?: string;

	constructor(message: string, runId?: string) {
		super("not_replayable", message, { httpStatus: 400 });
		this.runId = runId;
	}
}

export class RuntimeConfigError extends AqvenConfigError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "runtime_config_error", ...options });
	}
}

export class RuntimeValidationError extends AqvenValidationError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "runtime_validation_error", ...options });
	}
}

export class RuntimeStateError extends AqvenStateError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "runtime_state_error", ...options });
	}
}

export class CheckpointStateError extends AqvenStateError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "checkpoint_state_error", ...options });
	}
}

export class BatchExecutionError extends AqvenError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(options?.code ?? "batch_execution_error", message, options);
	}
}

export class ControllerTransportError extends AqvenTransportError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "controller_transport_error", ...options });
	}
}

export class McpProtocolError extends AqvenValidationError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(message, { code: "mcp_protocol_error", ...options });
	}
}

export class SimulationError extends AqvenError {
	constructor(message: string, options?: AqvenErrorOptions) {
		super(options?.code ?? "simulation_error", message, options);
	}
}
