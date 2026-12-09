import {
	type ConcurrencyPolicy,
	type ResolvedPolicy,
	currentScope,
	resolveConcurrencyLimit,
	withScope,
} from "@aqven/core";

export interface StepRunContext<TData, TItem> {
	data: TData;
	/** The current item (foreach) or the data itself (single step). */
	item: TItem;
	index: number;
	/**
	 * Passthrough of VoltAgent's step-data accessor: read any previous
	 * step's {input, output} — required by reduce steps after a foreach
	 * (foreach replaces the workflow data with the results array).
	 */
	getStepData?: (
		stepId: string,
	) => { input: unknown; output: unknown } | undefined;
}

/**
 * Unified step contract for the platform. One shape for every step a probe
 * describes; compiles to a native VoltAgent step config (`andThen` or
 * `andForEach`). It is additive, not a cage: anything the contract does not
 * express can still be written as a raw VoltAgent step next to it.
 *
 * What the contract adds on top of VoltAgent (each item verified against
 * @voltagent/core 2.11 docs and dist):
 * - containment: VoltAgent has no continue-on-error mode for andForEach
 *   (runItem rethrows, Promise.all rejects the step; docs prescribe a manual
 *   try/catch idiom). "collect" makes that idiom systematic and journaled.
 *   retries (retryConfig / per-step retries) exist but are orthogonal: after
 *   N retries the step still throws.
 * - policy-driven concurrency: andForEach takes a static number; we resolve
 *   the run policy (CLI > probe > default) at build time.
 * - journal scope per step/item (stage, itemKey, input) so every LLM attempt
 *   is attributable — VoltAgent stores step/item I/O but never LLM content
 *   (prompts, modelMessages, raw outputs, per-retry attempts).
 * - platformGraph annotation for the UI graph.
 */
export interface PlatformStepConfig<
	TData = unknown,
	TItem = unknown,
	TOut = unknown,
> {
	id: string;
	purpose?: string;
	/** Semantic tag for the UI graph: "batch" | "judge" | "repair" | custom. */
	pattern?: string;
	/** Presence turns the step into a per-item iteration (andForEach). */
	foreach?: (data: TData) => TItem[];
	itemKey?: (item: TItem, index: number) => string;
	/** foreach default: "collect"; single-step default: "fail". */
	containment?: "collect" | "fail";
	concurrency?: number | ConcurrencyPolicy;
	run: (ctx: StepRunContext<TData, TItem>) => Promise<TOut>;
}

