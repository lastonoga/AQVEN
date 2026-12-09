/**
 * Pre-flight provider-agnostic batch readiness analysis for AQVEN
 * `PipelineDefinition`s (`$0`, zero network/LLM calls).
 */
import type {
	BatchStageMode,
	PipelineBatchReadinessReport,
	PipelineStageBatchReadiness,
	PipelineStageMediaFieldReport,
} from "@aqven/shared";
import type { AqvenConfig } from "../config";
import { nonEmptyString } from "../model-spec";
import type { InternalStageOp, PipelineDefinition } from "../pipeline";
import type { ProbeDefinition } from "../runtime";
import { evaluateMediaFieldOnTransport } from "./media-inspector";
import {
	type ExtractedModelRoute,
	inspectProbeForBatch,
} from "./probe-inspector";
import type { AqvenBatchConfig, BatchRouteRule, BatchTransport } from "./types";

function lookupTransportByKeyOrId(
	transports: Readonly<Record<string, BatchTransport>>,
	key: string,
): BatchTransport | undefined {
	if (Object.hasOwn(transports, key)) return transports[key];
	return Object.values(transports).find((transport) => transport.id === key);
}

function matchBatchRouteRule(
	routes: Readonly<Record<string, BatchRouteRule>> | undefined,
	route: ExtractedModelRoute,
): { matchedKey: string; rule: BatchRouteRule } | undefined {
	if (!routes) return undefined;
	const candidates: string[] = [];
	if (route.providerPin && route.modelId) {
		candidates.push(`${route.providerPin}|${route.modelId}`);
	}
	if (route.modelId) candidates.push(route.modelId);
	if (route.providerPin) candidates.push(route.providerPin);
	candidates.push("*");

	for (const key of candidates) {
		if (Object.hasOwn(routes, key) && routes[key]) {
			return { matchedKey: key, rule: routes[key] as BatchRouteRule };
		}
	}
	return undefined;
}

function resolveStageTransport(
	batchConfig: AqvenBatchConfig | undefined,
	defaultTransport: BatchTransport | undefined,
	modelRoutes: readonly ExtractedModelRoute[],
):
	| { kind: "ok"; transport: BatchTransport; matchedRule?: BatchRouteRule }
	| { kind: "no_config" }
	| { kind: "route_disabled"; routeKey: string }
	| { kind: "unknown_transport"; transportKey: string; routeKey: string } {
	const transports = batchConfig?.transports ?? {};
	if (Object.keys(transports).length === 0) return { kind: "no_config" };

	const probeRoutes =
		modelRoutes.length > 0 ? modelRoutes : ([{}] as ExtractedModelRoute[]);

	for (const modelRoute of probeRoutes) {
		const matched = matchBatchRouteRule(batchConfig?.routes, modelRoute);
		if (!matched) continue;
		if (matched.rule.enabled === false) {
			return { kind: "route_disabled", routeKey: matched.matchedKey };
		}
		if (nonEmptyString(matched.rule.transport)) {
			const explicitKey = matched.rule.transport as string;
			const resolved = lookupTransportByKeyOrId(transports, explicitKey);
			if (!resolved) {
				return {
					kind: "unknown_transport",
					transportKey: explicitKey,
					routeKey: matched.matchedKey,
				};
			}
			return { kind: "ok", transport: resolved, matchedRule: matched.rule };
		}
		if (defaultTransport) {
			return {
				kind: "ok",
				transport: defaultTransport,
				matchedRule: matched.rule,
			};
		}
	}

	return defaultTransport
		? { kind: "ok", transport: defaultTransport }
		: { kind: "no_config" };
}

/**
 * Statically verify whether every stage of a `PipelineDefinition` is ready for
 * asynchronous batch execution under `config?.batch`, classifying each stage's
 * `BatchStageMode` and checking `minBatchSize >= 2` and all Zod multimodal fields
 * against transport capabilities and `batch.stageMedia`.
 */
