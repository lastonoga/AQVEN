/**
 * v0.3.0 Central `BatchController`:
 * - Single-flight coalesced `syncNow(filter?)` mutex (preventing concurrent poll
 *   races across Studio UI, CLI, and background timer).
 * - Adaptive polling cadence per open batch age (`<60s` -> `min(5s, basePollMs)`,
 *   `60s..10m` -> `basePollMs`, `>=10m` -> `min(60s, basePollMs * 2) + jitter`,
 *   plus exponential backoff up to `120s` on transient transport poll errors).
 * - `maxConcurrentBatches` admission gate flushing queued `'collecting'` batch
 *   jobs as active remote batches settle.
 * - Live `updateConfig(nextBatchConfig)` reload, `start()`, and `stop()`.
 */
import type { Client } from "@libsql/client";
import { type PipelineLookupInput, syncPipelineBatches } from "../pipeline";
import type { ProbeRuntime } from "../runtime";
import {
	type PollAndHydrateSummary,
	admitQueuedBatchJobs,
	pollAndHydrateBatchJobs,
} from "./poller";
import { resolveEffectiveMaxConcurrentBatches } from "./router";
import type { AqvenBatchConfig, BatchTransport } from "./types";

const DEFAULT_BASE_POLL_MS = 15_000;
const FAST_AGE_THRESHOLD_MS = 2 * 60_000;
const FAST_POLL_CAP_MS = 10_000;
const STAGNANT_SCALE_FACTOR = 1.5;
const MAX_ADAPTIVE_POLL_MS = 180_000;
const MAX_ERROR_BACKOFF_MS = 180_000;
const DEFAULT_JITTER_RATIO = 0.1;

export interface AdaptiveBatchPollDelayInput {
	readonly basePollMs: number;
	readonly openBatchAgesMs: readonly number[];
	/** True when `completed_requests` grew between polls or a new batch was admitted/submitted. */
	readonly completedRequestsGrew?: boolean;
	/** Number of consecutive stagnant polls on batches `>= 2m` old without `completed_requests` growth. */
	readonly stagnantPolls?: number;
	readonly consecutiveErrors?: number;
	readonly jitterRatio?: number;
	readonly random?: () => number;
}

/**
 * State-aware adaptive batch poll cadence:
 * - Transient transport poll error (`consecutiveErrors > 0`):
 *   exponential backoff `min(180_000, basePollMs * 2 ** consecutiveErrors)` + jitter.
 * - Open batch age `< 2m` OR `completedRequestsGrew === true`:
 *   fast cadence `min(10_000, basePollMs)`.
 * - Stagnant open batch `>= 2m`:
 *   scales gently `basePollMs * (1.5 ** stagnantPolls)` with jitter up to `180_000` (`180s`).
 * - No open batches: `basePollMs`.
 */
export function computeAdaptiveBatchPollDelayMs(
	input: AdaptiveBatchPollDelayInput,
): number {
	const basePollMs = Math.max(10, Math.floor(input.basePollMs));
	const consecutiveErrors = Math.max(
		0,
		Math.floor(input.consecutiveErrors ?? 0),
	);
	const jitterRatio = Math.max(0, input.jitterRatio ?? DEFAULT_JITTER_RATIO);
	const rand = input.random ?? Math.random;

	if (consecutiveErrors > 0) {
		const expDelay = Math.min(
			MAX_ERROR_BACKOFF_MS,
			basePollMs * 2 ** Math.min(consecutiveErrors, 16),
		);
		return Math.min(
			MAX_ERROR_BACKOFF_MS,
			expDelay + Math.round(expDelay * jitterRatio * rand()),
		);
	}

	if (input.openBatchAgesMs.length === 0) {
		return basePollMs;
	}

	let youngestAgeMs = Number.POSITIVE_INFINITY;
	for (const rawAge of input.openBatchAgesMs) {
		const age = Number.isFinite(rawAge) ? Math.max(0, rawAge) : 0;
		if (age < youngestAgeMs) {
			youngestAgeMs = age;
		}
	}

	if (youngestAgeMs < FAST_AGE_THRESHOLD_MS || input.completedRequestsGrew) {
		return Math.min(FAST_POLL_CAP_MS, basePollMs);
	}

	const stagnantStep = Math.max(0, Math.floor(input.stagnantPolls ?? 1));
	const scaledBase = Math.min(
		MAX_ADAPTIVE_POLL_MS,
		Math.round(
			basePollMs * STAGNANT_SCALE_FACTOR ** Math.min(stagnantStep, 20),
		),
	);
	const jitterMs = Math.round(scaledBase * jitterRatio * rand());
	return Math.min(MAX_ADAPTIVE_POLL_MS, scaledBase + jitterMs);
}