export interface CollectItemResult<OUT> {
	itemKey: string;
	status: "ok" | "error";
	output?: OUT;
	error?: string;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Leak-free VoltAgent `SuspendController` for step-initiated `await suspend(reason, data)`.
 *
 * VoltAgent 2.11.1's `executeWithSignalCheck` starts an un-cleared `setInterval(..., 100)`
 * on EVERY workflow step whenever `suspendController.signal` is truthy (dist 12216),
 * leaking ref'd timers across runs. Omitting `signal` keeps `suspend(reason)` /
 * `getReason()` 100% functional while taking VoltAgent's leak-free `if (!signal)` fast path.
 */
export function createStepSuspendController() {
	let suspensionReason: string | undefined;
	let cancellationReason: string | undefined;
	let suspended = false;
	let cancelled = false;
	return {
		signal: undefined as unknown as AbortSignal,
		suspend(reason?: string) {
			if (!suspended && !cancelled) {
				suspensionReason = reason;
				suspended = true;
			}
		},
		cancel(reason?: string) {
			if (!cancelled) {
				cancellationReason = reason;
				cancelled = true;
			}
		},
		isSuspended: () => suspended,
		isCancelled: () => cancelled,
		getReason: () => (cancelled ? cancellationReason : suspensionReason),
		getCancelReason: () => cancellationReason,
	};
}

/** True when `error` is VoltAgent's internal suspension throw (`WORKFLOW_SUSPENDED`). */
export function isWorkflowSuspendedSignal(error: unknown): boolean {
	return error instanceof Error && error.message === "WORKFLOW_SUSPENDED";
}

/** True when `error` is an async batch wave collection signal (`BatchPendingSignal`), not a real step failure. */
export function isBatchPendingControlSignal(error: unknown): boolean {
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

/**
 * True when `error` is a VoltAgent workflow control-flow signal (`suspend`,
 * cancellation, `bail`, or `abort`) that must NEVER be swallowed by
 * `containment === "collect"` catch blocks.
 */
export function isWorkflowControlSignal(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return (
		error.message === "WORKFLOW_SUSPENDED" ||
		error.message === "WORKFLOW_CANCELLED" ||
		error.name === "WorkflowBailSignal" ||
		error.name === "WorkflowAbortSignal"
	);
}

/** Real partial-progress count from a step's output (gap #16, data-first):
 *  an array → its length; an object → its largest array property (count + the
 *  property's EN name, e.g. «140 vectors»). No probe-specific literals; when
 *  the output carries no countable items, null (no fabricated partial). */
export function outputItemCount(
	output: unknown,
): { count: number; key: string } | null {
	if (Array.isArray(output)) return { count: output.length, key: "items" };
	if (output && typeof output === "object") {
		let best: { count: number; key: string } | null = null;
		for (const [key, value] of Object.entries(
			output as Record<string, unknown>,
		)) {
			if (Array.isArray(value) && (!best || value.length > best.count)) {
				best = { count: value.length, key };
			}
		}
		return best;
	}
	return null;
}

/**
 * Steps journal themselves through the ALS scope. This is deliberate:
 * VoltAgent 2.11 workflow hooks never receive state.stepId, and chain.stream()
 * leaks a ref'd interval per run (executeWithSignalCheck, dist 12018) — both
 * verified. Self-journaling is exact, live, and has no upstream dependency.
 */
export async function journaled<OUT>(
	stepId: string,
	stepType: string,
	input: unknown,
	fn: () => Promise<OUT>,
): Promise<OUT> {
	const scope = currentScope();
	if (!scope?.journal) return fn();
	const stepRowId = await scope.journal.startStep({
		runId: scope.runId,
		stepId,
		stepType,
		parentStepRowId: scope.stepRowId,
		input,
	});
	try {
		// The step row id rides the ALS scope: agent hooks write it into
		// attempts.step_row_id, linking every LLM attempt to its step (§8.7).
		const output = await withScope({ stepRowId }, fn);
		await scope.journal.finishStep(stepRowId, "success", { output });
		// Live partial progress (gap #16): journal the REAL output item count of
		// a func step so «step X of Y — N <items> (partial)» is data, not a
		// guess. Auxiliary telemetry — a progress write must never fail a run.
		if (stepType === "func" && scope.journal?.emit) {
			const partial = outputItemCount(output);
			if (partial) {
				try {
					await scope.journal.emit(scope.runId, "run_progress", {
						stepId,
						stepRowId,
						outputItems: partial.count,
						itemsKey: partial.key,
					});
				} catch {
					/* progress journaling is best-effort */
				}
			}
		}
		return output;
	} catch (error) {
		if (isBatchPendingControlSignal(error)) {
			if (scope.journal.deleteStep) {
				await scope.journal.deleteStep(stepRowId);
			} else {
				await scope.journal.finishStep(stepRowId, "suspended");
			}
			throw error;
		}
		if (isWorkflowSuspendedSignal(error)) {
			await scope.journal.finishStep(stepRowId, "suspended");
			throw error;
		}
		await scope.journal.finishStep(stepRowId, "error", {
			error: errorMessage(error),
		});
		throw error;
	}
}

export const PULL_GATED_SYMBOL = Symbol.for("aqven.patterns.pullGated");

/**
 * Resolve active foreach concurrency:
 * 1. Explicit numeric `concurrency` on the step config.
 * 2. Explicit `ConcurrencyPolicy` on the step config.
 * 3. Non-default CLI/probe `policy.concurrency` (e.g. `sequential`, `safe`, `manual:N`).
 * 4. Runtime `Scope.maxInFlightWindow` derived from `aqven.config.ts`.
 * 5. Standalone fallback `resolveConcurrencyLimit("max")` (64) when no runtime scope is active.
 */
export function resolveForEachConcurrency(
	concurrency: number | ConcurrencyPolicy | undefined,
	policy?: ResolvedPolicy,
): number {
	if (typeof concurrency === "number") {
		return Math.max(1, Math.floor(concurrency));
	}
	if (concurrency !== undefined) {
		return resolveConcurrencyLimit(concurrency);
	}
	const scope = currentScope();
	const effectivePolicy = policy?.concurrency ?? scope?.policy?.concurrency;
	if (effectivePolicy && effectivePolicy !== "max") {
		return resolveConcurrencyLimit(effectivePolicy);
	}
	if (
		typeof scope?.maxInFlightWindow === "number" &&
		Number.isFinite(scope.maxInFlightWindow) &&
		scope.maxInFlightWindow >= 1
	) {
		return Math.floor(scope.maxInFlightWindow);
	}
	return resolveConcurrencyLimit(effectivePolicy ?? "max");
}

/**
 * Serialized pull-based backpressure gate: awaits `Scope.waitForBackpressure`
 * one puller at a time (yielding one microtask before admitting the next item)
 * so queued items wait as tiny unmapped references instead of materializing
 * large `ModelMessage[]` / media buffers ahead of saturated provider routes.
 */
export function createPullBackpressureGate(): () => Promise<void> {
	let gateTail: Promise<void> = Promise.resolve();
	return async () => {
		const waitFn = currentScope()?.waitForBackpressure;
		if (!waitFn) return;
		const prev = gateTail;
		let releaseGate!: () => void;
		gateTail = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		await prev;
		try {
			await waitFn();
		} finally {
			queueMicrotask(releaseGate);
		}
	};
}

export function platformStep<TData, TItem = TData, TOut = unknown>(
	config: PlatformStepConfig<TData, TItem, TOut>,
	policy?: ResolvedPolicy,
) {
	const pattern = config.pattern ?? (config.foreach ? "batch" : "task");

	if (config.foreach) {
		const containment = config.containment ?? "collect";
		const limit = resolveForEachConcurrency(config.concurrency, policy);
		const itemKeyOf =
			config.itemKey ?? ((_item: TItem, index: number) => String(index));
		const waitPullGate = createPullBackpressureGate();
		// andForEach config; `step` keeps type "func" so matchStep accepts it.
		return {
			kind: "foreach" as const,
			explicitConcurrency: config.concurrency,
			__implicitConcurrency: limit,
			id: config.id,
			purpose: config.purpose,
			platformGraph: { pattern },
			concurrency: limit,
			items: (context: { data: TData }) => config.foreach?.(context.data),
			map: async (
				context: { data: TData } & Record<symbol, unknown>,
				item: TItem,
				index: number,
			) => {
				if (!context?.[PULL_GATED_SYMBOL]) {
					await waitPullGate();
				}
				return {
					item,
					index,
					data: context.data,
				};
			},
			step: {
				id: `${config.id}-item`,
				type: "func",
				execute: async (context: {
					data: { item: TItem; index: number; data: TData };
					getStepData?: StepRunContext<TData, TItem>["getStepData"];
				}) => {
					const { data: packed } = context;
					const item = packed.item;
					const index = packed.index;
					const stepData = packed.data;
					(packed as { item?: unknown; data?: unknown }).item = undefined;
					(packed as { data?: unknown }).data = undefined;
					const itemKey = itemKeyOf(item, index);
					const runCtx: StepRunContext<TData, TItem> = {
						data: stepData,
						item,
						index,
						getStepData: context.getStepData,
					};
					try {
						return await withScope(
							{ stage: config.id, itemKey, input: item },
							async (): Promise<TOut | CollectItemResult<TOut>> => {
								return journaled(
									`${config.id}[${itemKey}]`,
									"foreach-item",
									item,
									async () => {
										if (containment === "fail") {
											return await config.run(runCtx);
										}
										try {
											const output = await config.run(runCtx);
											return { itemKey, status: "ok", output };
										} catch (error) {
											if (isWorkflowControlSignal(error)) throw error;
											return {
												itemKey,
												status: "error",
												error: errorMessage(error),
											};
										}
									},
								);
							},
						);
					} finally {
						(runCtx as { item?: unknown; data?: unknown }).item = undefined;
						(runCtx as { data?: unknown }).data = undefined;
					}
				},
			},
		};
	}

	// Single-step config (andThen).
	const containment = config.containment ?? "fail";
	return {
		kind: "single" as const,
		id: config.id,
		purpose: config.purpose,
		platformGraph: { pattern },
		execute: async (context: {
			data: TData;
			getStepData?: StepRunContext<TData, TItem>["getStepData"];
		}) => {
			const { data } = context;
			return withScope({ stage: config.id, input: data }, async () => {
				return journaled(config.id, "func", data, async () => {
					const runCtx: StepRunContext<TData, TItem> = {
						data,
						item: data as unknown as TItem,
						index: 0,
						getStepData: context.getStepData,
					};
					if (containment === "fail") {
						return config.run(runCtx);
					}
					try {
						const output = await config.run(runCtx);
						return { itemKey: config.id, status: "ok", output };
					} catch (error) {
						if (isWorkflowControlSignal(error)) throw error;
						return {
							itemKey: config.id,
							status: "error",
							error: errorMessage(error),
						};
					}
				});
			});
		},
	};
}
