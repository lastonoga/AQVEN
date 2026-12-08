import { execSync } from "node:child_process";
import path from "node:path";
import {
	contentHash,
	currentScope,
	stableStringify,
	withScope,
} from "@aqven/core";
import {
	AttemptTimeoutError,
	type ConcurrencyPolicy,
	PlatformError,
	type ResolvedPolicy,
	type RetryPolicyName,
	classifyError,
	resolvePolicy,
} from "@aqven/core";
import { DEFAULT_DB_URL, createPlatformDb } from "@aqven/db";
import { bindJournalCall, createJournalHooks } from "@aqven/journal";
import {
	Journal,
	type RunKind,
	type RunStatus,
	type RunSuspensionSnapshot,
} from "@aqven/journal";
import {
	AQVEN_AGENT_META_KEY,
	createStepSuspendController,
	deduplicateTools,
	defineInference,
} from "@aqven/patterns";
import type {
	AqvenAgentMeta,
	DatasetRef,
	DeclarativeSubAgentEntry,
	PlatformAgentConfig,
	ToolLike,
} from "@aqven/patterns";
import { createWorkflowChain } from "@aqven/patterns";
import type {
	DefinedWorkflow,
	WorkflowResources,
	WorkflowStabilityConfig,
} from "@aqven/patterns";
import type {
	GoldenTargets,
	MetricKind,
	MetricPolarity,
	MetricTarget,
	MetricUnit,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import {
	Agent,
	type AgentHooks,
	ModelProviderRegistry,
	type ObservabilityStorageAdapter,
	type PrepareStep,
	type SubAgentConfig,
	VoltAgent,
	WorkflowRegistry,
	type WorkflowStateEntry,
	createSubagent,
	createVoltAgentObservability,
} from "@voltagent/core";
import { createPinoLogger } from "@voltagent/logger";
import { z } from "zod";
import {
	BatchPendingSignal,
	convertCallOptionsToBatchRequest,
	currentBatchStageContext,
	findCompletedBatchItem,
	hasActiveToolsInCallOptions,
	isBatchPendingSignal,
	resolveBatchRoute,
} from "./batch-engine";
import * as configMod from "./config";
import {
	type AqvenConfig,
	type Embedder,
	type EmbeddingAdapterLike,
	loadAqvenConfig,
	projectEmbedderOf,
	queueOptionsOf,
	resolveWorkflowMaxInFlight,
} from "./config";
import { probeContractSnapshot } from "./contract-snapshot";
import { createDbEmbeddingCache } from "./embedding-cache";
import { serializeWorkflowGraph } from "./graph";
import { createCachedEmbedder, createLifecycleRegistry } from "./lifecycle";
import { LlmQueue, type LlmQueueOptions, routeKeyOf } from "./llm-queue";
import {
	type ResolveProviderRouteInput,
	extractProviderFromOptions,
	extractRequestedModelId,
	extractSubProviderPin,
	isLanguageModelInstance,
	isLiveLanguageModelInstance,
	nonEmptyString,
	resolveProviderRouteKey,
	serializeModelSpec,
	summarizeModelDisplayLabel,
	synthesizeDisplayProviderOptions,
} from "./model-spec";
import {
	currentOperatorGuidance,
	hasActiveOperatorGuidance,
	injectOperatorGuidanceIntoModelMessages,
	withOperatorGuidance,
} from "./operator-guidance";
import { type RestartLease, acquireRestartLease } from "./restart-lease";

export {
	extractProviderFromOptions,
	extractSubProviderPin,
	resolveProviderRouteKey,
	serializeModelSpec,
	type ResolveProviderRouteInput,
};

const SYSTEM_APPEND_KEY = Symbol.for("aqven.agent.systemAppend");

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainObjectLiteral(
	value: unknown,
): value is Record<string, unknown> {
	if (!isPlainRecord(value)) return false;
	const proto = Object.getPrototypeOf(value) as unknown;
	return proto === Object.prototype || proto === null;
}

function deepMergeProviderRecords(
	base: Record<string, unknown>,
	override: Record<string, unknown>,
): Record<string, unknown> {
	const result: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(override)) {
		const prev = result[key];
		if (isPlainObjectLiteral(prev) && isPlainObjectLiteral(value)) {
			result[key] = deepMergeProviderRecords(prev, value);
		} else {
			result[key] = value;
		}
	}
	return result;
}

function mergeProviderOptions(
	base: Record<string, unknown> | undefined,
	override: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!base && !override) return undefined;
	if (!base) return override;
	if (!override) return base;
	return deepMergeProviderRecords(base, override);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

function isAgentInstance(value: unknown): value is Agent {
	return (
		!!value &&
		typeof value === "object" &&
		typeof (value as { generateText?: unknown }).generateText === "function"
	);
}

interface InheritedAgentDefaults {
	modelOverride?: string;
	defaultMaxRetries?: number;
	defaultRetryPolicy?: RetryPolicyName;
}

/**
 * Compose platform journal hooks with user-supplied `AgentHooks` so:
 * - `onPrepareMessages` chains `{ messages }` transformations;
 * - `onPrepareModelMessages` runs user transformations first, then journals the
 *   final `modelMessages` actually sent to the provider;
 * - `onToolEnd` / `onToolError` journal first, then return user `{ output }` overrides;
 * - `onHandoffComplete` journals first, leaving `args.bail` untouched for user hooks;
 * - all other lifecycle hooks run journal observation first, then user hooks.
 */
function composeAgentHooks(
	journalHooks: AgentHooks,
	rawUserHooks: AgentHooks | Record<string, unknown> | undefined,
): AgentHooks {
	if (!rawUserHooks) return { ...journalHooks };
	const userHooks = rawUserHooks as AgentHooks & Record<string, unknown>;
	const merged: Record<string, unknown> = { ...journalHooks };

	for (const [name, hook] of Object.entries(userHooks)) {
		if (typeof hook !== "function") continue;
		const ours = merged[name] as ((...args: unknown[]) => unknown) | undefined;
		if (!ours) {
			merged[name] = hook;
			continue;
		}
		if (name === "onPrepareMessages") {
			const basePrepare = journalHooks.onPrepareMessages;
			const userPrepare = userHooks.onPrepareMessages;
			if (basePrepare && userPrepare) {
				merged.onPrepareMessages = async (
					args: Parameters<NonNullable<AgentHooks["onPrepareMessages"]>>[0],
				) => {
					const baseRes = await basePrepare(args);
					const nextMessages = baseRes?.messages ?? args.messages;
					const userRes = await userPrepare({
						...args,
						messages: nextMessages,
					});
					if (userRes?.messages) return { messages: userRes.messages };
					if (baseRes?.messages) return { messages: baseRes.messages };
					return {};
				};
			}
			continue;
		}
		if (name === "onPrepareModelMessages") {
			const basePrepareModel = journalHooks.onPrepareModelMessages;
			const userPrepareModel = userHooks.onPrepareModelMessages;
			if (basePrepareModel && userPrepareModel) {
				merged.onPrepareModelMessages = async (
					args: Parameters<
						NonNullable<AgentHooks["onPrepareModelMessages"]>
					>[0],
				) => {
					const userRes = await userPrepareModel(args);
					const finalMessages = userRes?.modelMessages ?? args.modelMessages;
					const baseRes = await basePrepareModel({
						...args,
						modelMessages: finalMessages,
					});
					if (baseRes?.modelMessages) {
						return { modelMessages: baseRes.modelMessages };
					}
					return userRes?.modelMessages ? { modelMessages: finalMessages } : {};
				};
			}
			continue;
		}
		if (name === "onToolEnd") {
			const baseToolEnd = journalHooks.onToolEnd;
			const userToolEnd = userHooks.onToolEnd;
			if (baseToolEnd && userToolEnd) {
				merged.onToolEnd = async (
					args: Parameters<NonNullable<AgentHooks["onToolEnd"]>>[0],
				) => {
					await baseToolEnd(args);
					return await userToolEnd(args);
				};
			}
			continue;
		}
		merged[name] = async (...args: unknown[]) => {
			await ours(...args);
			return await (hook as (...a: unknown[]) => unknown)(...args);
		};
	}

	return merged as AgentHooks;
}

const noopObservabilityStorage: ObservabilityStorageAdapter & {
	destroy(): void;
} = {
	addSpan: async () => {},
	updateSpan: async () => {},
	getSpan: async () => null,
	getTrace: async () => [],
	listTraces: async () => [],
	saveLogRecord: async () => {},
	getLogsByTraceId: async () => [],
	getLogsBySpanId: async () => [],
	queryLogs: async () => [],
	deleteOldSpans: async () => 0,
	deleteOldLogs: async () => 0,
	clear: async () => {},
	destroy: () => {},
	getInfo: () => ({
		adapter: "noop",
		displayName: "No-op Observability Adapter",
		persistent: false,
	}),
};
import { PlatformWorkflowMemory } from "./workflow-memory";

export type { PlatformAgentConfig } from "@aqven/patterns";

/** Minimal shape of a runnable workflow chain (structural, VoltAgent-compatible).
 * The runner executes the durable workflow returned by toWorkflow(), not this
 * schema-specific run method. `never` therefore keeps the erased boundary
 * assignable from every typed chain without pretending arbitrary input is safe.
 */
export interface RunnableChain {
	id?: unknown;
	config?: { id?: unknown };
	steps?: unknown;
	run: (input: never) => Promise<{ result?: unknown }>;
}

interface DurableExecutionResult {
	executionId: string;
	status: string;
	result: unknown;
	error?: unknown;
	suspension?: {
		suspendedAt?: Date | string;
		reason?: string;
		stepIndex?: number;
		suspendData?: unknown;
	};
}

interface DurableWorkflow {
	id: string;
	steps: Array<{ id: string }>;
	run: (
		input: unknown,
		options: {
			executionId: string;
			checkpointInterval: number;
			suspendController?: unknown;
		},
	) => Promise<DurableExecutionResult>;
	timeTravel: (options: {
		executionId: string;
		stepId: string;
		inputData?: unknown;
	}) => Promise<DurableExecutionResult>;
	restart: (executionId: string) => Promise<DurableExecutionResult>;
}

type DurableChain = RunnableChain & { toWorkflow: () => DurableWorkflow };

export interface ProbeBuildContext {
	/** Only way to create an agent inside a probe: journaled + registered. */
	agent: (config: PlatformAgentConfig) => Agent;
	/** Declared inferences, materialized (defineInference per entry). */
	inferences: Record<string, unknown>;
	policy: ResolvedPolicy;
}

export interface ProbeEvaluateContext {
	journal: Journal;
	runId: string;
	result: unknown;
	input?: unknown;
	embedder?: Embedder;
}

export type { DefinedWorkflow as WorkflowDefinition } from "@aqven/patterns";

