import {
	PIPELINE_BARRIER_ERROR_POLICIES,
	PIPELINE_BARRIER_MODES,
	PIPELINE_EXECUTION_MODES,
	PIPELINE_STAGE_BARRIER_MODES,
	STAGE_CHECK_POLICIES,
} from "@aqven/db/enums";
import { inspectZodMediaFields } from "../batch-validate";
import type { ProbeDefinition } from "../runtime";
import type {
	InternalStageOp,
	PipelineDefinition,
	PipelineValidationDiagnostic,
	PipelineValidationResult,
} from "./types";

/** Collect all unique child probes referenced by a pipeline (recursively). */
export function collectPipelineProbes(
	pipeline: PipelineDefinition,
): ProbeDefinition[] {
	const map = new Map<string, ProbeDefinition>();
	const visit = (ops: readonly InternalStageOp[]) => {
		for (const op of ops) {
			if (op.op === "probe") {
				map.set(op.probe.id, op.probe);
			} else if (op.op === "pipeline") {
				visit(op.pipeline.stages);
			} else if (op.op === "all") {
				for (const branchOps of Object.values(op.branches)) {
					visit(branchOps);
				}
			}
		}
	};
	visit(pipeline.stages);
	return [...map.values()];
}

/** `$0` structural & contract validator for a `PipelineDefinition`. */
export function validatePipelineDefinition(
	pipeline: PipelineDefinition,
): PipelineValidationResult {
	const diagnostics: PipelineValidationDiagnostic[] = [];
	if (!pipeline.id.trim()) {
		diagnostics.push({
			code: "PIPELINE_EMPTY_ID",
			severity: "error",
			message: "Pipeline id must be non-empty",
		});
	}
	if (pipeline.stages.length === 0 || pipeline.graph.nodes.length === 0) {
		diagnostics.push({
			code: "PIPELINE_NO_STAGES",
			severity: "error",
			message: `Pipeline "${pipeline.id}" has zero stages`,
		});
	}
	if (
		pipeline.execution?.mode !== undefined &&
		!PIPELINE_EXECUTION_MODES.includes(pipeline.execution.mode)
	) {
		diagnostics.push({
			code: "PIPELINE_INVALID_MODE",
			severity: "error",
			message: `Unsupported execution.mode "${String(pipeline.execution.mode)}"`,
		});
	}
	if (
		pipeline.execution?.onCheckFail !== undefined &&
		!STAGE_CHECK_POLICIES.includes(pipeline.execution.onCheckFail)
	) {
		diagnostics.push({
			code: "PIPELINE_INVALID_CHECK_POLICY",
			severity: "error",
			message: `Unsupported execution.onCheckFail "${String(pipeline.execution.onCheckFail)}"`,
		});
	}
	if (
		pipeline.execution?.stageBarrier !== undefined &&
		!PIPELINE_STAGE_BARRIER_MODES.includes(pipeline.execution.stageBarrier)
	) {
		diagnostics.push({
			code: "PIPELINE_INVALID_STAGE_BARRIER",
			severity: "error",
			message: `Unsupported execution.stageBarrier "${String(pipeline.execution.stageBarrier)}"`,
		});
	}
	const seenIds = new Set<string>();
	for (const node of pipeline.graph.nodes) {
		if (seenIds.has(node.id)) {
			diagnostics.push({
				code: "PIPELINE_DUPLICATE_STAGE_ID",
				severity: "error",
				stageId: node.id,
				message: `Duplicate stage id "${node.id}" in pipeline "${pipeline.id}"; pass explicit { id } to disambiguate repeated probes`,
			});
		}
		seenIds.add(node.id);
	}
	if (pipeline.result) {
		for (const field of inspectZodMediaFields(pipeline.result)) {
			if (field.source === "base64" || field.source === "inline") {
				diagnostics.push({
					code: "PIPELINE_OUTPUT_INLINE_MEDIA_FORBIDDEN",
					severity: "error",
					message: `Pipeline "${pipeline.id}" result schema field "${field.path}" embeds inline binary/base64 media (${field.mediaType}); pass mediaPath() or mediaUrl() references instead`,
				});
			}
		}
	}
	const checkOps = (ops: readonly InternalStageOp[], prefix = "") => {
		for (const op of ops) {
			const stageId = prefix ? `${prefix}/${op.id}` : op.id;
			if (op.op === "probe") {
				if (!op.probe.workflow && typeof op.probe.build !== "function") {
					diagnostics.push({
						code: "PIPELINE_STAGE_MISSING_WORKFLOW",
						severity: "error",
						stageId,
						message: `Stage "${stageId}" references probe "${op.probe.id}" without workflow or build()`,
					});
				}
				const stageWf = op.probe.workflow as
					| {
							result?: unknown;
							suspendSchema?: unknown;
							resumeSchema?: unknown;
					  }
					| undefined;
				for (const [label, schema] of [
					["result", stageWf?.result],
					["suspendSchema", stageWf?.suspendSchema],
					["resumeSchema", stageWf?.resumeSchema],
				] as const) {
					if (!schema) continue;
					for (const field of inspectZodMediaFields(schema)) {
						if (field.source === "base64" || field.source === "inline") {
							diagnostics.push({
								code: "PIPELINE_STAGE_OUTPUT_INLINE_MEDIA_FORBIDDEN",
								severity: "error",
								stageId,
								message: `Stage "${stageId}" (probe "${op.probe.id}") ${label} field "${field.path}" embeds inline binary/base64 media (${field.mediaType}); persist media on disk/blobs and pass mediaPath() or mediaUrl() references instead`,
							});
						}
					}
				}
				if (!op.probe.evaluate) {
					diagnostics.push({
						code: "PIPELINE_STAGE_NO_EVALUATE",
						severity: "warning",
						stageId,
						message: `Stage "${stageId}" (probe "${op.probe.id}") has no evaluate checks/metrics`,
					});
				}
			} else if (op.op === "pipeline") {
				checkOps(op.pipeline.stages, stageId);
			} else if (op.op === "all") {
				if (Object.keys(op.branches).length === 0) {
					diagnostics.push({
						code: "PIPELINE_EMPTY_AND_ALL",
						severity: "error",
						stageId,
						message: `andAll "${stageId}" declares zero branches`,
					});
				}
				for (const branchOps of Object.values(op.branches)) {
					checkOps(branchOps, prefix);
				}
			} else if (op.op === "barrier") {
				if (!op.id.trim()) {
					diagnostics.push({
						code: "PIPELINE_EMPTY_BARRIER_ID",
						severity: "error",
						message: "Barrier id must be non-empty",
					});
				}
				if (!PIPELINE_BARRIER_MODES.includes(op.mode)) {
					diagnostics.push({
						code: "PIPELINE_INVALID_BARRIER_MODE",
						severity: "error",
						stageId,
						message: `Unsupported barrier mode "${String(op.mode)}" on "${stageId}"`,
					});
				}
				if (!PIPELINE_BARRIER_ERROR_POLICIES.includes(op.onErrors)) {
					diagnostics.push({
						code: "PIPELINE_INVALID_BARRIER_ERROR_POLICY",
						severity: "error",
						stageId,
						message: `Unsupported barrier onErrors "${String(op.onErrors)}" on "${stageId}"`,
					});
				}
			}
		}
	};
	checkOps(pipeline.stages);

	return {
		pipelineId: pipeline.id,
		valid: !diagnostics.some((d) => d.severity === "error"),
		stageCount: pipeline.graph.nodes.length,
		diagnostics,
	};
}
