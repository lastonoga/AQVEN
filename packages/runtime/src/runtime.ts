import { execSync } from "node:child_process";
import path from "node:path";
import { contentHash, currentScope, withScope } from "@aqven/core";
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
import { createJournalHooks } from "@aqven/journal";
import { Journal, type RunKind, type RunStatus } from "@aqven/journal";
import { defineInference } from "@aqven/patterns";
import type { DatasetRef, PlatformAgentConfig } from "@aqven/patterns";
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
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import {
	Agent,
	type ObservabilityStorageAdapter,
	VoltAgent,
	createVoltAgentObservability,
} from "@voltagent/core";
import { createPinoLogger } from "@voltagent/logger";
import { z } from "zod";
import {
	type Embedder,
	type EmbeddingAdapterLike,
	loadAqvenConfig,
	projectEmbedderOf,
	queueOptionsOf,
} from "./config";
import { probeContractSnapshot } from "./contract-snapshot";
import { createDbEmbeddingCache } from "./embedding-cache";
import { serializeWorkflowGraph } from "./graph";
import { createCachedEmbedder, createLifecycleRegistry } from "./lifecycle";
import { LlmQueue, type LlmQueueOptions, routeKeyOf } from "./llm-queue";
import { acquireRestartLease } from "./restart-lease";

const SYSTEM_APPEND_KEY = Symbol.for("aqven.agent.systemAppend");

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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
}

