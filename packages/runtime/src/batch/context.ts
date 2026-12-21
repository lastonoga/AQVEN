/**
 * Batch control-flow signal, AsyncLocalStorage stage context, leaf-step
 * barrier tracker, and call-option tool inspection.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { AqvenError } from "@aqven/core";
import type { Client } from "@libsql/client";
import type { BatchWaveCollector } from "./collector";
import type { AqvenBatchConfig, BatchTransport } from "./types";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Control-flow signal thrown when an eligible LLM call is captured into the
 * active wave's `BatchWaveCollector`.
 *
 * - `name = "AbortError"` + `isRetryable = false` prevents VoltAgent / AI SDK
 *   from retrying or hopping to fallback models during the collection pass.
 * - `message = "WORKFLOW_CANCELLED"` ensures `@aqven/patterns`
 *   `isWorkflowControlSignal(err)` returns `true` (so `andForEach` with
 *   `containment: "collect"` propagates it instead of recording an item error)
 *   and VoltAgent's `workflow.run` exits the pass cleanly without error logs.
 */
export class BatchPendingSignal extends AqvenError {
	readonly isAqvenBatchPending = true as const;
	declare readonly retryable: false;
	declare readonly isRetryable: false;
	readonly stageId: string;
	readonly requestHash: string;

	constructor(stageId: string, requestHash: string) {
		super("batch_pending_signal", "WORKFLOW_CANCELLED", { retryable: false });
		this.name = "AbortError";
		this.stageId = stageId;
		this.requestHash = requestHash;
	}
}

/** Detect `BatchPendingSignal` directly or wrapped inside `VoltAgentError` / `Error.cause`. */
export function isBatchPendingSignal(error: unknown): boolean {
	let current: unknown = error;
	for (
		let depth = 0;
		depth < 8 && current !== null && typeof current === "object";
		depth += 1
	) {
		if (
			(current as { isAqvenBatchPending?: unknown }).isAqvenBatchPending ===
			true
		) {
			return true;
		}
		const rec = current as {
			originalError?: unknown;
			cause?: unknown;
			error?: unknown;
		};
		const next = rec.originalError ?? rec.cause ?? rec.error;
		if (next === current) break;
		current = next;
	}
	return false;
}

export interface BatchStageStepTracker {
	onStepStart(stepRowId: string, parentStepRowId?: string): void;
	onStepFinish(stepRowId: string): void;
	onCallEnter(stepRowId?: string): () => void;
	onCollectorHit(stepRowId?: string): Promise<void>;
	waitForInFlight(): Promise<void>;
}

export function createBatchStageStepTracker(): BatchStageStepTracker {
	const activeSteps = new Set<string>();
	const nonLeafSteps = new Set<string>();
	const collectedSteps = new Set<string>();
	let activeCalls = 0;
	let waitingResolvers: Array<() => void> = [];
	let drainResolvers: Array<() => void> = [];

	const leafCount = (): number => {
		let count = 0;
		for (const id of activeSteps) {
			if (!nonLeafSteps.has(id)) count += 1;
		}
		return count;
	};

	const checkUnblock = () => {
		const leaves = leafCount();
		if (leaves === 0 || collectedSteps.size >= leaves) {
			const toWake = waitingResolvers;
			waitingResolvers = [];
			for (const resolve of toWake) resolve();
		}
		if (activeCalls === 0 && activeSteps.size === 0) {
			const toDrain = drainResolvers;
			drainResolvers = [];
			for (const resolve of toDrain) resolve();
		}
	};

	return {
		onStepStart(stepRowId: string, parentStepRowId?: string) {
			if (parentStepRowId) {
				nonLeafSteps.add(parentStepRowId);
			}
			activeSteps.add(stepRowId);
		},
		onStepFinish(stepRowId: string) {
			activeSteps.delete(stepRowId);
			collectedSteps.delete(stepRowId);
			checkUnblock();
		},
		onCallEnter(_stepRowId?: string) {
			activeCalls += 1;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				activeCalls -= 1;
				checkUnblock();
			};
		},
		async onCollectorHit(stepRowId?: string): Promise<void> {
			if (stepRowId) {
				collectedSteps.add(stepRowId);
			}
			// Yield one macrotask first so sibling `andForEach` workers started in the
			// same tick enter `startStep` / model wrapper before we check leaf counts.
			await new Promise<void>((resolve) => setImmediate(resolve));
			const leaves = leafCount();
			if (leaves === 0 || collectedSteps.size >= leaves) {
				checkUnblock();
				return;
			}
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 15_000);
				timer.unref?.();
				waitingResolvers.push(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		},
		async waitForInFlight(): Promise<void> {
			if (activeCalls === 0 && activeSteps.size === 0) return;
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 2000);
				timer.unref?.();
				drainResolvers.push(() => {
					clearTimeout(timer);
					resolve();
				});
				checkUnblock();
			});
		},
	};
}