export interface ProbeDefinition<TInput = unknown, TResult = unknown> {
	/** Phantom type carrier for compile-time pipeline composition (`definePipeline`). */
	readonly __types?: {
		readonly input: TInput;
		readonly result: TResult;
	};
	id: string;
	version: number | string;
	description?: string;
	/** Optional definition kind override (used by first-class `definePipeline`). */
	definitionKind?: "probe" | "pipeline";
	/** Optional custom static DAG topology stored on `definitions.graph_json` (used by `definePipeline`). */
	customGraph?: unknown;
	/** sha256 of every .ts file in the probe folder (set by the registry):
	 * any prompt/schema/logic change — new hash. The contract «edit the
	 * prompt → new probe_hash» holds for every probe form. */
	sourceHash?: string;
	/** Hash-safe declarative contract metadata loaded from a `checks.json`
	 *  sidecar in the probe folder (owner @580: declare checks desc/rule/
	 *  threshold WITHOUT editing probe.ts — a .json sidecar is not part of
	 *  sourceHash, so probe_hash/computation stay byte-identical). Merged into
	 *  the definition contract snapshot at registration by check name. */
	contractMeta?: {
		checks?: Array<{
			name: string;
			desc?: string;
			rule?: string;
			threshold?: string;
		}>;
		metrics?: Array<{
			name: string;
			desc?: string;
			formula?: string;
			kind?: MetricKind;
			unit?: MetricUnit | (string & {});
			polarity?: MetricPolarity;
			target?: number | MetricTarget;
			primary?: boolean;
			headlineKey?: string;
		}>;
	};
	/**
	 * The reusable workflow (business logic: agents, prompts, inferences,
	 * chain). The probe is the experiment wrapper around it: id/version +
	 * evaluate. One of workflow/build is required.
	 */
	workflow?: DefinedWorkflow<never>;
	/** Declarative inferences of the probe (materialized into ctx.inferences). */
	inferences?: Record<string, unknown>;
	defaultPolicy?: {
		concurrency?: ConcurrencyPolicy;
		retry?: RetryPolicyName;
	};
	build?: (ctx: ProbeBuildContext) => RunnableChain;
	/**
	 * Content snapshot for probe_hash (architecture principle 3: change the
	 * prompt → new hash). Builders provide a declarative snapshot including
	 * agent instructions/models, step configs and serialized callbacks.
	 * Hand-built definitions may omit it: hash falls back to {id, version, graph}.
	 */
	content?: () => unknown;
	/** Post-run checks/metrics; run becomes "done" only if all checks pass. */
	evaluate?: (ctx: ProbeEvaluateContext) => Promise<void>;
	/**
	 * Dataset reference → PURE workflow input. Workflows never do I/O: the
	 * runner calls this before the run, validates nothing itself (the
	 * workflow input schema does), and journals the prepared data as the run
	 * input. This is what makes workflows composable — the output of one
	 * probe's workflow can be the input of the next. A probe without
	 * prepareInput gets the legacy { datasetPath, limit } input.
	 */
	prepareInput?: (ref: DatasetRef) => Promise<unknown>;
	/** Default trace-resume target. Explicit CLI --step bypasses this spec and
	 * performs a plain historical replay without probe-specific input overrides. */
	resume?: {
		stepId: string;
		inputData?: (originalResult: unknown, originalInput: unknown) => unknown;
	};
	/**
	 * Stability comparison (docs/stability-run.md): how to extract comparable
	 * items from the probe result and which kernel compares them (per-domain:
	 * each project defines its own matching rules). Without a spec, the matrix
	 * page and `stabilize` operate on the generic envelope.
	 */
	stability?: import("./stability").StabilitySpec & {
		schema?: z.ZodType;
	};
	/**
	 * Probe golden reference — ONE binding per probe (owner 2026-11-20: "one
	 * golden per probe, no separate reference flag"). Consumers (`evaluate`,
	 * `stability`) read it from a single place; golden stability enables
	 * automatically when bound. `set` is a journal DB set name; `file` is a
	 * JSON file (array or `{ items|cases|records|entities: [...] }`).
	 */
	golden?: {
		set?: string;
		file?: string;
		/** Adapt a golden payload into bare stability fields. */
		// biome-ignore lint/suspicious/noExplicitAny: allows callers to annotate a narrower payload shape cleanly
		adapt?: (payload: any, itemKey: string) => Record<string, unknown>;
		/** Adapt a golden payload into bare stability fields matching `stability.items`
		 * (default: `defaultGoldenItem`). */
		stabilityItemAdapter?: (
			payload: unknown,
			itemKey: string,
		) => Record<string, unknown>;
		targets?: GoldenTargets;
	};
}

export interface RunOptions {
	datasetRef: string;
	/** Smoke subset size — applied by the probe's prepareInput. */
	limit?: number;
	/** Optional probe-owned subset selection, forwarded as DatasetRef.only.
	 * Trace resume does not use it: replay keeps the full original input. */
	only?: string[];
	/** Legacy raw workflow input for probes without prepareInput. */
	input?: unknown;
	kind: RunKind;
	force?: boolean;
	matrixId?: string;
	pipelineRunId?: string;
	pipelineId?: string;
	itemKey?: string;
	itemLabel?: string;
	skipSmokeGate?: boolean;
	skipLifecycleHooks?: boolean;
	variant?: Record<string, unknown>;
	modelOverride?: string;
	policyOverride?: {
		concurrency?: ConcurrencyPolicy;
		retry?: RetryPolicyName;
	};
}

export interface ResumeProbeOptions {
	runId: string;
	stepId: string;
	/** Optional replacement input for the selected top-level step. */
	inputData?: unknown;
	/** Compute the probe's default override after source/hash validation. */
	useProbeDefaultInput?: boolean;
	/** Allow replaying across a probe_hash mismatch when upstream checkpoint schemas remain compatible. */
	forceDanger?: boolean;
	modelOverride?: string;
	policyOverride?: RunOptions["policyOverride"];
}

export interface RetryProbeInPlaceOptions {
	runId: string;
	stepId:
		| string
		| ((
				sourceState: WorkflowStateEntry,
				workflowSteps: ReadonlyArray<{ id: string }>,
		  ) => string);
	inputData?: unknown;
	forceDanger?: boolean;
	mutateSourceState?: (state: WorkflowStateEntry) => WorkflowStateEntry;
	modelOverride?: string;
	policyOverride?: RunOptions["policyOverride"];
	skipLifecycleHooks?: boolean;
}

export interface RestartProbeOptions {
	runId: string;
	modelOverride?: string;
	policyOverride?: RunOptions["policyOverride"];
}

export interface ResumeHitlOptions {
	runId: string;
	/** Arbitrary resumeData passed to VoltAgent's `resumeData` (or `{ action }` when action shorthand is used). */
	resumeData?: unknown;
	/** Shorthand when resuming with an action string (`{ action }`). */
	action?: string;
	/** Optional stepId override when jumping to a different step on resume. */
	stepId?: string;
	skipLifecycleHooks?: boolean;
	modelOverride?: string;
	policyOverride?: RunOptions["policyOverride"];
}

export interface RunSummary {
	runId: string;
	probeHash: string;
	status: RunStatus;
	result?: unknown;
	error?: string;
	suspension?: RunSuspensionSnapshot;
	/** Recovered 429s remain visible to adaptive scheduling; never hidden by done. */
	rateLimitedRetries?: number;
}

export class SmokeGateError extends Error {
	constructor(probeId: string) {
		super(
			`Full run of "${probeId}" is blocked: no done smoke run exists for this probe_hash. Run a smoke first, or pass --force (it will be recorded).`,
		);
		this.name = "SmokeGateError";
	}
}