interface DurableWorkflow {
	steps: Array<{ id: string }>;
	run: (
		input: unknown,
		options: { executionId: string; checkpointInterval: number },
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

export interface ProbeDefinition {
	id: string;
	version: number | string;
	description?: string;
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
	modelOverride?: string;
	policyOverride?: RunOptions["policyOverride"];
}

export interface RestartProbeOptions {
	runId: string;
	modelOverride?: string;
	policyOverride?: RunOptions["policyOverride"];
}

export interface RunSummary {
	runId: string;
	probeHash: string;
	status: RunStatus;
	error?: string;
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
				model: typeof config.model === "string" ? config.model : "<prebuilt>",
				instructions:
					typeof config.instructions === "string"
						? config.instructions
						: undefined,
				maxRetries: config.maxRetries,
				providerOptions: config.providerOptions,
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
	agent: (config: PlatformAgentConfig) => Agent;
	runProbe: (
		probe: ProbeDefinition,
		options: RunOptions,
	) => Promise<RunSummary>;
	resumeProbe: (
		probe: ProbeDefinition,
		options: ResumeProbeOptions,
	) => Promise<RunSummary>;
	restartProbe: (
		probe: ProbeDefinition,
		options: RestartProbeOptions,
	) => Promise<RunSummary>;
	abortCurrentRun: () => Promise<void>;
	close: () => Promise<void>;
}

export async function createProbeRuntime(
	options: {
		dbUrl?: string;
		blobsDir?: string;
		openrouterApiKey?: string;
		/** Model factory override (selftests: deterministic mock instead of
		 * OpenRouter). Receives the requested model id. */
		modelFactory?: (modelId: string) => object;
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
	const projectConfig = (await loadAqvenConfig(options.probesDir)) ?? undefined;
	const resourceOverrides = options.resources;
	const stabilityOverrides = options.stability;
	const llmQueue = new LlmQueue(
		options.llmQueue ?? queueOptionsOf(projectConfig ?? {}),
	);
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

	function agent(config: PlatformAgentConfig): Agent {
		const modelRequested =
			typeof config.model === "string"
				? config.model
				: Array.isArray(config.model)
					? (() => {
							const first =
								config.model.find((entry) => entry.enabled !== false) ??
								config.model[0];
							if (!first) return undefined;
							return typeof first.model === "string" ? first.model : first.id;
						})()
					: undefined;
		if (modelRequested && !agentModels.includes(modelRequested)) {
			agentModels.push(modelRequested);
		}
		void journal
			.registerDefinition({
				hash: contentHash({
					kind: "agent",
					name: config.name,
					instructions: config.instructions,
					model: modelRequested ?? "custom",
				}),
				kind: "agent",
				id: config.name,
				version: "1",
				content: {
					name: config.name,
					instructions: config.instructions,
					model: modelRequested ?? "custom",
				},
			})
			.catch(() => {
				// registration is idempotent; failures must not break agent creation
			});

		const journalHooks = createJournalHooks(journal, {
			agentName: config.name,
			modelRequested,
		});
		const userHooks = (config.hooks ?? {}) as Record<
			string,
			((...args: never[]) => unknown) | undefined
		>;
		const mergedHooks: Record<string, unknown> = { ...journalHooks };
		for (const [name, hook] of Object.entries(userHooks)) {
			const ours = mergedHooks[name] as
				| ((...args: never[]) => unknown)
				| undefined;
			if (typeof hook !== "function") continue;
			mergedHooks[name] = ours
				? async (...args: unknown[]) => {
						await (ours as (...a: unknown[]) => unknown)(...args);
						return (hook as (...a: unknown[]) => unknown)(...args);
					}
				: hook;
		}

		const resolveModelRef = (rawModel: unknown): unknown =>
			typeof rawModel === "string"
				? options.modelFactory
					? options.modelFactory(rawModel)
					: createOpenRouter({
							apiKey:
								options.openrouterApiKey ??
								process.env.OPENROUTER_API_KEY ??
								"",
						})(rawModel)
				: rawModel;

		const DEFAULT_ATTEMPT_TIMEOUT_MS = 1_800_000;
		const attemptTimeoutMs =
			config.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
		const providerOnly = (
			config.providerOptions as
				| { openrouter?: { provider?: { only?: string[] } } }
				| undefined
		)?.openrouter?.provider?.only?.[0];

		const wrapModelObject = (
			rawModelObj: unknown,
			modelLabel: string,
			maxRetries: number,
		): Record<string, unknown> => {
			const queueKey = routeKeyOf({
				provider: providerOnly,
				model: modelLabel,
			});
			const doGenerateOnce = async (...args: unknown[]): Promise<unknown> => {
				// FIFO-throttle: enqueue all LLM calls by route and grant in order.
				const queuedAt = Date.now();
				const release = await llmQueue.acquire(queueKey);
				const queueWaitMs = Date.now() - queuedAt;
				const inner = rawModelObj as {
					doGenerate: (...a: never[]) => Promise<unknown>;
				};
				const baseDoGenerate = inner.doGenerate.bind(inner);
				const guarded = Promise.resolve(
					baseDoGenerate(...(args as never[])),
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
								llmQueue.reportOutcome(queueKey);
								return result;
							},
							(error: unknown) => {
								llmQueue.reportOutcome(
									queueKey,
									error instanceof PlatformError ? error.class : undefined,
								);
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
				let attempt = 0;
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
					try {
						return await doGenerateOnce(...args);
					} catch (error) {
						const classified = classifyError(error);
						const untilSuccess =
							config.retryPolicy === "aggressive" &&
							classified.class === "rate_limited";
						if (
							!classified.retryable ||
							(!untilSuccess && attempt >= maxRetries)
						) {
							throw classified;
						}
						const waitMs = backoffMs(classified, attempt);
						const scope = currentScope();
						if (scope?.journal?.emit) {
							await scope.journal.emit(scope.runId, "llm_retry", {
								stepRowId: scope.stepRowId ?? null,
								route: queueKey,
								attempt: attempt + 1,
								maxRetries,
								retryBudget: untilSuccess ? "until_success" : "bounded",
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
						attempt += 1;
					}
				}
			};
			return {
				...(rawModelObj as Record<string, unknown>),
				doGenerate: generateWithRetry,
			};
		};

		const wrapModelTarget = (
			rawTarget: unknown,
			modelLabel: string,
			maxRetries: number,
		) => {
			const resolved = resolveModelRef(rawTarget);
			return typeof resolved === "function"
				? async (...fnArgs: unknown[]) =>
						wrapModelObject(
							await (resolved as (...a: unknown[]) => unknown)(...fnArgs),
							modelLabel,
							maxRetries,
						)
				: wrapModelObject(resolved, modelLabel, maxRetries);
		};

		// Preserve Array structure when config.model is VoltAgent's fallback list
		// so VoltAgent executes fallback candidates and triggers hooks.onFallback.
		const timedModel = Array.isArray(config.model)
			? config.model.map((entry) => {
					const entryLabel =
						typeof entry.model === "string"
							? entry.model
							: (entry.id ??
								(entry.model as { modelId?: string } | undefined)?.modelId ??
								String(modelRequested));
					return {
						...entry,
						maxRetries: 0,
						model: wrapModelTarget(
							entry.model,
							entryLabel,
							entry.maxRetries ?? config.maxRetries ?? 0,
						),
					};
				})
			: wrapModelTarget(
					config.model,
					modelRequested ??
						(config.model as { modelId?: string } | undefined)?.modelId ??
						"undefined",
					config.maxRetries ?? 0,
				);

		const baseInstructions = config.instructions ?? "";
		const agent = new Agent({
			name: config.name,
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
		});

		// Agent-level defaults and per-call extra `system` instructions are applied
		// on EVERY call via context injection so VoltAgent builds one system message.
		const baseGenerateText = agent.generateText.bind(agent);
		agent.generateText = ((input: unknown, callOptions: unknown) => {
			const incoming = isPlainRecord(callOptions) ? callOptions : undefined;
			const {
				system,
				context: incomingContext,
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
			return baseGenerateText(
				input as never,
				{
					...(config.providerOptions !== undefined
						? { providerOptions: config.providerOptions }
						: {}),
					...config.callDefaults,
					...restCallOptions,
					...(nextContext !== undefined ? { context: nextContext } : {}),
				} as never,
			);
		}) as never;
		return agent;
	}

	const preparedWorkflowCache = new WeakMap<
		ProbeDefinition,
		Map<string, Promise<{ workflow: DurableWorkflow; probeHash: string }>>
	>();

	async function prepareProbeWorkflowUncached(
		probe: ProbeDefinition,
		options: {
			policy: ResolvedPolicy;
			modelOverride?: string;
		},
	) {
		const { policy } = options;
		const agentFor = (config: PlatformAgentConfig) =>
			agent({
				...config,
				model: options.modelOverride ?? config.model,
				maxRetries: config.maxRetries ?? policy.maxRetries,
				retryPolicy: policy.retry,
			});
		const resolvedEmbedder = projectEmbedderOf(
			projectConfig,
			resourceOverrides?.embedder ?? stabilityOverrides?.embedder,
		);
		const resolvedCache: WorkflowResources["cache"] =
			resourceOverrides?.cache !== undefined
				? resourceOverrides.cache
				: stabilityOverrides?.cache !== undefined
					? stabilityOverrides.cache
					: resolvedEmbedder
						? createDbEmbeddingCache(client, resolvedEmbedder)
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
		const chain = (
			probe.workflow
				? probe.workflow.build(ctx.inferences as never, {
						chain: createWorkflowChain(
							{
								id: probe.workflow.id ?? probe.id,
								name: probe.workflow.name ?? probe.id,
								input: probe.workflow.input,
								result: probe.workflow.result ?? z.any(),
							} as never,
							mergeResources,
						),
						resources,
						config,
						stability,
					})
				: (probe.build as (context: ProbeBuildContext) => RunnableChain)(ctx)
		) as RunnableChain;
		const workflow = (chain as DurableChain).toWorkflow();
		voltAgent.registerWorkflow(workflow as never);
		const graph = serializeWorkflowGraph(chain);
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
			kind: "probe",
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
		runId: string;
		probeHash: string;
		policy: ResolvedPolicy;
		input?: unknown;
		execute: () => Promise<DurableExecutionResult>;
		reuseResultArtifact?: boolean;
	}): Promise<RunSummary> {
		const { probe, runId, probeHash, policy } = args;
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
			activeRunId = null;
			const rateLimitRows = await client.execute({
				sql: "SELECT COUNT(*) AS count FROM run_events WHERE run_id = ? AND type = 'llm_retry' AND json_extract(payload_json, '$.class') = 'rate_limited'",
				args: [runId],
			});
			const rateLimitedRetries = Number(rateLimitRows.rows[0]?.count ?? 0);
			return {
				runId,
				probeHash,
				status,
				error,
				...(rateLimitedRetries > 0 ? { rateLimitedRetries } : {}),
			};
		};

		let settledExecutionId: string | undefined;
		try {
			const result = await withScope({ runId, policy, journal }, args.execute);
			settledExecutionId = result?.executionId;
			const outputPayload =
				result && typeof result === "object" && "result" in result
					? (result as { result: unknown }).result
					: result;
			if (outputPayload == null) {
				const failedSteps = await client.execute({
					sql: "SELECT step_id, error FROM steps WHERE run_id = ? AND status != 'success'",
					args: [runId],
				});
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
				const rawEvaluateEmbedder =
					probe.stability?.embedder ??
					resourceOverrides?.embedder ??
					stabilityOverrides?.embedder ??
					projectConfig?.resources?.embedder;
				const evaluateEmbedder = rawEvaluateEmbedder
					? createCachedEmbedder(
							client,
							rawEvaluateEmbedder,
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
			workflowMemory.releaseExecution(runId);
			if (settledExecutionId && settledExecutionId !== runId) {
				workflowMemory.releaseExecution(settledExecutionId);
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

		if (runOptions.kind === "full" && !runOptions.force) {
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
		const input: unknown = probe.prepareInput
			? await probe.prepareInput({
					datasetPath: runOptions.datasetRef,
					limit: runOptions.limit,
					only: runOptions.only,
				})
			: (runOptions.input ?? {
					datasetPath: runOptions.datasetRef,
					...(runOptions.limit !== undefined
						? { limit: runOptions.limit }
						: {}),
				});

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
			variant: runOptions.force
				? { ...runOptions.variant, force: true }
				: runOptions.variant,
			gitSha: gitSha(),
		});
		activeRunId = runId;
		await markUiProcessLaunch(runId);
		// Run input is persisted as a source-of-truth file alongside the result;
		// written immediately so it survives a mid-run crash.
		await writeRunFile(probe.id, runId, "input", persistedInput);

		return executeAndFinalize({
			probe,
			runId,
			probeHash,
			policy,
			input,
			execute: () =>
				workflow.run(input, { executionId: runId, checkpointInterval: 1 }),
		});
	}

	async function resumeProbe(
		probe: ProbeDefinition,
		resumeOptions: ResumeProbeOptions,
	): Promise<RunSummary> {
		const found = await client.execute({
			sql: `SELECT r.run_id, r.probe_id, r.probe_hash, r.kind, r.status,
			             r.dataset_ref, r.model_requested, r.resolved_policy_json,
			             r.matrix_id, r.variant_json, r.workflow_execution_id,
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
		if (probeHash !== source.probe_hash) {
			throw new Error(
				`probe_hash mismatch for run ${resumeOptions.runId}: source ${String(source.probe_hash)}, current ${probeHash}`,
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
			variant: {
				...sourceVariant,
				resumedFrom: resumeOptions.runId,
				replayFromStep: resumeOptions.stepId,
			},
			gitSha: gitSha(),
		});
		activeRunId = runId;
		await markUiProcessLaunch(runId);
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
			runId,
			probeHash,
			policy,
			input,
			execute: () =>
				workflowMemory.withReplayRecovery(
					{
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
				execute: () => workflow.restart(executionId),
			});
		} finally {
			await lease.release();
		}
	}

	return {
		journal,
		agent,
		runProbe,
		resumeProbe,
		restartProbe,
		abortCurrentRun: async () => {
			const runId = activeRunId;
			if (!runId) return;
			// Clear first: a second signal must not double-finalize the same run.
			activeRunId = null;
			await journal.finishRun(runId, "aborted", {
				error: "aborted by signal",
			});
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
			if (closeError) throw closeError;
		},
	};
}