export interface BatchStageContext {
	readonly pipelineRunId: string;
	readonly pipelineId: string;
	readonly runId: string;
	readonly itemKey: string;
	readonly stageId: string;
	readonly waveIndex: number;
	readonly mode: "collect_or_execute" | "execute_only";
	readonly batchConfig: AqvenBatchConfig;
	readonly transportOverride?: BatchTransport;
	readonly client?: Client;
	readonly collector: BatchWaveCollector;
	readonly mediaUrlCache: Map<string, Promise<string>>;
	readonly repairedStepRowIds: Set<string>;
	readonly dedupHydratedStepRowIds: Set<string>;
	readonly syncBypassRequestKeys: Set<string>;
	readonly consumedBatchItemsInPass: Set<string>;
	readonly tracker: BatchStageStepTracker;
	onPendingSignal(): void;
	readonly sawPendingSignal: boolean;
}

const batchStageAls = new AsyncLocalStorage<BatchStageContext>();

export function withBatchStageContext<T>(
	ctx: BatchStageContext,
	fn: () => Promise<T>,
): Promise<T> {
	return batchStageAls.run(ctx, fn);
}

export function currentBatchStageContext(): BatchStageContext | undefined {
	return batchStageAls.getStore();
}

export function createBatchStageContext(init: {
	pipelineRunId: string;
	pipelineId: string;
	runId: string;
	itemKey: string;
	stageId: string;
	waveIndex: number;
	mode?: "collect_or_execute" | "execute_only";
	batchConfig: AqvenBatchConfig;
	transportOverride?: BatchTransport;
	client?: Client;
	collector: BatchWaveCollector;
	mediaUrlCache: Map<string, Promise<string>>;
	syncBypassRequestKeys?: Set<string>;
}): BatchStageContext {
	let pending = false;
	return {
		pipelineRunId: init.pipelineRunId,
		pipelineId: init.pipelineId,
		runId: init.runId,
		itemKey: init.itemKey,
		stageId: init.stageId,
		waveIndex: init.waveIndex,
		mode: init.mode ?? "collect_or_execute",
		batchConfig: init.batchConfig,
		transportOverride: init.transportOverride,
		...(init.client ? { client: init.client } : {}),
		collector: init.collector,
		mediaUrlCache: init.mediaUrlCache,
		repairedStepRowIds: new Set<string>(),
		dedupHydratedStepRowIds: new Set<string>(),
		syncBypassRequestKeys: init.syncBypassRequestKeys ?? new Set<string>(),
		consumedBatchItemsInPass: new Set<string>(),
		tracker: createBatchStageStepTracker(),
		onPendingSignal() {
			pending = true;
		},
		get sawPendingSignal() {
			return pending;
		},
	};
}

export function hasActiveToolsInCallOptions(
	callOptions: Record<string, unknown> | undefined,
): boolean {
	if (!callOptions) return false;
	const tools = callOptions.tools;
	if (!Array.isArray(tools) || tools.length === 0) return false;
	const toolChoice = isPlainRecord(callOptions.toolChoice)
		? callOptions.toolChoice.type
		: callOptions.toolChoice;
	return toolChoice !== "none";
}