export interface BatchControllerSyncFilter {
	readonly pipelineRunId?: string;
	readonly batchJobId?: string;
	readonly resumeWaitingPipelines?: boolean;
	readonly signal?: AbortSignal;
}

export interface BatchControllerSyncSummary extends PollAndHydrateSummary {
	readonly admittedJobIds: string[];
	readonly resumedPipelineRunIds: string[];
	readonly nextPollDelayMs: number;
	readonly consecutiveErrors: number;
}

export interface BatchControllerOptions {
	readonly client: Client;
	readonly batchConfig?: AqvenBatchConfig;
	readonly transportOverride?: BatchTransport;
	/** Optional live `ProbeRuntime` + `pipelines` for in-process `syncPipelineBatches` resumption. */
	readonly runtime?: ProbeRuntime;
	readonly pipelines?: PipelineLookupInput;
	readonly probesDir?: string;
	/** Optional Control Plane hook invoked to resume ready `waiting_batch` campaigns (e.g. Worker Pod dispatch). */
	readonly onResumeWaitingPipelines?: (
		filter: BatchControllerSyncFilter,
	) => Promise<readonly string[] | undefined>;
	readonly onError?: (error: unknown) => void;
	readonly now?: () => number;
	readonly random?: () => number;
	readonly jitterRatio?: number;
	readonly initialDelayMs?: number;
}

interface ActiveSyncSlot {
	readonly filterKey: string;
	readonly coversAll: boolean;
	readonly resumesPipelines: boolean;
	readonly promise: Promise<BatchControllerSyncSummary>;
}

interface PendingTrailingSync {
	filter: BatchControllerSyncFilter;
	promise: Promise<BatchControllerSyncSummary>;
	resolve: (value: BatchControllerSyncSummary) => void;
	reject: (reason: unknown) => void;
}

function serializeFilterKey(filter?: BatchControllerSyncFilter): string {
	const pr = filter?.pipelineRunId ?? "*";
	const bj = filter?.batchJobId ?? "*";
	const resume = filter?.resumeWaitingPipelines !== false ? "1" : "0";
	return `${pr}|${bj}|${resume}`;
}

function mergeSyncFilters(
	a: BatchControllerSyncFilter,
	b: BatchControllerSyncFilter,
): BatchControllerSyncFilter {
	const pipelineRunId =
		a.pipelineRunId && a.pipelineRunId === b.pipelineRunId
			? a.pipelineRunId
			: undefined;
	const batchJobId =
		a.batchJobId && a.batchJobId === b.batchJobId ? a.batchJobId : undefined;
	const resumeWaitingPipelines =
		a.resumeWaitingPipelines !== false || b.resumeWaitingPipelines !== false;
	return {
		...(pipelineRunId ? { pipelineRunId } : {}),
		...(batchJobId ? { batchJobId } : {}),
		resumeWaitingPipelines,
	};
}

export class BatchController {
	private readonly client: Client;
	private batchConfig: AqvenBatchConfig;
	private readonly transportOverride?: BatchTransport;
	private readonly options: BatchControllerOptions;
	private running = false;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private activeSync: ActiveSyncSlot | null = null;
	private trailingSync: PendingTrailingSync | null = null;
	private consecutiveErrorCount = 0;
	private stagnantPollCount = 0;
	private readonly observedCompletedByJobId = new Map<string, number>();
	private lastComputedDelayMs: number | null = null;

	constructor(options: BatchControllerOptions) {
		this.options = options;
		this.client = options.client;
		this.batchConfig = options.batchConfig ?? {};
		this.transportOverride = options.transportOverride;
	}

	get isRunning(): boolean {
		return this.running;
	}

