import { execSync } from "node:child_process";
import type {
	ConcurrencyPolicy,
	ResolvedPolicy,
	RetryPolicyName,
} from "@aqven/core";
import type {
	Journal,
	RunKind,
	RunStatus,
	RunSuspensionSnapshot,
} from "@aqven/journal";
import type {
	DatasetRef,
	DefinedWorkflow,
	PlatformAgentConfig,
	WorkflowResources,
} from "@aqven/patterns";
import type {
	GoldenTargets,
	MetricKind,
	MetricPolarity,
	MetricTarget,
	MetricUnit,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import type { Agent, WorkflowStateEntry } from "@voltagent/core";
import type { z } from "zod";
import type { AqvenConfig, Embedder, EmbeddingAdapterLike } from "../config";
import type {
	CircuitOptions,
	LlmCallInterceptor,
	LlmQueueOptions,
	LlmQueuePort,
} from "../ports/llm-port";
import type { StabilitySpec } from "../stability";

export type { PlatformAgentConfig } from "@aqven/patterns";
export type { DefinedWorkflow as WorkflowDefinition } from "@aqven/patterns";

/**
 * Minimal shape of a runnable workflow chain (structural, VoltAgent-compatible).
 * The runner executes the durable workflow returned by `toWorkflow()`, not this
 * schema-specific `run` method. `never` keeps the erased boundary assignable
 * from every typed chain without pretending arbitrary input is safe.
 */
export interface RunnableChain {
	id?: unknown;
	config?: { id?: unknown };
	steps?: unknown;
	run: (input: never) => Promise<{ result?: unknown }>;
}

export interface DurableExecutionResult {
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

export interface DurableWorkflow {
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

export type DurableChain = RunnableChain & {
	toWorkflow: () => DurableWorkflow;
};

export interface InheritedAgentDefaults {
	modelOverride?: string;
	defaultMaxRetries?: number;
	defaultRetryPolicy?: RetryPolicyName;
}

export interface ProbeBuildContext {
	/** Only way to create an agent inside a probe: journaled + registered. */
	agent: (config: PlatformAgentConfig) => Agent;
	/** Declared inferences, materialized (`defineInference` per entry). */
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
	/** sha256 of every `.ts` file in the probe folder (set by the registry). */
	sourceHash?: string;
	/** Hash-safe declarative contract metadata loaded from a `checks.json` sidecar. */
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
	workflow?: DefinedWorkflow<never>;
	inferences?: Record<string, unknown>;
	defaultPolicy?: {
		concurrency?: ConcurrencyPolicy;
		retry?: RetryPolicyName;
	};
	build?: (ctx: ProbeBuildContext) => RunnableChain;
	content?: () => unknown;
	evaluate?: (ctx: ProbeEvaluateContext) => Promise<void>;
	prepareInput?: (ref: DatasetRef) => Promise<unknown>;
	resume?: {
		stepId: string;
		inputData?: (originalResult: unknown, originalInput: unknown) => unknown;
	};
	stability?: StabilitySpec & {
		schema?: z.ZodType;
	};
	golden?: {
		set?: string;
		file?: string;
		// biome-ignore lint/suspicious/noExplicitAny: allows callers to annotate a narrower payload shape cleanly
		adapt?: (payload: any, itemKey: string) => Record<string, unknown>;
		stabilityItemAdapter?: (
			payload: unknown,
			itemKey: string,
		) => Record<string, unknown>;
		targets?: GoldenTargets;
	};
}

export interface RunOptions {
	datasetRef: string;
	limit?: number;
	only?: string[];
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
	inputData?: unknown;
	useProbeDefaultInput?: boolean;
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
	/** When true, runs interrupted before their first durable VoltAgent checkpoint restart from step 0 into the same `runId`. */
	allowFreshStartWhenMissingState?: boolean;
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
	resumeData?: unknown;
	action?: string;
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

export interface ProbeRuntimeOptions {
	dbUrl?: string;
	blobsDir?: string;
	/** Mock/selftest model factory override (`aqven probe test`, `pipeline validate`). */
	modelFactory?: (modelId: string) => unknown;
	/** Direct project configuration override (takes precedence over loading `aqven.config.ts`). */
	config?: AqvenConfig;
	/**
	 * Polymorphic `LlmQueuePort` (`LlmQueue` or `BrokeredLlmQueue`) or route-limit
	 * configuration (`LlmQueueOptions`). When omitted, loaded from `aqven.config.ts`.
	 */
	llmQueue?: LlmQueuePort | (LlmQueueOptions & CircuitOptions);
	/**
	 * Optional call interceptor (e.g. `BatchCallInterceptor`). Defaults to an
	 * adapter bridging `currentBatchStageContext()` for in-process batch callers.
	 */
	llmCallInterceptor?: LlmCallInterceptor;
	/** Probes dir — used to locate the project config (its parent). */
	probesDir?: string;
	/** Test override merged over `aqven.config` resources/stability. */
	resources?: {
		embedder?: WorkflowResources["embedder"] | EmbeddingAdapterLike;
		cache?: WorkflowResources["cache"];
	};
	/** Test override merged over `aqven.config` stability. */
	stability?: {
		embedder?: WorkflowResources["embedder"] | EmbeddingAdapterLike;
		cache?: WorkflowResources["cache"];
		embeddingThreshold?: number;
		[key: string]: unknown;
	};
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

export function isPlainRecord(
	value: unknown,
): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPlainObjectLiteral(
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

export function mergeProviderOptions(
	base: Record<string, unknown> | undefined,
	override: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!base && !override) return undefined;
	if (!base) return override;
	if (!override) return base;
	return deepMergeProviderRecords(base, override);
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

export function isAgentInstance(value: unknown): value is Agent {
	return (
		!!value &&
		typeof value === "object" &&
		typeof (value as { generateText?: unknown }).generateText === "function"
	);
}

export function isLlmQueuePort(value: unknown): value is LlmQueuePort {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { acquireSlot?: unknown }).acquireSlot === "function"
	);
}

export function gitSha(): string | undefined {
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

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Canonical run file on disk (source of truth, agent-editable). */
export async function writeRunFile(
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
