/**
 * AdaptiveRepPool — bounded parallel-reps pool for `aqven stabilize
 * --parallel-reps K` (owner @101, data-reconciliation §9.4).
 *
 * Mechanics follow the VERIFIED adaptive-concurrency policy
 * (.memory/pitfalls/batching--adaptive-concurrency.md; reference
 * implementation src/zone-mentions/batched/scheduler.ts, commit 0c81615):
 * - waves of `limit` reps; on 429/rate-limit halve (floor/min 1) and reset
 *   the success credit to zero;
 * - growth +1 per increaseEvery full successes — EVERY complete success
 *   group applies (multiple increases per wave are legitimate), leftover
 *   credit is retained between rate limits;
 * - a reentrancy guard rejects overlapping run() calls on one pool
 *   (released in finally);
 * - results keep TASK order regardless of completion order.
 *
 * K=1 degenerates to strictly sequential waves of one — the same execution
 * order as the legacy stabilize loop (byte-identical behaviour).
 */

export interface RepExecutionResult<TResult = void> {
	status: "passed" | "error";
	error?: unknown;
	/** Recovered 429s still throttle future waves; done must not hide them. */
	rateLimitedRetries?: number;
	/** Executor payload (the CLI carries the RunSummary here). */
	result?: TResult;
}

export type ScheduledRep<
	TTask,
	TResult = void,
> = RepExecutionResult<TResult> & {
	task: TTask;
};

export interface AdaptiveRepPoolOptions<TTask, TResult = void> {
	executeRep: (task: TTask) => Promise<RepExecutionResult<TResult>>;
	/** Ceiling of simultaneous reps — the requested --parallel-reps K. */
	maxLimit: number;
	/** Starting limit; defaults to maxLimit (the owner asked for K). */
	initialLimit?: number;
	/** Full successes per +1 of limit (verified policy default: 10). */
	increaseEvery?: number;
}

const RATE_LIMIT_MESSAGE =
	/\b429\b|\brate[\s_-]*limit(?:ed|ing|s)?\b|\btoo\s+many\s+requests\b/i;

/** Rate-limit detection over the platform error shapes: typed class
 *  (PlatformError.class), HTTP 429 status, message text (incl. the
 *  `[rate_limited]` class prefix) and nested cause/error/response/data. */
export function isRateLimitError(
	error: unknown,
	seen = new Set<object>(),
): boolean {
	if (typeof error === "string") return RATE_LIMIT_MESSAGE.test(error);
	if (typeof error !== "object" || error === null || seen.has(error)) {
		return false;
	}
	seen.add(error);

	if (Array.isArray(error)) {
		return error.some((nested) => isRateLimitError(nested, seen));
	}

	const record = error as Record<string, unknown>;
	if (record.class === "rate_limited") return true;
	if (
		record.status === 429 ||
		record.status === "429" ||
		record.statusCode === 429 ||
		record.statusCode === "429"
	) {
		return true;
	}
	if (
		typeof record.message === "string" &&
		RATE_LIMIT_MESSAGE.test(record.message)
	) {
		return true;
	}

	return ["cause", "error", "response", "data"].some((key) =>
		isRateLimitError(record[key], seen),
	);
}

function assertPositiveInteger(name: string, value: number): void {
	if (!Number.isInteger(value) || value < 1) {
		throw new RangeError(`${name} must be a positive integer`);
	}
}

/** CLI flag validation: --parallel-reps K, integer 1..10, default 1
 *  (sequential). A bare flag ("true") or any out-of-domain value throws. */
export function parseParallelReps(raw: string | undefined): number {
	if (raw === undefined) return 1;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1 || value > 10) {
		throw new RangeError("--parallel-reps must be an integer 1..10");
	}
	return value;
}

export class AdaptiveRepPool<TTask, TResult = void> {
	private readonly executeRep: (
		task: TTask,
	) => Promise<RepExecutionResult<TResult>>;
	private readonly maxLimit: number;
	private readonly increaseEvery: number;
	private limit: number;
	private successCredit = 0;
	private runInProgress = false;

	constructor({
		executeRep,
		maxLimit,
		initialLimit = maxLimit,
		increaseEvery = 10,
	}: AdaptiveRepPoolOptions<TTask, TResult>) {
		assertPositiveInteger("maxLimit", maxLimit);
		assertPositiveInteger("initialLimit", initialLimit);
		assertPositiveInteger("increaseEvery", increaseEvery);
		if (initialLimit > maxLimit) {
			throw new RangeError("initialLimit must not exceed maxLimit");
		}
		this.executeRep = executeRep;
		this.limit = initialLimit;
		this.maxLimit = maxLimit;
		this.increaseEvery = increaseEvery;
	}

	get currentLimit(): number {
		return this.limit;
	}

	private recordSuccess(): void {
		this.successCredit += 1;
		if (this.successCredit < this.increaseEvery) return;
		this.successCredit -= this.increaseEvery;
		this.limit = Math.min(this.maxLimit, this.limit + 1);
	}

	private recordRateLimit(): void {
		this.limit = Math.max(1, Math.floor(this.limit / 2));
		this.successCredit = 0;
	}

	async run(
		tasks: readonly TTask[],
		{ signal }: { signal?: AbortSignal } = {},
	): Promise<ScheduledRep<TTask, TResult>[]> {
		if (this.runInProgress) {
			throw new Error("AdaptiveRepPool run already in progress");
		}
		this.runInProgress = true;
		try {
			const results: ScheduledRep<TTask, TResult>[] = [];
			let offset = 0;

			while (offset < tasks.length && !signal?.aborted) {
				const wave = tasks.slice(offset, offset + this.limit);
				const waveResults = await Promise.all(
					wave.map(async (task): Promise<ScheduledRep<TTask, TResult>> => {
						try {
							const result = await this.executeRep(task);
							return { ...result, task };
						} catch (error) {
							return { task, status: "error", error };
						}
					}),
				);

				for (const result of waveResults) {
					if (result.status === "passed") {
						if ((result.rateLimitedRetries ?? 0) > 0) {
							this.recordRateLimit();
						} else {
							this.recordSuccess();
						}
					} else if (isRateLimitError(result.error)) {
						this.recordRateLimit();
					}
				}
				results.push(...waveResults);
				offset += wave.length;
			}

			return results;
		} finally {
			this.runInProgress = false;
		}
	}
}