	get isSyncInFlight(): boolean {
		return this.activeSync !== null;
	}

	get consecutiveErrors(): number {
		return this.consecutiveErrorCount;
	}

	get lastNextPollDelayMs(): number | null {
		return this.lastComputedDelayMs;
	}

	get config(): AqvenBatchConfig {
		return this.batchConfig;
	}

	private basePollMs(): number {
		return Math.max(
			10,
			Math.floor(this.batchConfig.pollIntervalMs ?? DEFAULT_BASE_POLL_MS),
		);
	}

	/**
	 * Live-reload `batch` configuration (`pollIntervalMs`, `maxConcurrentBatches`,
	 * `transports`, `routes`, `minBatchSize`).
	 */
	updateConfig(nextBatchConfig: AqvenBatchConfig | undefined): void {
		const prevMaxConcurrent = resolveEffectiveMaxConcurrentBatches(
			this.batchConfig,
		);
		this.batchConfig = nextBatchConfig ?? {};
		const nextMaxConcurrent = resolveEffectiveMaxConcurrentBatches(
			this.batchConfig,
		);

		if (!this.running) return;
		if (nextMaxConcurrent > prevMaxConcurrent) {
			this.scheduleTimer(0);
		} else {
			this.scheduleTimer(Math.min(this.basePollMs(), FAST_POLL_CAP_MS));
		}
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		const initialDelay = Math.max(
			0,
			this.options.initialDelayMs ?? Math.min(1_000, this.basePollMs()),
		);
		this.scheduleTimer(initialDelay);
	}

