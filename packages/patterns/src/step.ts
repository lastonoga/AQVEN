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
	concurrency?: ConcurrencyPolicy;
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
		await scope.journal.finishStep(stepRowId, "error", {
			error: errorMessage(error),
		});
		throw error;
	}
}

export function platformStep<TData, TItem = TData, TOut = unknown>(
	config: PlatformStepConfig<TData, TItem, TOut>,
	policy?: ResolvedPolicy,
) {
	const pattern = config.pattern ?? (config.foreach ? "batch" : "task");

	if (config.foreach) {
		const containment = config.containment ?? "collect";
		// Fallback matches the global default (max), never a divergent one.
		const limit = resolveConcurrencyLimit(
			config.concurrency ?? policy?.concurrency ?? "max",
		);
		const itemKeyOf =
			config.itemKey ?? ((_item: TItem, index: number) => String(index));
		// andForEach config; `step` keeps type "func" so matchStep accepts it.
		return {
			kind: "foreach" as const,
			id: config.id,
			purpose: config.purpose,
			platformGraph: { pattern },
			concurrency: limit,
			items: (context: { data: TData }) => config.foreach?.(context.data),
			map: (context: { data: TData }, item: TItem, index: number) => ({
				item,
				index,
				data: context.data,
			}),
			step: {
				id: `${config.id}-item`,
				type: "func",
				execute: async (context: {
					data: { item: TItem; index: number; data: TData };
					getStepData?: StepRunContext<TData, TItem>["getStepData"];
				}) => {
					const { data: packed } = context;
					const itemKey = itemKeyOf(packed.item, packed.index);
					return withScope(
						{ stage: config.id, itemKey, input: packed.item },
						async (): Promise<TOut | CollectItemResult<TOut>> => {
							return journaled(
								`${config.id}[${itemKey}]`,
								"foreach-item",
								packed.item,
								async () => {
									const runCtx: StepRunContext<TData, TItem> = {
										data: packed.data,
										item: packed.item,
										index: packed.index,
										getStepData: context.getStepData,
									};
									if (containment === "fail") {
										return config.run(runCtx);
									}
									try {
										const output = await config.run(runCtx);
										return { itemKey, status: "ok", output };
									} catch (error) {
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
