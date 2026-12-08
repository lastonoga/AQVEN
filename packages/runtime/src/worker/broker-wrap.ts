/**
 * Worker Pod Model Broker Instrumentation & Durable Checkpoint Inspection.
 *
 * Wraps `LanguageModelV3.doGenerate` on discovered probes so every LLM call
 * inside an isolated Worker Pod acquires and releases slots through the
 * Controller's Central `LlmBroker` (`/internal/llm/*`), while preserving
 * `probe.sourceHash` and avoiding double-acquisition via `RemoteLlmQueue.runWithSlot`.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import type { ConcurrencyPolicy, RetryPolicyName } from "@aqven/core";
import type { Client } from "@libsql/client";
import type { RemoteLlmQueue } from "../controller/client";
import { PROBE_DIR_CANDIDATES } from "../journal-read/commands";
import { routeKeyOf } from "../llm-queue";
import { type ProbeDefinition, resolveProviderRouteKey } from "../runtime";

export function resolveWorkerProbesDir(
	explicitProbesDir: string | undefined,
	workspaceRoot: string,
): string {
	if (explicitProbesDir) {
		return path.resolve(workspaceRoot, explicitProbesDir);
	}
	if (process.env.PROBE_DIR) {
		return path.resolve(workspaceRoot, process.env.PROBE_DIR);
	}
	for (const candidate of PROBE_DIR_CANDIDATES) {
		const dir = path.resolve(workspaceRoot, candidate);
		if (existsSync(dir)) return dir;
	}
	return path.resolve(workspaceRoot, "probes");
}

export function toPolicyOverride(raw?: {
	concurrency?: string;
	retry?: string;
}): {
	concurrency?: ConcurrencyPolicy;
	retry?: RetryPolicyName;
} {
	return {
		...(raw?.concurrency
			? { concurrency: raw.concurrency as ConcurrencyPolicy }
			: {}),
		...(raw?.retry ? { retry: raw.retry as RetryPolicyName } : {}),
	};
}

function wrapModelWithRemoteBroker(
	rawModel: unknown,
	remoteQueue: RemoteLlmQueue,
	jobId: string,
	getRunId: () => string | undefined,
	providerOptions?: Record<string, unknown>,
): unknown {
	if (
		!rawModel ||
		typeof rawModel !== "object" ||
		typeof (rawModel as { doGenerate?: unknown }).doGenerate !== "function"
	) {
		return rawModel;
	}
	const modelObj = rawModel as Record<string, unknown> & {
		provider?: string;
		modelId?: string;
		settings?: Record<string, unknown>;
		doGenerate: (...args: unknown[]) => Promise<unknown>;
	};
	const modelLabel =
		typeof modelObj.modelId === "string" && modelObj.modelId.length > 0
			? modelObj.modelId
			: "custom";
	const providerKey = resolveProviderRouteKey({
		modelSettings: modelObj.settings,
		providerOptions,
		rawModelProvider: modelObj.provider,
		modelLabel,
	});
	const routeKey = routeKeyOf({ provider: providerKey, model: modelLabel });
	const origDoGenerate = modelObj.doGenerate.bind(modelObj);

	const wrapped = Object.create(
		Object.getPrototypeOf(modelObj),
		Object.getOwnPropertyDescriptors(modelObj),
	) as Record<string, unknown>;
	if (typeof modelObj.doStream === "function") {
		wrapped.doStream = (modelObj.doStream as (...a: never[]) => unknown).bind(
			modelObj,
		);
	}
	wrapped.doGenerate = (...args: unknown[]) =>
		remoteQueue.runWithSlot(routeKey, { jobId, runId: getRunId() }, () =>
			origDoGenerate(...args),
		);
	return wrapped;
}

function wrapAgentConfigModels(
	agentCfg: Record<string, unknown>,
	remoteQueue: RemoteLlmQueue,
	jobId: string,
	getRunId: () => string | undefined,
): Record<string, unknown> {
	if (
		typeof agentCfg.generateText === "function" ||
		!("model" in agentCfg) ||
		agentCfg.model === undefined
	) {
		return agentCfg;
	}
	const providerOpts =
		agentCfg.providerOptions && typeof agentCfg.providerOptions === "object"
			? (agentCfg.providerOptions as Record<string, unknown>)
			: undefined;

	if (Array.isArray(agentCfg.model)) {
		return {
			...agentCfg,
			model: agentCfg.model.map((entry: unknown) => {
				if (!entry || typeof entry !== "object" || !("model" in entry)) {
					return entry;
				}
				const rec = entry as Record<string, unknown>;
				return {
					...rec,
					model: wrapModelWithRemoteBroker(
						rec.model,
						remoteQueue,
						jobId,
						getRunId,
						(rec.providerOptions as Record<string, unknown> | undefined) ??
							providerOpts,
					),
				};
			}),
		};
	}

	return {
		...agentCfg,
		model: wrapModelWithRemoteBroker(
			agentCfg.model,
			remoteQueue,
			jobId,
			getRunId,
			providerOpts,
		),
	};
}

function wrapInferencesMap(
	inferences: Record<string, unknown> | undefined,
	remoteQueue: RemoteLlmQueue,
	jobId: string,
	getRunId: () => string | undefined,
): Record<string, unknown> | undefined {
	if (!inferences) return undefined;
	const out: Record<string, unknown> = {};
	for (const [key, spec] of Object.entries(inferences)) {
		if (
			spec &&
			typeof spec === "object" &&
			"agent" in spec &&
			(spec as { agent?: unknown }).agent &&
			typeof (spec as { agent: unknown }).agent === "object"
		) {
			const rec = spec as Record<string, unknown> & {
				agent: Record<string, unknown>;
			};
			out[key] = {
				...rec,
				agent: wrapAgentConfigModels(rec.agent, remoteQueue, jobId, getRunId),
			};
		} else {
			out[key] = spec;
		}
	}
	return out;
}

export function wrapProbeForRemoteBroker(
	probe: ProbeDefinition,
	remoteQueue: RemoteLlmQueue | null,
	jobId: string,
	getRunId: () => string | undefined,
): ProbeDefinition {
	if (!remoteQueue) return probe;
	const origBuild = probe.build;
	return {
		...probe,
		...(probe.inferences
			? {
					inferences: wrapInferencesMap(
						probe.inferences as Record<string, unknown>,
						remoteQueue,
						jobId,
						getRunId,
					) as never,
				}
			: {}),
		...(probe.workflow
			? {
					workflow: {
						...probe.workflow,
						...(probe.workflow.inferences
							? {
									inferences: wrapInferencesMap(
										probe.workflow.inferences as Record<string, unknown>,
										remoteQueue,
										jobId,
										getRunId,
									) as never,
								}
							: {}),
					},
				}
			: {}),
		...(typeof origBuild === "function"
			? {
					build: (ctx) =>
						origBuild({
							...ctx,
							agent: (cfg) =>
								ctx.agent(
									wrapAgentConfigModels(
										cfg as unknown as Record<string, unknown>,
										remoteQueue,
										jobId,
										getRunId,
									) as never,
								),
						}),
				}
			: {}),
	};
}

export async function inspectDurableCheckpointForRestart(
	client: Client,
	runId: string,
): Promise<"done" | "restartable" | "no_checkpoint"> {
	const runRes = await client.execute({
		sql: "SELECT status, workflow_execution_id FROM runs WHERE run_id = ? LIMIT 1",
		args: [runId],
	});
	const runRow = runRes.rows[0];
	if (!runRow) return "no_checkpoint";
	if (String(runRow.status) === "done") return "done";

	const tableRes = await client.execute(
		"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'voltagent_memory_workflow_states'",
	);
	if (Number(tableRes.rows[0]?.n ?? 0) === 0) return "no_checkpoint";

	const execId = runRow.workflow_execution_id
		? String(runRow.workflow_execution_id)
		: runId;
	const stateRes = await client.execute({
		sql: "SELECT status FROM voltagent_memory_workflow_states WHERE id = ? LIMIT 1",
		args: [execId],
	});
	const stateStatus = String(stateRes.rows[0]?.status ?? "");
	if (stateStatus === "running" || stateStatus === "completed") {
		if (
			String(runRow.status) !== "running" &&
			String(runRow.status) !== "evaluating"
		) {
			await client.execute({
				sql: "UPDATE runs SET status = 'running', finished_at = NULL WHERE run_id = ?",
				args: [runId],
			});
		}
		return "restartable";
	}
	return "no_checkpoint";
}