export function validatePipelineBatchReadiness(
	pipeline: PipelineDefinition,
	config?: AqvenConfig,
): PipelineBatchReadinessReport {
	const batchConfig = config?.batch;
	const transports = batchConfig?.transports ?? {};
	const transportEntries = Object.entries(transports);
	const batchConfigured = transportEntries.length > 0;
	const hasMediaStager = typeof batchConfig?.stageMedia === "function";
	const strictUnsupportedMedia = batchConfig?.onUnsupportedMedia === "error";

	const topLevelIssues: PipelineBatchReadinessReport["issues"] = [];

	if (
		batchConfig?.minBatchSize !== undefined &&
		(!Number.isInteger(batchConfig.minBatchSize) ||
			batchConfig.minBatchSize < 2)
	) {
		topLevelIssues.push({
			severity: "error",
			code: "batch-invalid-min-batch-size",
			message: `batch.minBatchSize (${String(batchConfig.minBatchSize)}) must be an integer >= 2; a single request must never be routed to async batch.`,
		});
	}

	let defaultTransport: BatchTransport | undefined;
	if (!batchConfigured) {
		topLevelIssues.push({
			severity: "error",
			code: "batch-not-configured",
			message:
				"No batch transports are registered in aqven.config.ts (batch.transports); configure at least one BatchTransport before running in batch mode.",
		});
	} else if (nonEmptyString(batchConfig?.defaultTransport)) {
		const key = batchConfig?.defaultTransport as string;
		const found = lookupTransportByKeyOrId(transports, key);
		if (!found) {
			topLevelIssues.push({
				severity: "error",
				code: "batch-unknown-default-transport",
				message: `batch.defaultTransport "${key}" does not match any entry in batch.transports (${Object.keys(transports).join(", ")}).`,
			});
		} else {
			defaultTransport = found;
		}
	} else {
		defaultTransport = transportEntries[0]?.[1];
	}

	const defaultTransportId = defaultTransport ? defaultTransport.id : null;
	const stages: PipelineStageBatchReadiness[] = [];

	const evaluateProbeStage = (
		stageId: string,
		probe: ProbeDefinition,
		explicitBatchDisabled: boolean,
	): PipelineStageBatchReadiness => {
		const inspected = inspectProbeForBatch(probe);
		const stageIssues: PipelineStageBatchReadiness["issues"] = [];

		if (inspected.inferenceCount === 0) {
			return {
				stageId,
				probeId: probe.id,
				mode: "non_llm_step",
				transportId: null,
				models: [],
				hasTools: false,
				mediaFields: [],
				issues: [],
			};
		}

		const evaluateDefaultMedia = (): PipelineStageMediaFieldReport[] =>
			inspected.mediaFields.map((field) =>
				defaultTransport
					? evaluateMediaFieldOnTransport(
							field,
							defaultTransport,
							hasMediaStager,
						)
					: {
							path: field.path,
							mediaType: field.mediaType,
							source: field.source,
							supportedInBatch: false,
							requiresMediaStager: false,
						},
			);

		if (explicitBatchDisabled) {
			return {
				stageId,
				probeId: probe.id,
				mode: "sync_disabled",
				transportId: null,
				models: inspected.models,
				hasTools: inspected.hasTools,
				mediaFields: evaluateDefaultMedia(),
				issues: [],
			};
		}

		if (inspected.hasTools) {
			return {
				stageId,
				probeId: probe.id,
				mode: "sync_tools",
				transportId: null,
				models: inspected.models,
				hasTools: true,
				mediaFields: evaluateDefaultMedia(),
				issues: [],
			};
		}

		const transportResolution = resolveStageTransport(
			batchConfig,
			defaultTransport,
			inspected.modelRoutes,
		);

		if (transportResolution.kind !== "ok") {
			const untargetedMedia: PipelineStageMediaFieldReport[] =
				inspected.mediaFields.map((field) => ({
					path: field.path,
					mediaType: field.mediaType,
					source: field.source,
					supportedInBatch: false,
					requiresMediaStager: false,
				}));

			if (transportResolution.kind === "no_config") {
				stageIssues.push({
					severity: "error",
					code: "batch-no-transport",
					message: `Stage "${stageId}" has no configured BatchTransport; register batch.transports in aqven.config.ts.`,
				});
			} else if (transportResolution.kind === "unknown_transport") {
				stageIssues.push({
					severity: "error",
					code: "batch-unknown-route-transport",
					message: `Stage "${stageId}" matched batch.routes["${transportResolution.routeKey}"] referencing unknown transport "${transportResolution.transportKey}".`,
				});
			} else {
				stageIssues.push({
					severity: strictUnsupportedMedia ? "error" : "warning",
					code: "batch-route-disabled",
					message: `Stage "${stageId}" disables batch execution via batch.routes["${transportResolution.routeKey}"].enabled=false and will execute on the sync queue.`,
				});
			}

			return {
				stageId,
				probeId: probe.id,
				mode: "sync_no_transport",
				transportId: null,
				models: inspected.models,
				hasTools: false,
				mediaFields: untargetedMedia,
				issues: stageIssues,
			};
		}

		const transport = transportResolution.transport;
		const evaluatedMedia = inspected.mediaFields.map((field) =>
			evaluateMediaFieldOnTransport(field, transport, hasMediaStager),
		);

		if (!transport.capabilities.structuredOutputs) {
			stageIssues.push({
				severity: "error",
				code: "batch-structured-outputs-unsupported",
				message: `Transport "${transport.id}" has capabilities.structuredOutputs=false, but AQVEN defineInference schemas on stage "${stageId}" require structured JSON outputs.`,
			});
		}

		if (typeof transport.supportsModel === "function") {
			for (const route of inspected.modelRoutes) {
				if (!route.modelId) continue;
				const matched = matchBatchRouteRule(batchConfig?.routes, route);
				const effectiveModelId = matched?.rule.batchModelId ?? route.modelId;
				const effectivePin = matched?.rule.providerPin ?? route.providerPin;
				const supportResult = transport.supportsModel(
					effectiveModelId,
					effectivePin,
				);
				if (typeof supportResult === "boolean") {
					if (!supportResult) {
						stageIssues.push({
							severity: "error",
							code: "batch-unsupported-model",
							message: `Transport "${transport.id}" does not support model "${effectiveModelId}"${effectivePin ? ` (provider "${effectivePin}")` : ""} on stage "${stageId}".`,
						});
					}
				} else if (
					supportResult &&
					typeof (supportResult as { catch?: unknown }).catch === "function"
				) {
					(supportResult as Promise<boolean>).catch(() => {});
				}
			}
		}

		if (inspected.hasCustomMessages && evaluatedMedia.length === 0) {
			stageIssues.push({
				severity: "warning",
				code: "batch-untyped-custom-messages",
				message: `Stage "${stageId}" defines a custom multimodal inference.messages builder without Zod media schema annotations (mediaUrl, mediaPath, mediaBase64, withContent).`,
			});
		}

		const unsupportedMedia = evaluatedMedia.filter((f) => !f.supportedInBatch);
		let mode: BatchStageMode = "batch";

		if (unsupportedMedia.length > 0) {
			mode = "sync_unsupported_media";
			const details =
				unsupportedMedia.length > 1 &&
				unsupportedMedia.every((f) => f.requiresMediaStager)
					? `Transport "${transport.id}" requires https:// URLs in batch mode (${unsupportedMedia.map((f) => `${f.path}: ${f.mediaType}, source="${f.source}"`).join(", ")}); configure batch.stageMedia in aqven.config.ts, use mediaUrl(), or let onUnsupportedMedia="fallback_sync" route this stage via sync queue.`
					: unsupportedMedia
							.map(
								(f) =>
									f.reason ??
									`${f.path} (${f.mediaType}, source="${f.source}") is unsupported on transport "${transport.id}"`,
							)
							.join(" ");
			stageIssues.push(
				strictUnsupportedMedia
					? {
							severity: "error",
							code: "batch-unsupported-media",
							message: `Stage "${stageId}" uses batch-incompatible media under onUnsupportedMedia="error": ${details}`,
						}
					: {
							severity: "warning",
							code: "batch-media-sync-fallback",
							message: `Stage "${stageId}" will fall back to the sync queue (onUnsupportedMedia="fallback_sync"): ${details}`,
						},
			);
		}

		return {
			stageId,
			probeId: probe.id,
			mode,
			transportId: transport.id,
			models: inspected.models,
			hasTools: false,
			mediaFields: evaluatedMedia,
			issues: stageIssues,
		};
	};

	const walkOps = (
		ops: readonly InternalStageOp[],
		prefix = "",
		inheritedBatchDisabled = false,
	): void => {
		for (const op of ops) {
			const stageId = prefix ? `${prefix}/${op.id}` : op.id;
			const opBatchDisabled =
				inheritedBatchDisabled || (op as { batch?: unknown }).batch === false;

			if (op.op === "step" || op.op === "barrier") {
				stages.push({
					stageId,
					mode: "non_llm_step",
					transportId: null,
					models: [],
					hasTools: false,
					mediaFields: [],
					issues: [],
				});
				continue;
			}
			if (op.op === "probe") {
				stages.push(evaluateProbeStage(stageId, op.probe, opBatchDisabled));
				continue;
			}
			if (op.op === "pipeline") {
				if (op.pipeline.stages.length === 0) {
					stages.push({
						stageId,
						mode: opBatchDisabled ? "sync_disabled" : "non_llm_step",
						transportId: null,
						models: [],
						hasTools: false,
						mediaFields: [],
						issues: [],
					});
				} else {
					walkOps(op.pipeline.stages, stageId, opBatchDisabled);
				}
				continue;
			}
			if (op.op === "all") {
				for (const branchOps of Object.values(op.branches)) {
					if (branchOps.length > 0) {
						walkOps(branchOps, prefix, opBatchDisabled);
					}
				}
			}
		}
	};

	walkOps(pipeline.stages);

	const combinedIssues: PipelineBatchReadinessReport["issues"] = [
		...topLevelIssues,
		...stages.flatMap((stage) =>
			stage.issues.map((issue) => ({
				stageId: stage.stageId,
				severity: issue.severity,
				code: issue.code,
				message: issue.message,
			})),
		),
	];

	return {
		pipelineId: pipeline.id,
		ready:
			batchConfigured && !combinedIssues.some((i) => i.severity === "error"),
		batchConfigured,
		defaultTransportId,
		stages,
		issues: combinedIssues,
	};
}