function gitSha(): string | undefined {
	try {
		return execSync("git rev-parse --short HEAD", {
			stdio: ["ignore", "pipe", "ignore"],
		})
			.toString()
			.trim();
	} catch {
		return undefined;
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Canonical run file on disk (source of truth, agent-editable). */
async function writeRunFile(
	probeId: string,
	runId: string,
	kind: "input" | "result",
	payload: unknown,
): Promise<void> {
	const { mkdir, rename, writeFile } = await import("node:fs/promises");
	const { default: path } = await import("node:path");
	const dir = path.resolve(".aqven", "runs", probeId);
	await mkdir(dir, { recursive: true });
	const target = path.join(dir, `${runId}.${kind}.json`);
	const tmp = `${target}.tmp`;
	await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	await rename(tmp, target);
}

/**
 * Full probe structure for UI display: workflow (input/output), inferences, agents.
 * Best-effort: any summarization error falls back to empty fields without breaking the run.
 */
function summarizeProbeDefinition(
	probe: ProbeDefinition,
): Record<string, unknown> {
	try {
		const workflow = probe.workflow as
			| {
					id?: string;
					name?: string;
					input?: z.ZodType;
					result?: z.ZodType;
					inferences?: Record<string, unknown>;
			  }
			| undefined;
		const specs = {
			...(workflow?.inferences ?? {}),
			...(probe.inferences ?? {}),
		} as Record<string, Record<string, unknown>>;
		const jsonSchema = (schema: unknown): unknown => {
			try {
				return schema ? z.toJSONSchema(schema as z.ZodType) : undefined;
			} catch {
				return undefined;
			}
		};
		const summarizeAgent = (agent: unknown): unknown => {
			if (!agent || typeof agent !== "object") return undefined;
			const config = agent as Record<string, unknown>;
			return {
				name: config.name,
				model: summarizeModelDisplayLabel(config.model),
				instructions:
					typeof config.instructions === "string"
						? config.instructions
						: undefined,
				maxRetries: config.maxRetries,
				providerOptions: synthesizeDisplayProviderOptions(
					config.model,
					config.providerOptions,
				),
				callDefaults: config.callDefaults,
			};
		};
		const summarizeValidators = (validators: unknown): unknown[] => {
			if (!Array.isArray(validators)) return [];
			return validators.map(
				(validator) =>
					(validator as { meta?: unknown }).meta ?? { kind: "custom" },
			);
		};
		const summarizePrompt = (prompt: unknown): unknown => {
			if (typeof prompt === "string") return { template: prompt };
			if (prompt && typeof prompt === "object") {
				const record = prompt as Record<string, unknown>;
				return {
					template:
						typeof record.template === "string"
							? record.template
							: typeof record.source === "string"
								? record.source
								: undefined,
					vars:
						record.vars && typeof record.vars === "object"
							? Object.keys(record.vars)
							: undefined,
				};
			}
			return undefined;
		};
		const summarizeOutput = (output: unknown): unknown => {
			if (typeof output === "function") return { factory: true };
			if (output && typeof output === "object" && "schema" in output) {
				// withCompleteness wrapper: schema + allowed-set coverage check.
				const wrapper = output as { schema: unknown; universe?: unknown };
				return {
					completeness: true,
					universe: wrapper.universe,
					schema: jsonSchema(wrapper.schema),
				};
			}
			return jsonSchema(output);
		};
		return {
			workflow: workflow
				? {
						id: workflow.id,
						name: workflow.name,
						input: jsonSchema(workflow.input),
						result: jsonSchema(workflow.result),
					}
				: undefined,
			inferences: Object.entries(specs).map(([name, spec]) => ({
				name,
				agent: summarizeAgent(spec.agent),
				prompt: summarizePrompt(spec.prompt),
				allowedSets:
					spec.allowedSets && typeof spec.allowedSets === "object"
						? Object.keys(spec.allowedSets)
						: [],
				validators: summarizeValidators(spec.validators),
				callOptions: spec.callOptions,
				input: jsonSchema(spec.input),
				output: summarizeOutput(spec.output),
			})),
		};
	} catch {
		return {};
	}
}

export interface ProbeRuntime {
	journal: Journal;
	client: Client;
	config?: AqvenConfig;
	embedder?: Embedder;
	maxInFlightWindow?: number;
	waitForBackpressure?: () => Promise<void>;
	releaseExecution?: (executionId: string) => void;
	compactExecutionStateIfOversized?: (
		executionId: string,
		thresholdBytes?: number,
	) => Promise<boolean>;
	agent: (config: PlatformAgentConfig) => Agent;
	runProbe: (
		probe: ProbeDefinition,
		options: RunOptions,
	) => Promise<RunSummary>;
	resumeProbe: (
		probe: ProbeDefinition,
		options: ResumeProbeOptions,
	) => Promise<RunSummary>;
	retryProbeInPlace: (
		probe: ProbeDefinition,
		options: RetryProbeInPlaceOptions,
	) => Promise<RunSummary>;
	resumeHitlProbe: (
		probe: ProbeDefinition,
		options: ResumeHitlOptions,
	) => Promise<RunSummary>;
	restartProbe: (
		probe: ProbeDefinition,
		options: RestartProbeOptions,
	) => Promise<RunSummary>;
	prepareProbeWorkflow: (
		probe: ProbeDefinition,
		options: { policy: ResolvedPolicy; modelOverride?: string },
	) => Promise<{ workflow: DurableWorkflow; probeHash: string }>;
	abortCurrentRun: () => Promise<void>;
	close: () => Promise<void>;
}

export async function createProbeRuntime(
	options: {
		dbUrl?: string;
		blobsDir?: string;
		/** Mock/selftest model factory override (`aqven probe test`, `pipeline validate`).
		 * Intercepts both string model IDs and live AI SDK `LanguageModelV3` objects. */
		modelFactory?: (modelId: string) => unknown;
		/** Direct project configuration override (takes precedence over loading `aqven.config.ts`). */
		config?: AqvenConfig;
		/** FIFO throttle for LLM calls per provider/model route (all calls
		 * queue here; granted in order when capacity frees). When omitted,
		 * the PROJECT config (aqven.config.ts) is loaded — providers,
		 * capacities and rate limits are project-level settings. */
		llmQueue?: LlmQueueOptions;
		/** Probes dir — used to locate the project config (its parent). */
		probesDir?: string;
		/** Test override merged over aqven.config resources/stability (e.g. local embedder/cache). */
		resources?: {
			embedder?: WorkflowResources["embedder"] | EmbeddingAdapterLike;
			cache?: WorkflowResources["cache"];
		};
		/** Test override merged over aqven.config stability (e.g. local embedder/cache). */
		stability?: {
			embedder?: WorkflowResources["embedder"] | EmbeddingAdapterLike;
			cache?: WorkflowResources["cache"];
			embeddingThreshold?: number;
			[key: string]: unknown;
		};
	} = {},
): Promise<ProbeRuntime> {
	// VoltAgent's lazily created observability starts remote processors on
	// ref'd intervals. Install our no-remote instance through VoltAgent itself;
	// workflowMemory makes every subsequent toWorkflow() durable by default.
	const observability = createVoltAgentObservability({
		storage: noopObservabilityStorage,
		spanFilters: {
			enabled: true,
			instrumentationScopeNames: ["__aqven_noop__"],
		},
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never);
	const dbUrl = options.dbUrl ?? DEFAULT_DB_URL;
	const client: Client = await createPlatformDb(dbUrl);
	const workflowMemory = new PlatformWorkflowMemory(client, dbUrl);
	const sigintBefore = new Set(process.listeners("SIGINT"));
	const sigtermBefore = new Set(process.listeners("SIGTERM"));
	const rejectionBefore = new Set(process.listeners("unhandledRejection"));
	const voltAgent = new VoltAgent({
		workflowMemory,
		observability,
		logger: createPinoLogger({ level: "silent" }),
		checkDependencies: false,
	});
	// VoltAgent 2.11.1 installs process handlers in its constructor but never
	// removes them in shutdown(). Track only this instance's handlers so repeated
	// CLI/test runtimes do not leak listeners or remove somebody else's handlers.
	const ownedListenerRemovers = [
		...process
			.listeners("SIGINT")
			.filter((listener) => !sigintBefore.has(listener))
			.map((listener) => () => process.removeListener("SIGINT", listener)),
		...process
			.listeners("SIGTERM")
			.filter((listener) => !sigtermBefore.has(listener))
			.map((listener) => () => process.removeListener("SIGTERM", listener)),
		...process
			.listeners("unhandledRejection")
			.filter((listener) => !rejectionBefore.has(listener))
			.map(
				(listener) => () =>
					process.removeListener("unhandledRejection", listener),
			),
	];
	await voltAgent.ready;
	const projectConfig =
		options.config ?? (await loadAqvenConfig(options.probesDir)) ?? undefined;
	const resourceOverrides = options.resources;
	const stabilityOverrides = options.stability;
	const llmQueue = new LlmQueue(
		options.llmQueue ?? queueOptionsOf(projectConfig ?? {}),
	);
	const effectiveConfigForQueue =
		projectConfig ??
		(options.llmQueue
			? {
					defaultLimit: options.llmQueue.defaultLimit,
					providers: options.llmQueue.providers,
				}
			: undefined);
	const maxInFlightWindow = resolveWorkflowMaxInFlight(effectiveConfigForQueue);
	const waitForBackpressure = () => llmQueue.waitForBackpressure();
	const wrapEmbedderForQueue = (rawEmbedder: Embedder): Embedder => {
		const wrapFn = (
			configMod as {
				wrapEmbedderWithQueue?: (
					embedder: Embedder,
					queue: LlmQueue,
					routeKey?: string,
				) => Embedder;
			}
		).wrapEmbedderWithQueue;
		if (typeof wrapFn === "function") {
			return wrapFn(rawEmbedder, llmQueue, "embedder|project");
		}
		const embedRouteKey = "embedder|project";
		return async (texts: string[]) => {
			const release = await llmQueue.acquire(embedRouteKey);
			try {
				const vectors = await rawEmbedder(texts);
				llmQueue.reportOutcome(embedRouteKey);
				return vectors;
			} catch (error) {
				const classified = classifyError(error);
				llmQueue.reportOutcome(
					embedRouteKey,
					classified.class,
					classified.responseHeaders,
				);
				throw error;
			} finally {
				release();
			}
		};
	};
	// Lifecycle hooks (docs/stability-run.md): built-in platform.stability runs
	// first and cannot be overridden; project hooks come from aqven.config hooks.
	const lifecycle = createLifecycleRegistry(projectConfig?.hooks ?? []);
	const journal = new Journal(client, {
		blobsDir: options.blobsDir ?? path.resolve(".aqven", "blobs"),
		// Full I/O for steps exceeding the DB cap: files are the source of truth
		// while the DB stores a reference marker (viewed through the UI).
		stepIoWriter: async ({ runId, stepRowId, kind, payloadJson }) => {
			const { mkdir, rename, writeFile } = await import("node:fs/promises");
			const probe = await client.execute({
				sql: "SELECT probe_id FROM runs WHERE run_id = ?",
				args: [runId],
			});
			const probeId = String(probe.rows[0]?.probe_id ?? "_unknown");
			const rel = `${runId}.steps/${stepRowId}.${kind}.json`;
			const target = path.resolve(".aqven", "runs", probeId, rel);
			await mkdir(path.dirname(target), { recursive: true });
			await writeFile(`${target}.tmp`, payloadJson, "utf8");
			await rename(`${target}.tmp`, target);
			return rel;
		},
	});
	let activeRunId: string | null = null;
	/** Models of agents created in this process, in creation order — used as
	 * run.model_requested when no --model override is given (observed values
	 * still live per-attempt). */
	const agentModels: string[] = [];

	function buildAgent(
		rawConfig: PlatformAgentConfig,
		inherited?: InheritedAgentDefaults,
	): Agent {
		const config: PlatformAgentConfig = inherited
			? {
					...rawConfig,
					model: inherited.modelOverride ?? rawConfig.model,
					maxRetries: rawConfig.maxRetries ?? inherited.defaultMaxRetries,
					retryPolicy: rawConfig.retryPolicy ?? inherited.defaultRetryPolicy,
				}
			: rawConfig;
		const modelRequested = extractRequestedModelId(config.model);
		const serializedModelSpec = serializeModelSpec(config.model);
		if (modelRequested && !agentModels.includes(modelRequested)) {
			agentModels.push(modelRequested);
		}
		void journal
			.registerDefinition({
				hash: contentHash({
					kind: "agent",
					name: config.name,
					instructions: config.instructions,
					model: serializedModelSpec ?? modelRequested ?? "custom",
				}),
				kind: "agent",
				id: config.name,
				version: "1",
				content: {
					name: config.name,
					instructions: config.instructions,
					model: modelRequested ?? "custom",
					...(serializedModelSpec !== undefined &&
					typeof serializedModelSpec !== "string"
						? { modelSpec: serializedModelSpec }
						: {}),
				},
			})
			.catch(() => {
				// registration is idempotent; failures must not break agent creation
			});

		const rawJournalHooks = createJournalHooks(journal, {
			agentName: config.name,
			modelRequested,
		});
		const baseOnPrepareModelMessages = rawJournalHooks.onPrepareModelMessages;
		rawJournalHooks.onPrepareModelMessages = async (args) => {
			const guidance = currentOperatorGuidance();
			const hasGuidance =
				guidance !== undefined &&
				typeof guidance.note === "string" &&
				guidance.note.trim().length > 0;
			const nextModelMessages = hasGuidance
				? injectOperatorGuidanceIntoModelMessages(args.modelMessages, guidance)
				: args.modelMessages;
			await baseOnPrepareModelMessages?.({
				...args,
				modelMessages: nextModelMessages,
			});
			return hasGuidance ? { modelMessages: nextModelMessages } : {};
		};
		const journalHooks: AgentHooks = rawJournalHooks;
		const mergedHooks = composeAgentHooks(journalHooks, config.hooks);

		const resolveModelRef = (rawModel: unknown): unknown => {
			if (options.modelFactory) {
				if (typeof rawModel === "string") {
					return options.modelFactory(rawModel);
				}
				if (isLiveLanguageModelInstance(rawModel)) {
					return options.modelFactory(
						nonEmptyString(rawModel.modelId) ?? "custom",
					);
				}
				return rawModel;
			}
			if (typeof rawModel === "string") {
				return ModelProviderRegistry.getInstance().resolveLanguageModel(
					rawModel,
				);
			}
			return rawModel;
		};

		const DEFAULT_ATTEMPT_TIMEOUT_MS = 1_800_000;
		const attemptTimeoutMs =
			config.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;

		const extractResponseHeaders = (
			outcome: unknown,
		): Record<string, string> | undefined => {
			if (!outcome || typeof outcome !== "object") return undefined;
			const resp = (outcome as { response?: { headers?: unknown } }).response;
			if (!resp?.headers || typeof resp.headers !== "object") return undefined;
			const out: Record<string, string> = {};
			for (const [k, v] of Object.entries(
				resp.headers as Record<string, unknown>,
			)) {
				if (typeof v === "string") out[k.toLowerCase()] = v;
			}
			return Object.keys(out).length > 0 ? out : undefined;
		};

		const wrapModelObject = (
			rawModelObj: unknown,
			modelLabel: string,
			maxRetries: number,
			entryProviderOptions?: Record<string, unknown>,
		): Record<string, unknown> => {
			const rawModelProvider = (rawModelObj as { provider?: unknown } | null)
				?.provider;
			const rawModelSettings = isLanguageModelInstance(rawModelObj)
				? rawModelObj.settings
				: undefined;
			const candidateBaseProviderOptions =
				entryProviderOptions ?? config.providerOptions;
			const resolvedProvider = resolveProviderRouteKey({
				modelSettings: rawModelSettings,
				providerOptions: candidateBaseProviderOptions,
				rawModelProvider,
				modelLabel,
			});
			const queueKey = routeKeyOf({
				provider: resolvedProvider,
				model: modelLabel,
			});
			const doGenerateOnce = async (
				args: unknown[],
				priority = 0,
				onRateLimitWait?: (waitMs: number) => void,
			): Promise<unknown> => {
				// Enqueue all LLM calls by route; priority=1 places 429 retries at head-of-line.
				const queuedAt = Date.now();
				const release = await llmQueue.acquire(queueKey, { priority });
				const queueWaitMs = Date.now() - queuedAt;
				const inner = rawModelObj as {
					provider?: string;
					doGenerate: (...a: never[]) => Promise<unknown>;
				};
				// Open-weight XGrammar / guided-decoding engines (vLLM, SGLang, DeepInfra,
				// Together) compile response_format json_schema from token 0 even when
				// tool_choice is "auto", physically masking out <tool_call> tokens.
				// Suppress responseFormat while tools are active (toolChoice !== "none")
				// on non-mock providers, and keep strict responseFormat when toolChoice === "none".
				const rawCall = args[0] as
					| {
							tools?: unknown;
							toolChoice?: { type?: unknown };
							responseFormat?: { type?: unknown };
							providerOptions?: unknown;
					  }
					| undefined;
				const suppressGuidedSchemaForTools =
					inner.provider !== "mock" &&
					rawCall &&
					typeof rawCall === "object" &&
					Array.isArray(rawCall.tools) &&
					rawCall.tools.length > 0 &&
					rawCall.toolChoice?.type !== "none" &&
					rawCall.responseFormat?.type === "json";
				const incomingCallProviderOptions = isPlainRecord(
					rawCall?.providerOptions,
				)
					? rawCall.providerOptions
					: undefined;
				const mergedCallProviderOptions = mergeProviderOptions(
					candidateBaseProviderOptions,
					incomingCallProviderOptions,
				);
				const hasProviderOptionsUpdate =
					rawCall !== undefined &&
					typeof rawCall === "object" &&
					mergedCallProviderOptions !== undefined &&
					mergedCallProviderOptions !== rawCall.providerOptions;
				const callArgs =
					suppressGuidedSchemaForTools || hasProviderOptionsUpdate
						? [
								{
									...(rawCall as Record<string, unknown>),
									...(suppressGuidedSchemaForTools
										? { responseFormat: { type: "text" } }
										: {}),
									...(hasProviderOptionsUpdate
										? { providerOptions: mergedCallProviderOptions }
										: {}),
								},
								...args.slice(1),
							]
						: args;
				const baseDoGenerate = inner.doGenerate.bind(inner);
				const guarded = Promise.resolve(
					baseDoGenerate(...(callArgs as never[])),
				).catch((error: unknown) => {
					throw classifyError(error);
				});
				guarded.catch(() => {});
				let rejectTimeout: (error: Error) => void = () => {};
				const timeout = new Promise<never>((_resolve, reject) => {
					rejectTimeout = reject;
				});
				const timer = setTimeout(() => {
					rejectTimeout(
						new AttemptTimeoutError({
							class: "timeout",
							retryable: true,
							message: `LLM call timed out after ${attemptTimeoutMs}ms (stalled connection)`,
							causeChain: [],
						}),
					);
				}, attemptTimeoutMs);
				timer.unref?.();
				try {
					const outcome = await Promise.race([guarded, timeout])
						.finally(() => clearTimeout(timer))
						.then(
							(result) => {
								llmQueue.reportOutcome(
									queueKey,
									undefined,
									extractResponseHeaders(result),
								);
								return result;
							},
							(error: unknown) => {
								if (
									error instanceof PlatformError &&
									error.class === "rate_limited"
								) {
									const waitMs = llmQueue.reportRateLimit(queueKey, {
										responseHeaders: error.responseHeaders,
									});
									onRateLimitWait?.(waitMs);
								} else {
									llmQueue.reportOutcome(
										queueKey,
										error instanceof PlatformError ? error.class : undefined,
										error instanceof PlatformError
											? error.responseHeaders
											: undefined,
									);
								}
								throw error;
							},
						);
					if (queueWaitMs > 0 && outcome && typeof outcome === "object") {
						(outcome as { providerMetadata?: unknown }).providerMetadata = {
							...((outcome as { providerMetadata?: object }).providerMetadata ??
								{}),
							aqven: {
								queueWaitMs,
								queueKey,
							},
						};
					}
					return outcome;
				} finally {
					release();
				}
			};
			const generateWithRetry = async (
				...args: unknown[]
			): Promise<unknown> => {
				const batchCtx = currentBatchStageContext();
				if (batchCtx) {
					const scope = currentScope();
					const syncBypassKey = `${scope?.runId ?? batchCtx.runId}::${scope?.stepRowId ?? ""}::${scope?.stage ?? ""}::${scope?.itemKey ?? batchCtx.itemKey}`;
					const isRepairOrFallbackStep =
						(scope?.stepRowId !== undefined &&
							batchCtx.repairedStepRowIds.has(scope.stepRowId)) ||
						batchCtx.repairedStepRowIds.has(syncBypassKey);
					const isOperatorGuidedRetry = hasActiveOperatorGuidance();
					const rawCall = args[0] as Record<string, unknown> | undefined;

					if (
						!isRepairOrFallbackStep &&
						!isOperatorGuidedRetry &&
						rawCall &&
						isPlainRecord(rawCall) &&
						!hasActiveToolsInCallOptions(rawCall)
					) {
						const incomingCallProviderOptions = isPlainRecord(
							rawCall.providerOptions,
						)
							? rawCall.providerOptions
							: undefined;
						const mergedCallProviderOptions = mergeProviderOptions(
							candidateBaseProviderOptions,
							incomingCallProviderOptions,
						);
						const subProviderPin =
							extractSubProviderPin(rawModelSettings) ??
							extractProviderFromOptions(mergedCallProviderOptions);
						const route = await resolveBatchRoute({
							batchConfig: batchCtx.batchConfig,
							transportOverride: batchCtx.transportOverride,
							provider: resolvedProvider,
							model: modelLabel,
							providerPin: subProviderPin,
						});
						if (route) {
							const leaveCall = batchCtx.tracker.onCallEnter(scope?.stepRowId);
							let isBatchPendingThrow = false;
							try {
								const effectiveCallOptions = mergedCallProviderOptions
									? { ...rawCall, providerOptions: mergedCallProviderOptions }
									: rawCall;
								const converted = await convertCallOptionsToBatchRequest({
									callOptions: effectiveCallOptions,
									transport: route.transport,
									batchConfig: batchCtx.batchConfig,
									modelRequested: modelLabel,
									batchModelId: route.batchModelId,
									providerPin: route.providerPin,
									modelSettings: rawModelSettings,
									mediaUrlCache: batchCtx.mediaUrlCache,
								});
								if (!converted.eligible) {
									if (
										converted.reason === "unsupported_media" &&
										batchCtx.batchConfig.onUnsupportedMedia === "error"
									) {
										throw new Error(
											`Stage "${batchCtx.stageId}" contains media unsupported by batch transport "${route.transport.id}" and no stageMedia hook is configured`,
										);
									}
								} else {
									const runId = scope?.runId ?? batchCtx.runId;
									const requestBypassKey = `${runId}::${batchCtx.stageId}::${converted.requestHash}`;
									const lookup = await findCompletedBatchItem(client, {
										runId,
										stageId: batchCtx.stageId,
										requestHash: converted.requestHash,
										batchModelId: route.batchModelId,
										consumedBatchItemsInPass: batchCtx.consumedBatchItemsInPass,
										onBatchFail: batchCtx.batchConfig.onBatchFail,
									});
									if (lookup.kind === "completed") {
										return lookup.generateResult;
									}
									if (
										lookup.kind === "force_sync_fallback" ||
										batchCtx.syncBypassRequestKeys.has(requestBypassKey)
									) {
										if (scope?.stepRowId) {
											batchCtx.repairedStepRowIds.add(scope.stepRowId);
										}
										batchCtx.repairedStepRowIds.add(syncBypassKey);
									} else if (batchCtx.mode === "collect_or_execute") {
										if (lookup.kind === "in_flight") {
											batchCtx.collector.linkExistingInFlightJob(
												lookup.batchJobId,
												{
													runId,
													itemKey: batchCtx.itemKey,
													stageId: batchCtx.stageId,
												},
											);
										} else {
											batchCtx.collector.register({
												pipelineRunId: batchCtx.pipelineRunId,
												pipelineId: batchCtx.pipelineId,
												runId,
												itemKey: batchCtx.itemKey,
												stageId: batchCtx.stageId,
												agentName: config.name,
												modelRequested: modelLabel,
												batchModelId: route.batchModelId,
												...(route.providerPin
													? { providerPin: route.providerPin }
													: {}),
												transport: route.transport,
												endpoint: "/v1/chat/completions",
												requestHash: converted.requestHash,
												body: converted.body,
												mediaCount: converted.mediaCount,
												payloadBytes: converted.payloadBytes,
											});
										}
										batchCtx.onPendingSignal();
										isBatchPendingThrow = true;
										await batchCtx.tracker.onCollectorHit(scope?.stepRowId);
										throw new BatchPendingSignal(
											batchCtx.stageId,
											converted.requestHash,
										);
									}
								}
							} finally {
								leaveCall();
								if (isBatchPendingThrow) {
									// allow step finish tracking to settle
								}
							}
						}
					}
				}

				let attempt = 0;
				let faultRetries = 0;
				let priority = 0;
				let quotaWaitElapsedMs = 0;
				const backoffMs = (error: PlatformError, n: number): number => {
					if (error.class === "rate_limited") {
						const retryAfter = error.responseHeaders?.["retry-after"];
						if (retryAfter && Number(retryAfter) > 0) {
							return Math.min(Number(retryAfter) * 1000, 60_000);
						}
					}
					return Math.min(2000 * 2 ** n + Math.random() * 500, 60_000);
				};
				for (;;) {
					let reportedRateLimitWaitMs: number | undefined;
					try {
						return await doGenerateOnce(args, priority, (waitMs) => {
							reportedRateLimitWaitMs = waitMs;
						});
					} catch (error) {
						if (isBatchPendingSignal(error)) {
							throw error;
						}
						const classified = classifyError(error);
						if (!classified.retryable || maxRetries === 0) {
							throw classified;
						}
						if (classified.class === "rate_limited") {
							const waitMs =
								reportedRateLimitWaitMs ??
								llmQueue.reportRateLimit(queueKey, {
									responseHeaders: classified.responseHeaders,
								});
							const maxQuotaWaitMs = llmQueue.maxQuotaWaitMsOf(queueKey);
							if (quotaWaitElapsedMs + waitMs > maxQuotaWaitMs) {
								throw classified;
							}
							quotaWaitElapsedMs += waitMs;
							priority = 1;
							const scope = currentScope();
							if (scope?.journal?.emit) {
								await scope.journal.emit(scope.runId, "llm_retry", {
									stepRowId: scope.stepRowId ?? null,
									route: queueKey,
									attempt: attempt + 1,
									maxRetries,
									retryBudget: "until_success",
									class: classified.class,
									retryable: classified.retryable,
									message: classified.message,
									statusCode: classified.statusCode,
									responseBody: classified.responseBody,
									causeChain: classified.causeChain,
									waitMs,
									stage: scope.stage,
									itemKey: scope.itemKey,
								});
							}
							attempt += 1;
							continue;
						}
						if (faultRetries >= maxRetries) {
							throw classified;
						}
						const waitMs = backoffMs(classified, faultRetries);
						const scope = currentScope();
						if (scope?.journal?.emit) {
							await scope.journal.emit(scope.runId, "llm_retry", {
								stepRowId: scope.stepRowId ?? null,
								route: queueKey,
								attempt: attempt + 1,
								maxRetries,
								retryBudget: "bounded",
								class: classified.class,
								retryable: classified.retryable,
								message: classified.message,
								statusCode: classified.statusCode,
								responseBody: classified.responseBody,
								causeChain: classified.causeChain,
								waitMs,
								stage: scope.stage,
								itemKey: scope.itemKey,
							});
						}
						await new Promise((resolve) => setTimeout(resolve, waitMs));
						faultRetries += 1;
						attempt += 1;
					}
				}
			};
			const rawObj = rawModelObj as Record<string, unknown>;
			const wrapped = Object.create(
				Object.getPrototypeOf(rawObj),
				Object.getOwnPropertyDescriptors(rawObj),
			) as Record<string, unknown>;
			if (typeof rawObj.doStream === "function") {
				wrapped.doStream = (rawObj.doStream as (...a: never[]) => unknown).bind(
					rawObj,
				);
			}
			if (rawObj.provider === "mock" && wrapped.supportedUrls === undefined) {
				wrapped.supportedUrls = { "*/*": [/^https?:\/\//i] };
			}
			wrapped.doGenerate = generateWithRetry;
			return wrapped;
		};

		const wrapModelTarget = (
			rawTarget: unknown,
			modelLabel: string,
			maxRetries: number,
			entryProviderOptions?: Record<string, unknown>,
		) => {
			const resolved = resolveModelRef(rawTarget);
			if (typeof resolved === "function") {
				return async (...fnArgs: unknown[]) => {
					const dynamicOut = await (resolved as (...a: unknown[]) => unknown)(
						...fnArgs,
					);
					const materialized = await resolveModelRef(dynamicOut);
					return wrapModelObject(
						materialized,
						modelLabel,
						maxRetries,
						entryProviderOptions,
					);
				};
			}
			if (isPromiseLike(resolved)) {
				return async () =>
					wrapModelObject(
						await resolved,
						modelLabel,
						maxRetries,
						entryProviderOptions,
					);
			}
			return wrapModelObject(
				resolved,
				modelLabel,
				maxRetries,
				entryProviderOptions,
			);
		};

		// Preserve Array structure when config.model is VoltAgent's fallback list
		// so VoltAgent executes fallback candidates and triggers hooks.onFallback.
		const timedModel = Array.isArray(config.model)
			? config.model.map((entry) => {
					const entryLabel =
						extractRequestedModelId(entry.model) ??
						entry.id ??
						String(modelRequested);
					const entryProviderOptions = isPlainRecord(
						(entry as { providerOptions?: unknown }).providerOptions,
					)
						? ((entry as { providerOptions: Record<string, unknown> })
								.providerOptions as Record<string, unknown>)
						: undefined;
					return {
						...entry,
						maxRetries: 0,
						model: wrapModelTarget(
							entry.model,
							entryLabel,
							entry.maxRetries ?? config.maxRetries ?? 0,
							entryProviderOptions,
						),
					};
				})
			: wrapModelTarget(
					config.model,
					modelRequested ?? "undefined",
					config.maxRetries ?? 0,
				);

		const materializeSubAgentEntry = (
			entry: DeclarativeSubAgentEntry,
		): SubAgentConfig => {
			if (isAgentInstance(entry)) {
				return createSubagent({
					agent: entry,
					method: "generateText",
				});
			}
			if (
				isPlainRecord(entry) &&
				"agent" in entry &&
				entry.agent &&
				typeof entry.agent === "object"
			) {
				const wrapper = entry as {
					agent: PlatformAgentConfig | Agent;
					method?:
						| "generateText"
						| "streamText"
						| "generateObject"
						| "streamObject";
					schema?: unknown;
					options?: Record<string, unknown>;
				};
				const childAgent = isAgentInstance(wrapper.agent)
					? wrapper.agent
					: buildAgent(wrapper.agent, inherited);
				const method = wrapper.method ?? "generateText";
				if (method === "generateObject" || method === "streamObject") {
					return createSubagent({
						agent: childAgent,
						method,
						schema: wrapper.schema as z.ZodType,
						...(wrapper.options !== undefined
							? { options: wrapper.options }
							: {}),
					} as never);
				}
				return createSubagent({
					agent: childAgent,
					method,
					...(wrapper.options !== undefined
						? { options: wrapper.options }
						: {}),
				} as never);
			}
			const childAgent = buildAgent(entry as PlatformAgentConfig, inherited);
			return createSubagent({
				agent: childAgent,
				method: "generateText",
			});
		};

		const materializedSubAgents =
			config.subAgents && config.subAgents.length > 0
				? config.subAgents.map(materializeSubAgentEntry)
				: undefined;

		const resolvedToolsOption =
			config.mcp !== undefined
				? async (dynOptions: unknown) => {
						const baseList =
							typeof config.tools === "function"
								? await config.tools(dynOptions)
								: (config.tools ?? []);
						const mcpTools = (await config.mcp?.getTools()) ?? [];
						return deduplicateTools([
							...(baseList as readonly ToolLike[]),
							...(mcpTools as readonly ToolLike[]),
						]);
					}
				: typeof config.tools === "function"
					? config.tools
					: config.tools !== undefined
						? [...config.tools]
						: undefined;

		const baseInstructions = config.instructions ?? "";
		const builtAgent = new Agent({
			name: config.name,
			...(config.purpose !== undefined ? { purpose: config.purpose } : {}),
			instructions: ({
				context,
			}: { context: Map<string | symbol, unknown> }) => {
				const extra = context.get(SYSTEM_APPEND_KEY);
				if (typeof extra === "string" && extra.trim().length > 0) {
					return baseInstructions.trim().length > 0
						? `${baseInstructions}\n\n${extra}`
						: extra;
				}
				return baseInstructions;
			},
			model: timedModel as never,
			memory: false,
			// Retries belong to the platform (timedModel): every retry is journaled
			// via an llm_retry event. VoltAgent-level retries are disabled because
			// they bypass journaling (incident 2026-11-20: 6 invisible retries).
			maxRetries: 0,
			hooks: mergedHooks as never,
			...(config.temperature !== undefined
				? { temperature: config.temperature }
				: {}),
			...(config.maxOutputTokens !== undefined
				? { maxOutputTokens: config.maxOutputTokens }
				: {}),
			...(config.maxSteps !== undefined ? { maxSteps: config.maxSteps } : {}),
			...(config.inputGuardrails !== undefined
				? { inputGuardrails: [...config.inputGuardrails] }
				: {}),
			...(config.outputGuardrails !== undefined
				? { outputGuardrails: [...config.outputGuardrails] }
				: {}),
			...(resolvedToolsOption !== undefined
				? { tools: resolvedToolsOption as never }
				: {}),
			...(config.toolkits !== undefined
				? { toolkits: [...config.toolkits] }
				: {}),
			...(materializedSubAgents !== undefined
				? { subAgents: materializedSubAgents }
				: {}),
			...(config.supervisorConfig !== undefined
				? { supervisorConfig: config.supervisorConfig }
				: {}),
			...(config.toolRouting !== undefined
				? { toolRouting: config.toolRouting }
				: {}),
			...(config.workspace !== undefined
				? { workspace: config.workspace }
				: {}),
			...(config.workspaceToolkits !== undefined
				? { workspaceToolkits: config.workspaceToolkits }
				: {}),
			...(config.stopWhen !== undefined ? { stopWhen: config.stopWhen } : {}),
			...(config.prepareStep !== undefined
				? { prepareStep: config.prepareStep }
				: {}),
		});

		const hasToolsOrSubAgents = Boolean(
			(Array.isArray(config.tools) && config.tools.length > 0) ||
				typeof config.tools === "function" ||
				config.mcp !== undefined ||
				(config.toolkits && config.toolkits.length > 0) ||
				(materializedSubAgents && materializedSubAgents.length > 0) ||
				(config.toolRouting && typeof config.toolRouting === "object") ||
				(config.workspace && config.workspaceToolkits !== false),
		);
		const agentMeta: AqvenAgentMeta = {
			...(config.maxSteps !== undefined
				? { configuredMaxSteps: config.maxSteps }
				: {}),
			effectiveMaxSteps: builtAgent.maxSteps,
			hasToolsOrSubAgents,
			hasCustomStopWhen: config.stopWhen !== undefined,
			...(Array.isArray(config.tools) && config.tools.length > 0
				? { baseTools: [...config.tools] }
				: {}),
		};
		Object.defineProperty(builtAgent, AQVEN_AGENT_META_KEY, {
			value: agentMeta,
			enumerable: false,
			writable: false,
			configurable: true,
		});

		// Agent-level defaults, per-call extra `system` instructions, per-call hook
		// chaining, and per-invocation `prepareStep` attempt journaling are applied
		// on EVERY call without shared mutable state across concurrent invocations.
		const baseGenerateText = builtAgent.generateText.bind(builtAgent);
		builtAgent.generateText = ((input: unknown, callOptions: unknown) => {
			const incoming = isPlainRecord(callOptions) ? callOptions : undefined;
			const {
				system,
				context: incomingContext,
				prepareStep: incomingPrepareStepRaw,
				hooks: incomingHooksRaw,
				...restCallOptions
			} = incoming ?? {};
			let nextContext = incomingContext;
			if (typeof system === "string" && system.trim().length > 0) {
				const contextMap =
					incomingContext instanceof Map
						? new Map(incomingContext)
						: isPlainRecord(incomingContext)
							? new Map<string | symbol, unknown>(
									Object.entries(incomingContext),
								)
							: new Map<string | symbol, unknown>();
				contextMap.set(SYSTEM_APPEND_KEY, system);
				nextContext = contextMap;
			}

			// VoltAgent's getMergedHooks uses `options.hooks.onPrepareModelMessages || this.hooks.onPrepareModelMessages`
			// instead of chaining; chain prepare hooks explicitly so per-call hooks never drop journaling.
			let resolvedCallHooks: AgentHooks | undefined;
			if (isPlainRecord(incomingHooksRaw)) {
				const callHooks = incomingHooksRaw as AgentHooks;
				resolvedCallHooks = { ...callHooks };
				if (callHooks.onPrepareMessages && mergedHooks.onPrepareMessages) {
					const agentPrep = mergedHooks.onPrepareMessages;
					const callPrep = callHooks.onPrepareMessages;
					resolvedCallHooks.onPrepareMessages = async (args) => {
						const r1 = await agentPrep(args);
						const nextMsgs = r1?.messages ?? args.messages;
						const r2 = await callPrep({ ...args, messages: nextMsgs });
						if (r2?.messages) return { messages: r2.messages };
						if (r1?.messages) return { messages: r1.messages };
						return {};
					};
				}
				if (
					callHooks.onPrepareModelMessages &&
					mergedHooks.onPrepareModelMessages
				) {
					const agentPrepModel = mergedHooks.onPrepareModelMessages;
					const callPrepModel = callHooks.onPrepareModelMessages;
					resolvedCallHooks.onPrepareModelMessages = async (args) => {
						const callRes = await callPrepModel(args);
						const finalMessages = callRes?.modelMessages ?? args.modelMessages;
						const agentRes = await agentPrepModel({
							...args,
							modelMessages: finalMessages,
						});
						const resolvedMessages = agentRes?.modelMessages ?? finalMessages;
						return callRes?.modelMessages || agentRes?.modelMessages
							? { modelMessages: resolvedMessages }
							: {};
					};
				}
			}

			const callBinding = bindJournalCall(journalHooks);
			const defaultPrepareStep = (
				config.callDefaults as { prepareStep?: unknown } | undefined
			)?.prepareStep;
			const incomingPrepareStep = (
				typeof incomingPrepareStepRaw === "function"
					? incomingPrepareStepRaw
					: typeof defaultPrepareStep === "function"
						? defaultPrepareStep
						: undefined
			) as PrepareStep | undefined;
			const agentPrepareStep = config.prepareStep;

			const composedPrepareStep: PrepareStep | undefined =
				callBinding || agentPrepareStep || incomingPrepareStep
					? async (stepArgs) => {
							if (callBinding) {
								await callBinding.prepareStep({
									stepNumber: stepArgs.stepNumber,
									messages: stepArgs.messages,
								});
							}
							const agentRes = agentPrepareStep
								? await agentPrepareStep(stepArgs)
								: undefined;
							const callRes = incomingPrepareStep
								? await incomingPrepareStep(stepArgs)
								: undefined;
							if (!agentRes && !callRes) return undefined;
							return {
								...(agentRes ?? {}),
								...(callRes ?? {}),
							};
						}
					: undefined;

			const callDefaultProviderOptions = isPlainRecord(
				config.callDefaults?.providerOptions,
			)
				? (config.callDefaults.providerOptions as Record<string, unknown>)
				: undefined;
			const directCallProviderOptions = isPlainRecord(
				restCallOptions.providerOptions,
			)
				? restCallOptions.providerOptions
				: undefined;
			const perCallProviderOptions = mergeProviderOptions(
				callDefaultProviderOptions,
				directCallProviderOptions,
			);
			// For fallback lists, per-candidate `entry.providerOptions ?? config.providerOptions`
			// is applied inside `doGenerateOnce` so primary's provider namespace never leaks onto
			// heterogeneous fallback providers, while per-call overrides still win on top.
			const forwardedProviderOptions = Array.isArray(config.model)
				? perCallProviderOptions
				: mergeProviderOptions(config.providerOptions, perCallProviderOptions);

			const executeCall = () =>
				baseGenerateText(
					input as never,
					{
						...config.callDefaults,
						...restCallOptions,
						...(forwardedProviderOptions !== undefined
							? { providerOptions: forwardedProviderOptions }
							: {}),
						...(resolvedCallHooks !== undefined
							? { hooks: resolvedCallHooks }
							: {}),
						...(composedPrepareStep !== undefined
							? { prepareStep: composedPrepareStep }
							: {}),
						...(nextContext !== undefined ? { context: nextContext } : {}),
					} as never,
				);

			return callBinding ? callBinding.run(executeCall) : executeCall();
		}) as never;
		return builtAgent;
	}

	function agent(config: PlatformAgentConfig): Agent {
		return buildAgent(config);
	}

	const preparedWorkflowCache = new WeakMap<
		ProbeDefinition,
		Map<string, Promise<{ workflow: DurableWorkflow; probeHash: string }>>
	>();
	const ownedWorkflows = new Set<DurableWorkflow>();

	async function prepareProbeWorkflowUncached(
		probe: ProbeDefinition,
		options: {
			policy: ResolvedPolicy;
			modelOverride?: string;
		},
	) {
		const { policy } = options;
		const agentFor = (config: PlatformAgentConfig) =>
			buildAgent(config, {
				modelOverride: options.modelOverride,
				defaultMaxRetries: policy.maxRetries,
				defaultRetryPolicy: policy.retry,
			});
		const rawProjectEmbedder = projectEmbedderOf(
			projectConfig,
			resourceOverrides?.embedder ?? stabilityOverrides?.embedder,
		);
		const resolvedEmbedder = rawProjectEmbedder
			? wrapEmbedderForQueue(rawProjectEmbedder)
			: undefined;
		const resolvedCache: WorkflowResources["cache"] =
			resourceOverrides?.cache !== undefined
				? resourceOverrides.cache
				: stabilityOverrides?.cache !== undefined
					? stabilityOverrides.cache
					: rawProjectEmbedder
						? createDbEmbeddingCache(client, rawProjectEmbedder)
						: undefined;
		const mergeResources: {
			embedder?: Embedder;
			cache?: WorkflowResources["cache"];
		} = {
			...(resolvedEmbedder ? { embedder: resolvedEmbedder } : {}),
			...(resolvedCache ? { cache: resolvedCache } : {}),
		};
		const resources: WorkflowResources = mergeResources;
		const rawConfig: Record<string, unknown> = {
			...(projectConfig?.config ?? {}),
			...(projectConfig?.probes?.[probe.id] ?? {}),
		};
		const workflowConfigSchema = (
			probe.workflow as { config?: z.ZodType } | undefined
		)?.config;
		const config: Record<string, unknown> =
			workflowConfigSchema && typeof workflowConfigSchema.parse === "function"
				? (workflowConfigSchema.parse(rawConfig) as Record<string, unknown>)
				: rawConfig;
		const { embedder: _overrideEmbedder, ...stabilityOverrideRest } =
			stabilityOverrides ?? {};
		const stability: WorkflowStabilityConfig = {
			...projectConfig?.config,
			...config,
			...stabilityOverrideRest,
			...resources,
			...(rawProjectEmbedder ? { embedder: rawProjectEmbedder } : {}),
		};
		const ctx: ProbeBuildContext = {
			agent: agentFor,
			inferences: Object.fromEntries(
				Object.entries({
					...(probe.workflow?.inferences ?? {}),
					...(probe.inferences ?? {}),
				}).map(([key, spec]) => [
					key,
					defineInference({ agent: agentFor }, spec as never),
				]),
			),
			policy,
		};
		const chain = withScope(
			{ policy, waitForBackpressure, maxInFlightWindow },
			() =>
				(probe.workflow
					? probe.workflow.build(ctx.inferences as never, {
							chain: createWorkflowChain(
								{
									id: probe.workflow.id ?? probe.id,
									name: probe.workflow.name ?? probe.id,
									input: probe.workflow.input,
									result: probe.workflow.result ?? z.any(),
									...(probe.workflow.suspendSchema !== undefined
										? { suspendSchema: probe.workflow.suspendSchema }
										: {}),
									...(probe.workflow.resumeSchema !== undefined
										? { resumeSchema: probe.workflow.resumeSchema }
										: {}),
								} as never,
								mergeResources,
							),
							resources,
							config,
							stability,
						})
					: (probe.build as (context: ProbeBuildContext) => RunnableChain)(
							ctx,
						)) as RunnableChain,
		);
		const workflow = (chain as DurableChain).toWorkflow();
		voltAgent.registerWorkflow(workflow as never);
		ownedWorkflows.add(workflow);
		const graph = probe.customGraph ?? serializeWorkflowGraph(chain);
		const probeHash = probe.sourceHash
			? contentHash({
					id: probe.id,
					version: String(probe.version),
					source: probe.sourceHash,
				})
			: contentHash(
					(probe.content
						? probe.content()
						: { id: probe.id, version: probe.version, graph }) as Record<
						string,
						unknown
					>,
				);
		const content = (
			probe.content
				? probe.content()
				: { id: probe.id, version: probe.version, graph }
		) as Record<string, unknown>;
		const contract = probeContractSnapshot(probe);
		await journal.registerDefinition({
			hash: probeHash,
			kind: probe.definitionKind ?? "probe",
			id: probe.id,
			version: String(probe.version),
			content: {
				...content,
				description: probe.description,
				graph,
				...summarizeProbeDefinition(probe),
				// Computational contract snapshot (owner §8.10, P2 gap #5):
				// historical hashes render their own fields/rules/partition/
				// golden/checks/metrics/identity/outputSchema without the live
				// registry. content_json is a projection — probeHash is unchanged.
				...(contract ? { contract } : {}),
			},
			graph,
		});
		return { workflow, probeHash };
	}

	async function prepareProbeWorkflow(
		probe: ProbeDefinition,
		options: {
			policy: ResolvedPolicy;
			modelOverride?: string;
		},
	): Promise<{ workflow: DurableWorkflow; probeHash: string }> {
		const sourceKey = probe.sourceHash
			? `src:${probe.sourceHash}`
			: probe.content
				? `cnt:${contentHash(probe.content() as Record<string, unknown>)}`
				: "graph";
		const cacheKey = JSON.stringify({
			id: probe.id,
			version: String(probe.version),
			sourceKey,
			policy: options.policy,
			modelOverride: options.modelOverride ?? null,
		});
		let byKey = preparedWorkflowCache.get(probe);
		if (!byKey) {
			byKey = new Map();
			preparedWorkflowCache.set(probe, byKey);
		}
		const hit = byKey.get(cacheKey);
		if (hit) return hit;
		const pending = prepareProbeWorkflowUncached(probe, options).catch(
			(err) => {
				byKey?.delete(cacheKey);
				throw err;
			},
		);
		byKey.set(cacheKey, pending);
		return pending;
	}

	async function markUiProcessLaunch(runId: string): Promise<void> {
		const launchId = process.env.AQVEN_UI_LAUNCH_ID;
		if (launchId) {
			await journal.emit(runId, "ui_process_launch", {
				launchId,
				pid: process.pid,
			});
		}
	}

	async function executeAndFinalize(args: {
		probe: ProbeDefinition;
		workflow?: DurableWorkflow;
		runId: string;
		probeHash: string;
		policy: ResolvedPolicy;
		input?: unknown;
		execute: () => Promise<DurableExecutionResult>;
		reuseResultArtifact?: boolean;
		skipLifecycleHooks?: boolean;
		previousActiveRunId?: string | null;
		retryStartedAt?: string;
		afterStepRowId?: number;
		executionLease?: RestartLease;
		alreadyLeased?: boolean;
	}): Promise<RunSummary> {
		const { probe, runId, probeHash, policy } = args;
		const ownedLease =
			args.executionLease ??
			(args.alreadyLeased
				? undefined
				: await acquireRestartLease(client, runId));
		let finalizedResult: unknown;
		const finalize = async (
			status: RunStatus,
			error?: string,
		): Promise<RunSummary> => {
			const stats = await journal.runStats(runId);
			await journal.finishRun(runId, status as "done" | "error" | "aborted", {
				stats,
				error,
			});
			if (status === "done") {
				await journal.recordIterationDelta(runId, probe.id, probeHash);
			}
			// Lifecycle: reporting hooks must never alter the terminal run status;
			// log hook errors separately (docs/stability-run.md §finalize).
			if (!args.skipLifecycleHooks) {
				try {
					await lifecycle.runCompleted(
						{ runId, probeId: probe.id },
						{
							client,
							...(projectConfig ? { config: projectConfig } : {}),
							probes: new Map([[probe.id, { definition: probe }]]),
							// Owner @96: finalize derive on a worker thread when the
							// registry is on disk (CLI runs) and no test stability
							// override is active — a worker reloads config from disk
							// and must not silently drop an in-process override.
							...(options.probesDir && !stabilityOverrides
								? {
										recomputeWorker: {
											dbUrl,
											probeDir: options.probesDir,
										},
									}
								: {}),
						},
					);
				} catch (hookError) {
					console.error(
						`[lifecycle] runCompleted hook failed for run ${runId}: ${errorMessage(hookError)}`,
					);
				}
			}
			if (activeRunId === runId) {
				activeRunId = args.previousActiveRunId ?? null;
			}
			const rateLimitRows = await client.execute({
				sql: "SELECT COUNT(*) AS count FROM run_events WHERE run_id = ? AND type = 'llm_retry' AND json_extract(payload_json, '$.class') = 'rate_limited'",
				args: [runId],
			});
			const rateLimitedRetries = Number(rateLimitRows.rows[0]?.count ?? 0);
			return {
				runId,
				probeHash,
				status,
				...(finalizedResult !== undefined ? { result: finalizedResult } : {}),
				error,
				...(rateLimitedRetries > 0 ? { rateLimitedRetries } : {}),
			};
		};

		let settledExecutionId: string | undefined;
		let isSuspended = false;
		try {
			const result = await withScope(
				{
					runId,
					policy,
					journal,
					waitForBackpressure,
					maxInFlightWindow,
				},
				args.execute,
			);
			settledExecutionId = result?.executionId;
			if (result?.status === "suspended") {
				const persistedStatus = await workflowMemory.getExecutionStatus(
					result.executionId,
					{ requireInput: true },
				);
				if (persistedStatus !== "suspended") {
					return await finalize(
						"error",
						`workflow ${result.executionId} suspended without durable checkpoint (persisted=${String(persistedStatus)})`,
					);
				}
				const stepIndex = result.suspension?.stepIndex;
				const stepId =
					typeof stepIndex === "number" && args.workflow
						? args.workflow.steps[stepIndex]?.id
						: undefined;
				const suspendData = result.suspension?.suspendData;
				const dataRecord = isPlainRecord(suspendData) ? suspendData : undefined;
				const reasonCode =
					typeof dataRecord?.reasonCode === "string"
						? dataRecord.reasonCode
						: undefined;
				const stageId =
					typeof dataRecord?.stageId === "string" ? dataRecord.stageId : stepId;
				const availableActions = Array.isArray(dataRecord?.availableActions)
					? dataRecord.availableActions.filter(
							(item): item is string => typeof item === "string",
						)
					: undefined;
				const stats = await journal.runStats(runId);
				const suspension = await journal.suspendRun(
					runId,
					{
						...(stepId ? { stepId } : {}),
						...(stageId ? { stageId } : {}),
						...(result.suspension?.reason
							? { reason: result.suspension.reason }
							: {}),
						...(reasonCode ? { reasonCode } : {}),
						...(suspendData !== undefined ? { suspendData } : {}),
						...(availableActions ? { availableActions } : {}),
						...(typeof dataRecord?.childExecutionId === "string"
							? { childExecutionId: dataRecord.childExecutionId }
							: {}),
						...(typeof dataRecord?.childWorkflowId === "string"
							? { childWorkflowId: dataRecord.childWorkflowId }
							: {}),
					},
					{ stats },
				);
				if (activeRunId === runId) {
					activeRunId = args.previousActiveRunId ?? null;
				}
				isSuspended = true;
				return {
					runId,
					probeHash,
					status: "suspended",
					suspension,
				};
			}
			const outputPayload =
				result && typeof result === "object" && "result" in result
					? (result as { result: unknown }).result
					: result;
			if (outputPayload == null) {
				const failedSteps = await client.execute(
					args.afterStepRowId !== undefined
						? {
								sql: "SELECT step_id, error FROM steps WHERE run_id = ? AND status != 'success' AND rowid > ?",
								args: [runId, args.afterStepRowId],
							}
						: args.retryStartedAt
							? {
									sql: "SELECT step_id, error FROM steps WHERE run_id = ? AND status != 'success' AND started_at >= ?",
									args: [runId, args.retryStartedAt],
								}
							: {
									sql: "SELECT step_id, error FROM steps WHERE run_id = ? AND status != 'success'",
									args: [runId],
								},
				);
				const detail = failedSteps.rows
					.map((row) => `${row.step_id}: ${row.error}`)
					.join("; ");
				return await finalize(
					"error",
					`workflow produced no result${detail ? ` — failed steps: ${detail}` : ""}`,
				);
			}
			// Core logs checkpoint/final-state persistence errors without rejecting
			// the execution. Never report a successful run as replayable without
			// an actual durable terminal state and its original input.
			const persistedStatus = await workflowMemory.getExecutionStatus(
				result.executionId,
				{ requireInput: true },
			);
			if (result.status !== "completed" || persistedStatus !== "completed") {
				return await finalize(
					"error",
					`workflow ${result.executionId} is not resumeCapable: durable terminal state was not persisted`,
				);
			}
			const existingResult = args.reuseResultArtifact
				? await journal.getArtifact(runId, "result")
				: undefined;
			if (
				existingResult !== undefined &&
				contentHash(existingResult) !== contentHash(outputPayload)
			) {
				throw new Error(
					`recovery result mismatch for run ${runId}: existing artifact differs from durable output`,
				);
			}
			finalizedResult = outputPayload;
			await writeRunFile(probe.id, runId, "result", outputPayload);
			if (existingResult === undefined) {
				await journal.addArtifact(runId, "result", outputPayload);
			}
			await journal.setRunStatus(runId, "evaluating");

			const evaluateInput =
				args.input !== undefined
					? args.input
					: (await workflowMemory.getWorkflowState(result.executionId))?.input;
			if (probe.evaluate) {
				const rawEvaluateEmbedderInput =
					probe.stability?.embedder ??
					resourceOverrides?.embedder ??
					stabilityOverrides?.embedder ??
					projectConfig?.resources?.embedder;
				const resolvedEvaluateEmbedder = projectEmbedderOf(
					undefined,
					rawEvaluateEmbedderInput,
				);
				const evaluateEmbedder = resolvedEvaluateEmbedder
					? createCachedEmbedder(
							client,
							wrapEmbedderForQueue(resolvedEvaluateEmbedder),
							resourceOverrides?.cache ?? stabilityOverrides?.cache,
						)
					: undefined;
				await probe.evaluate({
					journal,
					runId,
					result: outputPayload,
					input: evaluateInput,
					...(evaluateEmbedder ? { embedder: evaluateEmbedder } : {}),
				});
			}
			const checks = await journal.listChecks(runId);
			const failed = checks.filter((check) => check.status !== "passed");
			if (failed.length > 0) {
				return await finalize(
					"error",
					`checks failed: ${failed.map((check) => check.name).join(", ")}`,
				);
			}
			return await finalize("done");
		} catch (error) {
			return await finalize("error", errorMessage(error));
		} finally {
			if (ownedLease) {
				await ownedLease.release().catch(() => {});
			}
			if (!isSuspended) {
				workflowMemory.releaseExecution(runId);
				if (settledExecutionId && settledExecutionId !== runId) {
					workflowMemory.releaseExecution(settledExecutionId);
				}
			}
		}
	}

	async function runProbe(
		probe: ProbeDefinition,
		runOptions: RunOptions,
	): Promise<RunSummary> {
		const policy = resolvePolicy({
			probe: probe.defaultPolicy,
			cli: runOptions.policyOverride,
		});
		const { workflow, probeHash } = await prepareProbeWorkflow(probe, {
			policy,
			modelOverride: runOptions.modelOverride,
		});

		if (
			runOptions.kind === "full" &&
			!runOptions.force &&
			!runOptions.skipSmokeGate
		) {
			// Gate on probe_hash + dataset identity. NOT input_hash: a smoke is
			// conventionally a subset (input.limit), so identical-input matching
			// would lock the full run forever.
			const smoke = await journal.findDoneSmokeRun(
				probeHash,
				runOptions.datasetRef,
			);
			if (!smoke) throw new SmokeGateError(probe.id);
		}

		// Dataset preparation is probe-level, NOT workflow-level: the runner
		// turns the dataset reference into pure workflow input before the run,
		// so workflows stay I/O-free and composable. A preparation failure is
		// an invalid invocation (like the smoke gate) — it fails before the
		// run exists, with the error on the CLI.
		const input: unknown =
			runOptions.input !== undefined
				? runOptions.input
				: probe.prepareInput
					? await probe.prepareInput({
							datasetPath: runOptions.datasetRef,
							limit: runOptions.limit,
							only: runOptions.only,
						})
					: {
							datasetPath: runOptions.datasetRef,
							...(runOptions.limit !== undefined
								? { limit: runOptions.limit }
								: {}),
						};

		const persistedInput = await journal.offloadMedia(input);
		const runId = await journal.startRun({
			probeHash,
			probeId: probe.id,
			kind: runOptions.kind,
			datasetRef: runOptions.datasetRef,
			input: persistedInput,
			resolvedPolicy: policy,
			modelRequested:
				runOptions.modelOverride ?? agentModels.values().next().value,
			matrixId: runOptions.matrixId,
			pipelineRunId: runOptions.pipelineRunId,
			pipelineId: runOptions.pipelineId,
			itemKey: runOptions.itemKey,
			itemLabel: runOptions.itemLabel,
			variant: runOptions.force
				? { ...runOptions.variant, force: true }
				: runOptions.variant,
			gitSha: gitSha(),
		});
		const prevActiveRunId = activeRunId;
		activeRunId = runId;
		await markUiProcessLaunch(runId);
		// Run input is persisted as a source-of-truth file alongside the result;
		// written immediately so it survives a mid-run crash.
		await writeRunFile(probe.id, runId, "input", persistedInput);

		return executeAndFinalize({
			probe,
			workflow,
			runId,
			probeHash,
			policy,
			input,
			skipLifecycleHooks: runOptions.skipLifecycleHooks,
			previousActiveRunId: prevActiveRunId,
			execute: () =>
				workflow.run(input, {
					executionId: runId,
					checkpointInterval: 1,
					suspendController: createStepSuspendController(),
				}),
		});
	}

	async function resumeProbe(
		probe: ProbeDefinition,
		resumeOptions: ResumeProbeOptions,
	): Promise<RunSummary> {
		const found = await client.execute({
			sql: `SELECT r.run_id, r.probe_id, r.probe_hash, r.kind, r.status,
			             r.dataset_ref, r.model_requested, r.resolved_policy_json,
			             r.matrix_id, r.pipeline_run_id, r.pipeline_id,
			             r.item_key, r.item_label, r.variant_json, r.workflow_execution_id,
			             i.input_json
			      FROM runs r JOIN run_inputs i ON i.run_id = r.run_id
			      WHERE r.run_id = ?`,
			args: [resumeOptions.runId],
		});
		const source = found.rows[0];
		if (!source) throw new Error(`Run not found: ${resumeOptions.runId}`);
		if (source.probe_id !== probe.id) {
			throw new Error(
				`Run ${resumeOptions.runId} belongs to probe ${String(source.probe_id)}, not ${probe.id}`,
			);
		}
		if (source.status === "running") {
			throw new Error(
				`run ${resumeOptions.runId} is running; use restart() for crash recovery instead of timeTravel`,
			);
		}
		if (source.status === "evaluating") {
			throw new Error(
				`run ${resumeOptions.runId} is evaluating; use restart() to recover an interrupted finalize`,
			);
		}

		const storedPolicy = JSON.parse(
			String(source.resolved_policy_json),
		) as ResolvedPolicy;
		const policy = resumeOptions.policyOverride
			? resolvePolicy({
					probe: {
						concurrency: storedPolicy.concurrency,
						retry: storedPolicy.retry,
					},
					cli: resumeOptions.policyOverride,
				})
			: storedPolicy;
		const { workflow, probeHash } = await prepareProbeWorkflow(probe, {
			policy,
			modelOverride: resumeOptions.modelOverride,
		});
		const hashMismatch = probeHash !== String(source.probe_hash);
		if (hashMismatch && !resumeOptions.forceDanger) {
			throw new Error(
				`probe_hash mismatch for run ${resumeOptions.runId}: source ${String(source.probe_hash)}, current ${probeHash} (pass --force-danger only when upstream checkpoint schemas remain compatible)`,
			);
		}
		const sourceExecutionId = source.workflow_execution_id
			? String(source.workflow_execution_id)
			: undefined;
		const sourceState = sourceExecutionId
			? await workflowMemory.getWorkflowState(sourceExecutionId)
			: null;
		if (!sourceExecutionId || !sourceState) {
			throw new Error(
				`run is not replayable: ${resumeOptions.runId} has no durable workflow state`,
			);
		}
		if (sourceState.status === "running") {
			throw new Error(
				`run ${resumeOptions.runId} is running; use restart() for crash recovery instead of timeTravel`,
			);
		}
		if (!workflow.steps.some((step) => step.id === resumeOptions.stepId)) {
			throw new Error(
				`Step '${resumeOptions.stepId}' not found in workflow '${probe.workflow?.id ?? probe.id}'`,
			);
		}

		const input = JSON.parse(String(source.input_json)) as unknown;
		let inputData = resumeOptions.inputData;
		if (resumeOptions.useProbeDefaultInput && probe.resume?.inputData) {
			const originalResult = await journal.getArtifact(
				resumeOptions.runId,
				"result",
			);
			if (originalResult === undefined) {
				throw new Error(
					`Run ${resumeOptions.runId} has no result artifact — nothing to resume from.`,
				);
			}
			inputData = probe.resume.inputData(originalResult, input);
		}
		const sourceVariant = source.variant_json
			? (JSON.parse(String(source.variant_json)) as Record<string, unknown>)
			: {};
		const runId = await journal.startRun({
			probeHash,
			probeId: probe.id,
			kind: source.kind as RunKind,
			datasetRef: String(source.dataset_ref),
			input,
			resolvedPolicy: policy,
			modelRequested:
				resumeOptions.modelOverride ??
				(source.model_requested === null
					? undefined
					: String(source.model_requested)),
			matrixId: source.matrix_id ? String(source.matrix_id) : undefined,
			pipelineRunId: source.pipeline_run_id
				? String(source.pipeline_run_id)
				: undefined,
			pipelineId: source.pipeline_id ? String(source.pipeline_id) : undefined,
			itemKey: source.item_key ? String(source.item_key) : undefined,
			itemLabel: source.item_label ? String(source.item_label) : undefined,
			variant: {
				...sourceVariant,
				resumedFrom: resumeOptions.runId,
				replayFromStep: resumeOptions.stepId,
				...(hashMismatch
					? {
							forceDanger: true,
							sourceProbeHash: String(source.probe_hash),
						}
					: resumeOptions.forceDanger
						? { forceDanger: true }
						: {}),
			},
			gitSha: gitSha(),
		});
		const prevActiveRunId = activeRunId;
		activeRunId = runId;
		await markUiProcessLaunch(runId);
		if (hashMismatch && resumeOptions.forceDanger) {
			await journal.emit(runId, "resume_force_danger", {
				sourceRunId: resumeOptions.runId,
				sourceProbeHash: String(source.probe_hash),
				currentProbeHash: probeHash,
				stepId: resumeOptions.stepId,
			});
		}
		await writeRunFile(probe.id, runId, "input", input);
		if (inputData !== undefined) {
			// run_inputs deliberately preserves the original workflow input. Keep
			// the target override separately so replay is reproducible/auditable.
			await journal.addArtifact(runId, "replay", {
				sourceRunId: resumeOptions.runId,
				sourceExecutionId,
				stepId: resumeOptions.stepId,
				inputData,
			});
		}

		return executeAndFinalize({
			probe,
			workflow,
			runId,
			probeHash,
			policy,
			input,
			previousActiveRunId: prevActiveRunId,
			execute: () =>
				workflowMemory.withReplayRecovery(
					{
						sourceExecutionId,
						sourceState,
						stepIds: workflow.steps.map((step) => step.id),
						inputData,
					},
					() =>
						workflow.timeTravel({
							executionId: sourceExecutionId,
							stepId: resumeOptions.stepId,
							inputData,
						}),
				),
		});
	}

	async function retryProbeInPlace(
		probe: ProbeDefinition,
		retryOptions: RetryProbeInPlaceOptions,
	): Promise<RunSummary> {
		const found = await client.execute({
			sql: `SELECT r.run_id, r.probe_id, r.probe_hash, r.kind, r.status,
			             r.dataset_ref, r.model_requested, r.resolved_policy_json,
			             r.variant_json, r.workflow_execution_id,
			             i.input_json
			      FROM runs r JOIN run_inputs i ON i.run_id = r.run_id
			      WHERE r.run_id = ?`,
			args: [retryOptions.runId],
		});
		const source = found.rows[0];
		if (!source) throw new Error(`Run not found: ${retryOptions.runId}`);
		if (source.probe_id !== probe.id) {
			throw new Error(
				`Run ${retryOptions.runId} belongs to probe ${String(source.probe_id)}, not ${probe.id}`,
			);
		}
		if (source.status === "running") {
			throw new Error(
				`run ${retryOptions.runId} is running; wait for completion or abort before retrying in place`,
			);
		}
		if (source.status === "evaluating") {
			throw new Error(
				`run ${retryOptions.runId} is evaluating; use restart() to recover an interrupted finalize`,
			);
		}
		if (source.status === "suspended") {
			throw new Error(
				`run ${retryOptions.runId} is suspended; use resumeHitlProbe() for human-in-the-loop resume`,
			);
		}

		const storedPolicy = JSON.parse(
			String(source.resolved_policy_json),
		) as ResolvedPolicy;
		const policy = retryOptions.policyOverride
			? resolvePolicy({
					probe: {
						concurrency: storedPolicy.concurrency,
						retry: storedPolicy.retry,
					},
					cli: retryOptions.policyOverride,
				})
			: storedPolicy;
		let { workflow, probeHash } = await prepareProbeWorkflow(probe, {
			policy,
			modelOverride: retryOptions.modelOverride,
		});
		const sourceProbeHash = String(source.probe_hash);
		const hashMismatch = probeHash !== sourceProbeHash;
		if (hashMismatch && !retryOptions.forceDanger) {
			throw new Error(
				`probe_hash mismatch for run ${retryOptions.runId}: source ${sourceProbeHash}, current ${probeHash} (pass --force-danger only when upstream checkpoint schemas remain compatible)`,
			);
		}
		if (hashMismatch) {
			const defCheck = await client.execute({
				sql: "SELECT 1 FROM definitions WHERE hash = ? LIMIT 1",
				args: [probeHash],
			});
			if (defCheck.rows.length === 0) {
				({ workflow, probeHash } = await prepareProbeWorkflowUncached(probe, {
					policy,
					modelOverride: retryOptions.modelOverride,
				}));
			}
		}

		const sourceExecutionId = source.workflow_execution_id
			? String(source.workflow_execution_id)
			: undefined;
		const sourceState = sourceExecutionId
			? await workflowMemory.getWorkflowState(sourceExecutionId)
			: null;
		if (!sourceExecutionId || !sourceState) {
			throw new Error(
				`run is not replayable: ${retryOptions.runId} has no durable workflow state`,
			);
		}
		const effectiveSourceState = retryOptions.mutateSourceState
			? retryOptions.mutateSourceState(sourceState)
			: sourceState;
		if (effectiveSourceState.status === "running") {
			throw new Error(
				`run ${retryOptions.runId} is running; use restart() for crash recovery instead of timeTravel`,
			);
		}
		const resolvedStepId =
			typeof retryOptions.stepId === "function"
				? retryOptions.stepId(effectiveSourceState, workflow.steps)
				: retryOptions.stepId;
		if (!workflow.steps.some((step) => step.id === resolvedStepId)) {
			throw new Error(
				`Step '${resolvedStepId}' not found in workflow '${probe.workflow?.id ?? probe.id}'`,
			);
		}

		const runId = retryOptions.runId;
		const lease = await acquireRestartLease(client, runId);
		let handedOffLease = false;
		try {
			const retryStartedAt = new Date().toISOString();
			const maxStepRowRes = await client.execute({
				sql: "SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM steps WHERE run_id = ?",
				args: [runId],
			});
			const afterStepRowId = Number(maxStepRowRes.rows[0]?.max_rowid ?? 0);

			const sourceVariant = source.variant_json
				? (JSON.parse(String(source.variant_json)) as Record<string, unknown>)
				: {};
			const nextVariant: Record<string, unknown> = {
				...sourceVariant,
				retriedInPlaceAt: retryStartedAt,
				replayFromStep: resolvedStepId,
				...(hashMismatch
					? {
							forceDanger: true,
							sourceProbeHash,
						}
					: retryOptions.forceDanger
						? { forceDanger: true }
						: {}),
			};
			const nextModelRequested =
				retryOptions.modelOverride ??
				(source.model_requested === null
					? null
					: String(source.model_requested));

			await client.batch(
				[
					{
						sql: `UPDATE runs
						      SET status = 'running',
						          probe_hash = ?,
						          suspend_json = NULL,
						          error = NULL,
						          finished_at = NULL,
						          variant_json = ?,
						          model_requested = ?,
						          resolved_policy_json = ?
						      WHERE run_id = ?`,
						args: [
							probeHash,
							stableStringify(nextVariant),
							nextModelRequested,
							stableStringify(policy),
							runId,
						],
					},
					{
						sql: "UPDATE attempts SET status = 'retried' WHERE run_id = ? AND status = 'error'",
						args: [runId],
					},
					{
						sql: "DELETE FROM checks WHERE run_id = ?",
						args: [runId],
					},
					{
						sql: "DELETE FROM metrics WHERE run_id = ?",
						args: [runId],
					},
					{
						sql: "DELETE FROM artifacts WHERE run_id = ? AND name = 'result'",
						args: [runId],
					},
				],
				"write",
			);

			const prevActiveRunId = activeRunId;
			activeRunId = runId;
			await markUiProcessLaunch(runId);
			if (hashMismatch && retryOptions.forceDanger) {
				await journal.emit(runId, "resume_force_danger", {
					sourceRunId: runId,
					sourceProbeHash,
					currentProbeHash: probeHash,
					stepId: resolvedStepId,
					inPlace: true,
				});
			}
			await journal.emit(runId, "run_retried_in_place", {
				stepId: resolvedStepId,
				sourceExecutionId,
				forceDanger: Boolean(retryOptions.forceDanger),
				...(hashMismatch
					? { sourceProbeHash, currentProbeHash: probeHash }
					: {}),
			});
			if (retryOptions.inputData !== undefined) {
				await client.execute({
					sql: "DELETE FROM artifacts WHERE run_id = ? AND name = 'replay'",
					args: [runId],
				});
				await journal.addArtifact(runId, "replay", {
					sourceRunId: runId,
					sourceExecutionId,
					stepId: resolvedStepId,
					inputData: retryOptions.inputData,
				});
			}

			const input = JSON.parse(String(source.input_json)) as unknown;
			handedOffLease = true;
			return executeAndFinalize({
				probe,
				workflow,
				runId,
				probeHash,
				policy,
				input,
				skipLifecycleHooks: retryOptions.skipLifecycleHooks,
				previousActiveRunId: prevActiveRunId,
				retryStartedAt,
				afterStepRowId,
				executionLease: lease,
				execute: () =>
					workflowMemory.withReplayRecovery(
						{
							sourceExecutionId,
							sourceState: effectiveSourceState,
							stepIds: workflow.steps.map((step) => step.id),
							inputData: retryOptions.inputData,
						},
						() =>
							workflow.timeTravel({
								executionId: sourceExecutionId,
								stepId: resolvedStepId,
								inputData: retryOptions.inputData,
							}),
					),
			});
		} catch (err) {
			if (!handedOffLease) {
				await lease.release().catch(() => {});
			}
			throw err;
		}
	}

	async function resumeHitlProbe(
		probe: ProbeDefinition,
		hitlOptions: ResumeHitlOptions,
	): Promise<RunSummary> {
		const found = await client.execute({
			sql: `SELECT r.run_id, r.probe_id, r.probe_hash, r.status,
			             r.resolved_policy_json, r.workflow_execution_id, r.suspend_json,
			             i.input_json
			      FROM runs r JOIN run_inputs i ON i.run_id = r.run_id
			      WHERE r.run_id = ?`,
			args: [hitlOptions.runId],
		});
		const source = found.rows[0];
		if (!source) throw new Error(`Run not found: ${hitlOptions.runId}`);
		if (source.probe_id !== probe.id) {
			throw new Error(
				`Run ${hitlOptions.runId} belongs to probe ${String(source.probe_id)}, not ${probe.id}`,
			);
		}
		if (source.status !== "suspended") {
			throw new Error(
				`Run ${hitlOptions.runId} is in status "${String(source.status)}", expected "suspended"`,
			);
		}
		const storedPolicy = JSON.parse(
			String(source.resolved_policy_json),
		) as ResolvedPolicy;
		const policy = hitlOptions.policyOverride
			? resolvePolicy({
					probe: {
						concurrency: storedPolicy.concurrency,
						retry: storedPolicy.retry,
					},
					cli: hitlOptions.policyOverride,
				})
			: storedPolicy;
		const { workflow, probeHash } = await prepareProbeWorkflow(probe, {
			policy,
			modelOverride: hitlOptions.modelOverride,
		});
		const executionId = source.workflow_execution_id
			? String(source.workflow_execution_id)
			: hitlOptions.runId;
		const input = JSON.parse(String(source.input_json)) as unknown;
		const resumePayload =
			hitlOptions.resumeData !== undefined
				? isPlainRecord(hitlOptions.resumeData) &&
					hitlOptions.action !== undefined &&
					hitlOptions.resumeData.action === undefined
					? { action: hitlOptions.action, ...hitlOptions.resumeData }
					: hitlOptions.resumeData
				: hitlOptions.action !== undefined
					? { action: hitlOptions.action }
					: {};
		const standaloneNote = isPlainRecord(resumePayload)
			? typeof resumePayload.note === "string" &&
				resumePayload.note.trim().length > 0
				? resumePayload.note.trim()
				: typeof resumePayload.comment === "string" &&
						resumePayload.comment.trim().length > 0
					? resumePayload.comment.trim()
					: typeof resumePayload.guidance === "string" &&
							resumePayload.guidance.trim().length > 0
						? resumePayload.guidance.trim()
						: ""
			: "";
		let priorSuspendReason: string | undefined;
		if (standaloneNote.length > 0 && typeof source.suspend_json === "string") {
			try {
				const parsedSusp = JSON.parse(source.suspend_json) as {
					reason?: unknown;
				};
				if (typeof parsedSusp.reason === "string" && parsedSusp.reason.trim()) {
					priorSuspendReason = parsedSusp.reason.trim();
				}
			} catch {
				// ignore malformed suspend_json
			}
		}
		const lease = await acquireRestartLease(client, hitlOptions.runId);
		let handedOffLease = false;
		try {
			const prevActiveRunId = activeRunId;
			activeRunId = hitlOptions.runId;
			await markUiProcessLaunch(hitlOptions.runId);
			await journal.markRunResumed(hitlOptions.runId, resumePayload);
			handedOffLease = true;
			return executeAndFinalize({
				probe,
				workflow,
				runId: hitlOptions.runId,
				probeHash: String(source.probe_hash),
				policy,
				input,
				skipLifecycleHooks: hitlOptions.skipLifecycleHooks,
				previousActiveRunId: prevActiveRunId,
				executionLease: lease,
				execute: async () => {
					const runResume = async () => {
						const resumed =
							await WorkflowRegistry.getInstance().resumeSuspendedWorkflow(
								workflow.id,
								executionId,
								resumePayload,
								hitlOptions.stepId,
							);
						if (!resumed) {
							throw new Error(
								`Failed to resume suspended workflow ${workflow.id} (${executionId})`,
							);
						}
						return resumed as unknown as DurableExecutionResult;
					};
					if (standaloneNote.length > 0 && !hasActiveOperatorGuidance()) {
						return withOperatorGuidance(
							{
								note: standaloneNote,
								...(priorSuspendReason
									? { priorReason: priorSuspendReason }
									: {}),
							},
							runResume,
						);
					}
					return runResume();
				},
			});
		} catch (err) {
			if (!handedOffLease) {
				await lease.release().catch(() => {});
			}
			throw err;
		}
	}

	async function restartProbe(
		probe: ProbeDefinition,
		restartOptions: RestartProbeOptions,
	): Promise<RunSummary> {
		const found = await client.execute({
			sql: `SELECT run_id, probe_id, probe_hash, status, resolved_policy_json,
			             workflow_execution_id
			      FROM runs WHERE run_id = ?`,
			args: [restartOptions.runId],
		});
		const source = found.rows[0];
		if (!source) throw new Error(`Run not found: ${restartOptions.runId}`);
		if (source.probe_id !== probe.id) {
			throw new Error(
				`Run ${restartOptions.runId} belongs to probe ${String(source.probe_id)}, not ${probe.id}`,
			);
		}
		if (!["running", "evaluating", "aborted"].includes(String(source.status))) {
			throw new Error(
				`run ${restartOptions.runId} is not interrupted; restart() is only for crash recovery`,
			);
		}
		const runId = restartOptions.runId;
		const lease = await acquireRestartLease(client, runId);
		try {
			const storedPolicy = JSON.parse(
				String(source.resolved_policy_json),
			) as ResolvedPolicy;
			const policy = restartOptions.policyOverride
				? resolvePolicy({
						probe: {
							concurrency: storedPolicy.concurrency,
							retry: storedPolicy.retry,
						},
						cli: restartOptions.policyOverride,
					})
				: storedPolicy;
			const { workflow, probeHash } = await prepareProbeWorkflow(probe, {
				policy,
				modelOverride: restartOptions.modelOverride,
			});
			if (probeHash !== source.probe_hash) {
				throw new Error(
					`probe_hash mismatch for run ${restartOptions.runId}: source ${String(source.probe_hash)}, current ${probeHash}`,
				);
			}
			const executionId = source.workflow_execution_id
				? String(source.workflow_execution_id)
				: undefined;
			const state = executionId
				? await workflowMemory.getWorkflowState(executionId)
				: null;
			const markInterruptedRows = async (reason: string) => {
				const now = new Date().toISOString();
				await client.batch(
					[
						{
							sql: `UPDATE attempts SET status = 'error', error = ?
						      WHERE run_id = ? AND status = 'running'`,
							args: [reason, runId],
						},
						{
							sql: `UPDATE steps SET status = 'error', error = ?, finished_at = ?
						      WHERE run_id = ? AND status = 'running'`,
							args: [reason, now, runId],
						},
					],
					"write",
				);
			};
			if (executionId && state?.status === "completed") {
				// Crash after workflow completion but before/during journal finalize:
				// adopt the durable output instead of destroying it or recomputing steps.
				activeRunId = runId;
				await journal.emit(runId, "run_restart", {
					executionId,
					mode: "finalize-completed",
				});
				return await executeAndFinalize({
					probe,
					runId,
					probeHash,
					policy,
					input: state.input,
					reuseResultArtifact: true,
					alreadyLeased: true,
					execute: async () => ({
						executionId,
						status: "completed",
						result: state.output,
					}),
				});
			}
			if (!executionId || !state || state.status !== "running") {
				const error = `run is not restartable: ${runId} has no running durable checkpoint`;
				await markInterruptedRows(error);
				const stats = await journal.runStats(runId);
				await journal.finishRun(runId, "error", { stats, error });
				return { runId, probeHash, status: "error", error };
			}

			activeRunId = runId;
			await markUiProcessLaunch(runId);
			await markInterruptedRows(
				"interrupted by process crash; awaiting restart recomputation",
			);
			await journal.emit(runId, "run_restart", { executionId });
			return await executeAndFinalize({
				probe,
				runId,
				probeHash,
				policy,
				input: state.input,
				alreadyLeased: true,
				execute: () => workflow.restart(executionId),
			});
		} finally {
			await lease.release();
		}
	}

	const defaultResolvedEmbedder = projectEmbedderOf(
		projectConfig,
		resourceOverrides?.embedder ?? stabilityOverrides?.embedder,
	);
	const runtimeEmbedder = defaultResolvedEmbedder
		? createCachedEmbedder(
				client,
				wrapEmbedderForQueue(defaultResolvedEmbedder),
				resourceOverrides?.cache ?? stabilityOverrides?.cache,
			)
		: undefined;

	return {
		journal,
		client,
		...(projectConfig ? { config: projectConfig } : {}),
		...(runtimeEmbedder ? { embedder: runtimeEmbedder } : {}),
		maxInFlightWindow,
		waitForBackpressure,
		releaseExecution: (executionId: string) =>
			workflowMemory.releaseExecution(executionId),
		compactExecutionStateIfOversized: (
			executionId: string,
			thresholdBytes?: number,
		) =>
			workflowMemory.compactExecutionStateIfOversized(
				executionId,
				thresholdBytes,
			),
		agent,
		runProbe,
		resumeProbe,
		retryProbeInPlace,
		resumeHitlProbe,
		restartProbe,
		prepareProbeWorkflow,
		abortCurrentRun: async () => {
			const runId = activeRunId;
			if (!runId) return;
			// Clear first: a second signal must not double-finalize the same run.
			activeRunId = null;
			await journal.finishRun(runId, "aborted", {
				error: "aborted by signal",
			});
			workflowMemory.releaseExecution(runId);
		},
		close: async () => {
			let closeError: unknown;
			for (const closeResource of [
				() => voltAgent.shutdown(),
				() => workflowMemory.close(),
				() => journal.close(),
			]) {
				try {
					await closeResource();
				} catch (error) {
					closeError ??= error;
				}
			}
			for (const removeListener of ownedListenerRemovers) {
				removeListener();
			}
			const wfRegistry = WorkflowRegistry.getInstance();
			for (const wf of ownedWorkflows) {
				if (wfRegistry.getWorkflow(wf.id)?.workflow === (wf as never)) {
					wfRegistry.unregisterWorkflow(wf.id);
				}
			}
			ownedWorkflows.clear();
			if (closeError) throw closeError;
		},
	};
}
