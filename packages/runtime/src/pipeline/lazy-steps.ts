import { currentScope } from "@aqven/core";
import { readHydratedStepOutput } from "./checkpoint-helper";
import type {
	DurablePipelineItemState,
	PipelineStepContext,
	StageRunnerContext,
} from "./types";

export class LazyStepMissSignal {
	constructor(readonly stageKey: string) {}
}

export function extractReferencedStepKeys(
	// biome-ignore lint/complexity/noBannedTypes: generic function source inspection
	fn: Function | undefined,
	knownKeys: Iterable<string>,
): string[] {
	if (!fn) return [];
	const src = Function.prototype.toString.call(fn);
	if (!/\bsteps\b/.test(src)) return [];
	const matched: string[] = [];
	for (const key of knownKeys) {
		if (src.includes(key)) {
			matched.push(key);
		}
	}
	return matched;
}

export function resolveStageItemIdentity(
	runnerCtx: StageRunnerContext | undefined,
	resolvedRunId: string,
): { itemKey: string; itemLabel: string; itemToken: string } {
	const mapped = runnerCtx?.itemMetaByRunId?.get(resolvedRunId);
	const itemKey =
		mapped?.itemKey ??
		currentScope()?.itemKey ??
		runnerCtx?.itemKey ??
		resolvedRunId;
	const itemLabel = mapped?.itemLabel ?? runnerCtx?.itemLabel ?? itemKey;
	const itemToken = runnerCtx?.itemToken ?? resolvedRunId;
	return { itemKey, itemLabel, itemToken };
}

export async function hydrateStageFromJournal(
	pipelineId: string,
	runnerCtx: StageRunnerContext | undefined,
	resolvedRunId: string,
	wfState: DurablePipelineItemState | undefined,
	stageKey: string,
): Promise<unknown> {
	const meta = wfState?.completedStages?.[stageKey];
	if (!meta) return undefined;
	if (meta.skipped) return null;
	const targetStepId = meta.refStepId ?? stageKey;
	if (runnerCtx) {
		const hydrated = await readHydratedStepOutput(
			runnerCtx.runtime,
			resolvedRunId,
			pipelineId,
			targetStepId,
		);
		if (hydrated.found) {
			return hydrated.value;
		}
	}
	if ("output" in meta && meta.output !== undefined) {
		return meta.output;
	}
	return undefined;
}

export async function runWithLazyStepContext<T>(
	pipelineId: string,
	runnerCtx: StageRunnerContext | undefined,
	resolvedRunId: string,
	wfState: DurablePipelineItemState | undefined,
	data: unknown,
	initialInput: unknown,
	fn: (ctx: PipelineStepContext) => T | Promise<T>,
): Promise<T> {
	const completedRec = wfState?.completedStages ?? {};
	const knownKeys = Object.keys(completedRec);
	const localCache = new Map<string, unknown>();
	try {
		const preKeys = extractReferencedStepKeys(fn, knownKeys);
		for (const k of preKeys) {
			if (!localCache.has(k)) {
				localCache.set(
					k,
					await hydrateStageFromJournal(
						pipelineId,
						runnerCtx,
						resolvedRunId,
						wfState,
						k,
					),
				);
			}
		}
		const stepsProxy = new Proxy({} as Record<string, unknown>, {
			get(_target, prop) {
				if (typeof prop !== "string" || !(prop in completedRec)) {
					return undefined;
				}
				if (completedRec[prop]?.skipped) {
					return null;
				}
				if (localCache.has(prop)) {
					return localCache.get(prop);
				}
				throw new LazyStepMissSignal(prop);
			},
			has(_target, prop) {
				return typeof prop === "string" && prop in completedRec;
			},
			ownKeys() {
				return Object.keys(completedRec);
			},
			getOwnPropertyDescriptor(_target, prop) {
				if (typeof prop !== "string" || !(prop in completedRec)) {
					return undefined;
				}
				return {
					configurable: true,
					enumerable: true,
					writable: false,
					value: completedRec[prop]?.skipped ? null : localCache.get(prop),
				};
			},
		});

		for (;;) {
			try {
				return await fn({
					data,
					initialInput,
					steps: stepsProxy,
				});
			} catch (err) {
				if (err instanceof LazyStepMissSignal) {
					localCache.set(
						err.stageKey,
						await hydrateStageFromJournal(
							pipelineId,
							runnerCtx,
							resolvedRunId,
							wfState,
							err.stageKey,
						),
					);
					continue;
				}
				throw err;
			}
		}
	} finally {
		localCache.clear();
	}
}