	stop(): void {
		this.running = false;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	private scheduleTimer(delayMs: number): void {
		if (!this.running) return;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.timer = setTimeout(
			() => {
				this.timer = null;
				void this.runTimerTick();
			},
			Math.max(0, delayMs),
		);
		this.timer.unref?.();
	}

	private async runTimerTick(): Promise<void> {
		if (!this.running) return;
		let nextDelay = this.basePollMs();
		try {
			const hasWork = await this.hasOpenOrQueuedBatches();
			if (
				hasWork ||
				Boolean(this.options.onResumeWaitingPipelines) ||
				Boolean(this.options.runtime && this.options.pipelines)
			) {
				const res = await this.syncNow();
				nextDelay = res.nextPollDelayMs;
			} else {
				this.consecutiveErrorCount = 0;
				nextDelay = this.basePollMs();
				this.lastComputedDelayMs = nextDelay;
			}
		} catch (err) {
			this.options.onError?.(err);
			nextDelay = this.lastComputedDelayMs ?? this.computeDelayForAges([]);
		} finally {
			if (this.running) {
				this.scheduleTimer(nextDelay);
			}
		}
	}

	private computeDelayForAges(
		openBatchAgesMs: readonly number[],
		state?: { completedRequestsGrew?: boolean; stagnantPolls?: number },
	): number {
		return computeAdaptiveBatchPollDelayMs({
			basePollMs: this.basePollMs(),
			openBatchAgesMs,
			completedRequestsGrew: state?.completedRequestsGrew,
			stagnantPolls: state?.stagnantPolls ?? this.stagnantPollCount,
			consecutiveErrors: this.consecutiveErrorCount,
			jitterRatio: this.options.jitterRatio,
			random: this.options.random,
		});
	}

	private async inspectOpenBatchProgress(): Promise<{
		ages: number[];
		completedRequestsGrew: boolean;
	}> {
		const tableCheck = await this.client.execute(
			"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'batch_jobs'",
		);
		if (Number(tableCheck.rows[0]?.n ?? 0) === 0) {
			this.observedCompletedByJobId.clear();
			this.stagnantPollCount = 0;
			return { ages: [], completedRequestsGrew: false };
		}

		const rows = (
			await this.client.execute(
				`SELECT batch_job_id,
				        COALESCE(submitted_at, created_at) AS ts,
				        COALESCE(completed_requests, 0) AS completed_requests
				 FROM batch_jobs
				 WHERE superseded_at IS NULL
				   AND status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')`,
			)
		).rows;
		const nowMs = (this.options.now ?? Date.now)();
		const ages: number[] = [];
		const activeIds = new Set<string>();
		let completedRequestsGrew = false;

		for (const row of rows) {
			const jobId = String(row.batch_job_id ?? "");
			activeIds.add(jobId);
			const completed = Math.max(0, Number(row.completed_requests ?? 0));
			const prev = this.observedCompletedByJobId.get(jobId);
			if (prev !== undefined && completed > prev) {
				completedRequestsGrew = true;
			}
			this.observedCompletedByJobId.set(jobId, completed);

			const parsed = row.ts ? Date.parse(String(row.ts)) : Number.NaN;
			ages.push(Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : 0);
		}
		for (const trackedId of [...this.observedCompletedByJobId.keys()]) {
			if (!activeIds.has(trackedId)) {
				this.observedCompletedByJobId.delete(trackedId);
			}
		}
		return { ages, completedRequestsGrew };
	}

	private async hasOpenOrQueuedBatches(): Promise<boolean> {
		const tableCheck = await this.client.execute(
			"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'batch_jobs'",
		);
		if (Number(tableCheck.rows[0]?.n ?? 0) === 0) return false;
		const res = await this.client.execute(
			`SELECT COUNT(*) AS n FROM batch_jobs
			 WHERE superseded_at IS NULL
			   AND status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')`,
		);
		return Number(res.rows[0]?.n ?? 0) > 0;
	}

	/**
	 * Execute a single-flight coalesced batch admission + poll + hydration pass.
	 */
	syncNow(
		filter: BatchControllerSyncFilter = {},
	): Promise<BatchControllerSyncSummary> {
		const incomingKey = serializeFilterKey(filter);
		const incomingResumes = filter.resumeWaitingPipelines !== false;

		if (this.activeSync) {
			const canShareActive =
				(this.activeSync.coversAll ||
					this.activeSync.filterKey === incomingKey) &&
				(this.activeSync.resumesPipelines || !incomingResumes);
			if (canShareActive) {
				return this.activeSync.promise;
			}

			if (this.trailingSync) {
				this.trailingSync.filter = mergeSyncFilters(
					this.trailingSync.filter,
					filter,
				);
				return this.trailingSync.promise;
			}

			let resolveTrailing!: (v: BatchControllerSyncSummary) => void;
			let rejectTrailing!: (e: unknown) => void;
			const trailingPromise = new Promise<BatchControllerSyncSummary>(
				(resolve, reject) => {
					resolveTrailing = resolve;
					rejectTrailing = reject;
				},
			);
			this.trailingSync = {
				filter,
				promise: trailingPromise,
				resolve: resolveTrailing,
				reject: rejectTrailing,
			};
			return trailingPromise;
		}

		return this.launchActiveSync(filter);
	}

	private launchActiveSync(
		filter: BatchControllerSyncFilter,
	): Promise<BatchControllerSyncSummary> {
		const coversAll = !filter.pipelineRunId && !filter.batchJobId;
		const resumesPipelines = filter.resumeWaitingPipelines !== false;
		const filterKey = serializeFilterKey(filter);

		const promise = this.executeSyncPass(filter).finally(() => {
			this.activeSync = null;
			const next = this.trailingSync;
			if (next) {
				this.trailingSync = null;
				this.launchActiveSync(next.filter).then(next.resolve, next.reject);
			}
		});

		this.activeSync = {
			filterKey,
			coversAll,
			resumesPipelines,
			promise,
		};
		return promise;
	}

	private async executeSyncPass(
		filter: BatchControllerSyncFilter,
	): Promise<BatchControllerSyncSummary> {
		try {
			const tableCheck = await this.client.execute(
				"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'batch_jobs'",
			);
			if (Number(tableCheck.rows[0]?.n ?? 0) === 0) {
				this.consecutiveErrorCount = 0;
				const nextPollDelayMs = this.computeDelayForAges([]);
				this.lastComputedDelayMs = nextPollDelayMs;
				return {
					polledCount: 0,
					completedJobIds: [],
					stillOpenJobIds: [],
					failedJobIds: [],
					quarantinedItems: [],
					resubmittedJobIds: [],
					admittedJobIds: [],
					resumedPipelineRunIds: [],
					nextPollDelayMs,
					consecutiveErrors: 0,
				};
			}

			const resumedPipelineRunIds: string[] = [];
			let pollSummary: PollAndHydrateSummary;

			if (
				filter.resumeWaitingPipelines !== false &&
				this.options.runtime &&
				this.options.pipelines
			) {
				const synced = await syncPipelineBatches(
					this.options.runtime,
					this.options.pipelines,
					{
						...(filter.pipelineRunId
							? { pipelineRunId: filter.pipelineRunId }
							: {}),
						...(filter.batchJobId ? { batchJobId: filter.batchJobId } : {}),
						resumeWaitingPipelines: true,
						...(this.transportOverride
							? { batchTransportOverride: this.transportOverride }
							: {}),
						...(this.options.probesDir
							? { probesDir: this.options.probesDir }
							: {}),
						...(filter.signal ? { signal: filter.signal } : {}),
					},
				);
				pollSummary = synced;
				for (const p of synced.resumedPipelines) {
					resumedPipelineRunIds.push(p.pipelineRunId);
				}
			} else {
				pollSummary = await pollAndHydrateBatchJobs({
					client: this.client,
					batchConfig: this.batchConfig,
					transportOverride: this.transportOverride,
					...(filter.pipelineRunId
						? { pipelineRunId: filter.pipelineRunId }
						: {}),
					...(filter.batchJobId ? { batchJobId: filter.batchJobId } : {}),
					...(filter.signal ? { signal: filter.signal } : {}),
				});

				if (
					filter.resumeWaitingPipelines !== false &&
					this.options.onResumeWaitingPipelines
				) {
					const resumed = await this.options.onResumeWaitingPipelines(filter);
					if (resumed) {
						resumedPipelineRunIds.push(...resumed);
					}
				}
			}

			// Ensure workspace-wide queued 'collecting' jobs are admitted if a filtered poll freed slots
			const extraAdmitted =
				filter.pipelineRunId || filter.batchJobId
					? await admitQueuedBatchJobs({
							client: this.client,
							batchConfig: this.batchConfig,
							transportOverride: this.transportOverride,
							...(filter.signal ? { signal: filter.signal } : {}),
						})
					: [];

			const admittedJobIds = [
				...new Set([
					...(pollSummary.admittedJobIds ?? []),
					...extraAdmitted.map((r) => r.batchJobId),
				]),
			];

			const transientErrors = (pollSummary.pollErrors ?? []).filter(
				(e) => e.transient,
			);
			const allPolledFailedTransiently =
				pollSummary.polledCount > 0 &&
				transientErrors.length >= pollSummary.polledCount;

			if (allPolledFailedTransiently) {
				this.consecutiveErrorCount += 1;
			} else {
				this.consecutiveErrorCount = 0;
			}

			const { ages, completedRequestsGrew } =
				await this.inspectOpenBatchProgress();
			const hadSubmissionOrCompletionActivity =
				completedRequestsGrew ||
				admittedJobIds.length > 0 ||
				pollSummary.completedJobIds.length > 0 ||
				pollSummary.resubmittedJobIds.length > 0;

			let youngestAge = Number.POSITIVE_INFINITY;
			for (const a of ages) {
				if (a < youngestAge) youngestAge = a;
			}

			if (
				ages.length === 0 ||
				hadSubmissionOrCompletionActivity ||
				youngestAge < FAST_AGE_THRESHOLD_MS
			) {
				this.stagnantPollCount = 0;
			} else if (!allPolledFailedTransiently) {
				this.stagnantPollCount += 1;
			}

			const nextPollDelayMs = this.computeDelayForAges(ages, {
				completedRequestsGrew: hadSubmissionOrCompletionActivity,
				stagnantPolls: this.stagnantPollCount,
			});
			this.lastComputedDelayMs = nextPollDelayMs;

			return {
				...pollSummary,
				admittedJobIds,
				resumedPipelineRunIds,
				nextPollDelayMs,
				consecutiveErrors: this.consecutiveErrorCount,
			};
		} catch (err) {
			this.consecutiveErrorCount += 1;
			const { ages } = await this.inspectOpenBatchProgress().catch(() => ({
				ages: [] as number[],
				completedRequestsGrew: false,
			}));
			this.lastComputedDelayMs = this.computeDelayForAges(ages);
			throw err;
		}
	}
}
