import { AsyncLocalStorage } from "node:async_hooks";
import type { ResolvedPolicy } from "./policies";

/** Minimal step-journaling surface, implemented by @aqven/journal. */
export interface StepJournal {
	startStep(step: {
		runId: string;
		stepId: string;
		stepType: string;
		name?: string;
		parentStepRowId?: string;
		stageId?: string;
		passId?: string;
		input?: unknown;
	}): Promise<string>;
	finishStep(
		stepRowId: string,
		status: "success" | "error" | "skipped" | "suspended",
		options?: { output?: unknown; error?: string },
	): Promise<void>;
	/** Delete an uncommitted transient step row (e.g. batch wave collection pass). */
	deleteStep?(stepRowId: string): Promise<void>;
	/** Optional event stream (run_events) — best-effort extras like allowed sets. */
	emit?(runId: string, type: string, payload: unknown): Promise<void>;
}

/**
 * Execution scope carried through async context. Set by the runtime around
 * every probe run and refined by patterns (stage/itemKey) around each work
 * item. Agent hooks read it to attribute LLM attempts; steps journal
 * themselves through `journal`.
 */
export interface Scope {
	runId: string;
	policy: ResolvedPolicy;
	journal?: StepJournal;
	stage?: string;
	itemKey?: string;
	input?: unknown;
	/** Top-level pipeline stage ID when executing inside a `definePipeline` stage. */
	pipelineStageId?: string;
	/** Unique execution pass UUID for pass-scoped wave cleanup and stage supersession. */
	passId?: string;
	/** steps.step_row_id of the journaled step this work runs inside — set by
	 * patterns/step.ts journaled() so agent hooks can link attempts to their
	 * step (owner §8.7: attempts.step_row_id was NULL, LLM calls orphaned). */
	stepRowId?: string;
	/**
	 * Pull-based backpressure gate invoked before `andForEach` / `batch`
	 * materializes per-item payloads (`map`, `ModelMessage[]`, media buffers),
	 * preventing hundreds of queued buffers from promoting into V8 Old Space.
	 */
	waitForBackpressure?: () => Promise<void>;
	/**
	 * Bounded in-flight item window derived from `aqven.config.ts` (replaces
	 * hardcoded 64-way `andForEach` fan-out when step concurrency is omitted).
	 */
	maxInFlightWindow?: number;
}

const storage = new AsyncLocalStorage<Scope>();

export function currentScope(): Scope | undefined {
	return storage.getStore();
}

export function withScope<T>(scope: Partial<Scope>, fn: () => T): T {
	const parent = storage.getStore();
	const merged = { ...parent, ...scope } as Scope;
	return storage.run(merged, fn);
}
