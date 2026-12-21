import { randomUUID } from "node:crypto";
import {
	computeJitteredBackoffMs,
	isNetworkConnectivityError,
} from "@aqven/core";
import type { PipelineStageBarrierMode } from "@aqven/db";
import type { Journal } from "@aqven/journal";
import {
	type BatchStageContext,
	BatchWaveCollector,
	createBatchStageContext,
	hasUnrecoveredFailedBatchItems,
	pollAndHydrateBatchJobs,
} from "../batch-engine";
import type { AqvenBatchConfig, BatchTransport } from "../batch-types";
import { hasOpenBatchJobs } from "../repositories/batch-repository";
import type { ProbeRuntime } from "../runtime";
import { buildStageAncestorMap } from "./builder";
import {
	type PipelineGraph,
	type StageWaveItemInfo,
	type WavePassDirective,
	isPlainRecord,
} from "./types";

const SEALED_TRANSIENT_STEP_PREFIX = "__transient_sealed_";

export interface BatchPassJournalControl {
	sealed: boolean;
}

export function createBatchPassJournalProxy(
	baseJournal: Journal,
	batchCtx: BatchStageContext,
	passStepRowIds: string[],
	passControl?: BatchPassJournalControl,
): Journal {
	const isPassAbortedForBatch = () =>
		batchCtx.sawPendingSignal || Boolean(passControl?.sealed);

	return new Proxy(baseJournal, {
		get(target, prop, receiver) {
			if (prop === "startStep") {
				return async (step: Parameters<Journal["startStep"]>[0]) => {
					// Only suppress step creation AFTER the pass has sealed (`finally`);
					// while the pass is still active, sibling `syncBypassRequestKeys` shards
					// may run live LLM calls and need real `steps` rows so their attempts
					// never become `(unassigned attempts)` (0-attempt cancelled steps are
					// cleaned up by `finishStep` + `cleanupTransientBatchPassSteps`).
					if (passControl?.sealed) {
						return `${SEALED_TRANSIENT_STEP_PREFIX}${randomUUID()}`;
					}
					const stepRowId = await target.startStep(step);
					passStepRowIds.push(stepRowId);
					batchCtx.tracker.onStepStart(stepRowId, step.parentStepRowId);
					return stepRowId;
				};
			}
			if (prop === "finishStep") {
				return async (
					stepRowId: string,
					status: Parameters<Journal["finishStep"]>[1],
					opts?: Parameters<Journal["finishStep"]>[2],
				) => {
					if (stepRowId.startsWith(SEALED_TRANSIENT_STEP_PREFIX)) {
						return;
					}
					try {
						if (
							isPassAbortedForBatch() &&
							(status === "suspended" ||
								(status === "error" &&
									(!opts?.error ||
										opts.error === "WORKFLOW_CANCELLED" ||
										opts.error.includes("WORKFLOW_CANCELLED"))))
						) {
							if (typeof target.deleteStep === "function") {
								await target.deleteStep(stepRowId);
								return;
							}
						}
						if (passControl?.sealed) {
							return;
						}
						return await target.finishStep(stepRowId, status, opts);
					} finally {
						batchCtx.tracker.onStepFinish(stepRowId);
					}
				};
			}
			if (prop === "deleteStep") {
				return async (stepRowId: string) => {
					if (stepRowId.startsWith(SEALED_TRANSIENT_STEP_PREFIX)) {
						return;
					}
					try {
						if (typeof target.deleteStep === "function") {
							await target.deleteStep(stepRowId);
						}
					} finally {
						batchCtx.tracker.onStepFinish(stepRowId);
					}
				};
			}
			if (prop === "emit") {
				return async (runId: string, type: string, payload: unknown) => {
					if (passControl?.sealed) return;
					if (
						type === "llm_retry" &&
						isPlainRecord(payload) &&
						typeof payload.stepRowId === "string" &&
						payload.stepRowId.length > 0
					) {
						batchCtx.repairedStepRowIds.add(payload.stepRowId);
						if (batchCtx.dedupHydratedStepRowIds.has(payload.stepRowId)) {
							return;
						}
					}
					return target.emit(runId, type, payload);
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

export async function cleanupTransientBatchPassSteps(
	runtime: ProbeRuntime,
	stepRowIds: readonly string[],
): Promise<void> {
	if (stepRowIds.length === 0) return;
	const placeholders = stepRowIds.map(() => "?").join(", ");
	await runtime.client.batch(
		[
			{
				sql: `DELETE FROM steps
				      WHERE step_row_id IN (${placeholders})
				        AND status != 'success'
				        AND NOT EXISTS (
				          SELECT 1 FROM attempts a WHERE a.step_row_id = steps.step_row_id
				        )`,
				args: [...stepRowIds],
			},
			{
				sql: `UPDATE steps
				      SET status = 'skipped', error = NULL
				      WHERE step_row_id IN (${placeholders})
				        AND status = 'error'`,
				args: [...stepRowIds],
			},
		],
		"write",
	);
}

export class StageWaveSession {
	readonly collector = new BatchWaveCollector();
	readonly mediaUrlCache = new Map<string, Promise<string>>();
	readonly syncBypassRequestKeys = new Set<string>();
	private readonly activeParticipants: Set<string>;
	private waveIndex = 1;
	private expectedInWave: number;
	private settledInWave = 0;
	private readonly waitingInWave = new Map<string, StageWaveItemInfo>();
	private waveWaiters: Array<{
		resolve: (directive: WavePassDirective) => void;
		reject: (reason: unknown) => void;
	}> = [];
	private flushing = false;
	readonly deferForUpstreamBatch: boolean;

	constructor(
		private readonly coordinator: CampaignWaveCoordinator,
		readonly stageId: string,
		participantTokens: readonly string[],
		options?: { deferForUpstreamBatch?: boolean },
	) {
		this.deferForUpstreamBatch = Boolean(options?.deferForUpstreamBatch);
		this.activeParticipants = new Set(participantTokens);
		this.expectedInWave = this.activeParticipants.size;
	}

	beginItemPass(
		_itemToken: string,
		info: StageWaveItemInfo,
	): { waveIndex: number; batchCtx: BatchStageContext } {
		const { coordinator } = this;
		const batchCtx = createBatchStageContext({
			pipelineRunId: coordinator.options.pipelineRunId,
			pipelineId: coordinator.options.pipelineId,
			runId: info.runId,
			itemKey: info.itemKey,
			stageId: this.stageId,
			waveIndex: this.waveIndex,
			mode: "collect_or_execute",
			batchConfig: coordinator.options.batchConfig,
			transportOverride: coordinator.options.transportOverride,
			collector: this.collector,
			mediaUrlCache: this.mediaUrlCache,
			syncBypassRequestKeys: this.syncBypassRequestKeys,
		});
		return { waveIndex: this.waveIndex, batchCtx };
	}

	async completeItemPass(
		itemToken: string,
		outcome: "settled" | "needs_batch",
		info?: StageWaveItemInfo,
	): Promise<WavePassDirective> {
		if (!this.activeParticipants.has(itemToken)) {
			return "done";
		}
		if (outcome === "settled") {
			this.activeParticipants.delete(itemToken);
			this.settledInWave += 1;
			this.maybeFinalizeWave();
			return "done";
		}

		if (info) {
			this.waitingInWave.set(itemToken, info);
		}
		const waitPromise = new Promise<WavePassDirective>((resolve, reject) => {
			this.waveWaiters.push({ resolve, reject });
		});
		this.settledInWave += 1;
		this.maybeFinalizeWave();
		return waitPromise;
	}

	removeParticipantOnAbort(itemToken: string): void {
		if (!this.activeParticipants.has(itemToken)) return;
		this.activeParticipants.delete(itemToken);
		if (!this.flushing) {
			this.expectedInWave = Math.max(
				this.settledInWave,
				this.expectedInWave - 1,
			);
			this.maybeFinalizeWave();
		}
	}

	private maybeFinalizeWave(): void {
		if (this.flushing) return;
		if (this.settledInWave < this.expectedInWave) return;

		if (this.waitingInWave.size === 0) {
			const waiters = this.waveWaiters;
			this.waveWaiters = [];
			for (const waiter of waiters) waiter.resolve("done");
			return;
		}

		this.flushing = true;
		void this.flushAndAdvanceWave();
	}

	private async flushAndAdvanceWave(): Promise<void> {
		const {
			runtime,
			pipelineRunId,
			batchConfig,
			transportOverride,
			detach,
			pollIntervalMs,
		} = this.coordinator.options;
		const waitingItems = [...this.waitingInWave.values()];
		const waiters = this.waveWaiters;
		this.waveWaiters = [];

		try {
			const hasLinkedInFlight = this.collector.existingJobIds.length > 0;
			const prevWaveRes = await runtime.client.execute({
				sql: "SELECT COALESCE(MAX(wave_index), 0) AS max_wave FROM batch_jobs WHERE pipeline_run_id = ? AND stage_id = ?",
				args: [pipelineRunId, this.stageId],
			});
			const nextWaveIndex = Math.max(
				this.waveIndex,
				Number(prevWaveRes.rows[0]?.max_wave ?? 0) + 1,
			);
			this.waveIndex = nextWaveIndex;
			const { submitted, bypassedEntries } =
				await this.collector.flushWithBypass(runtime.client, {
					batchConfig,
					waveIndex: nextWaveIndex,
				});
			for (const entry of bypassedEntries) {
				this.syncBypassRequestKeys.add(
					`${entry.runId}::${entry.stageId}::${entry.requestHash}`,
				);
			}

			// Fast-path when every bucket/chunk in this wave had < minBatchSize requests
			// (e.g. 1 single request): never create a remote batch or suspend in waiting_batch;
			// advance immediately to the next in-process pass where syncBypassRequestKeys
			// routes those requests straight through real-time sync LlmQueue.
			if (submitted.length === 0 && !hasLinkedInFlight) {
				this.collector.clear();
				this.waitingInWave.clear();
				this.waveIndex += 1;
				this.settledInWave = 0;
				this.expectedInWave = this.activeParticipants.size;
				this.flushing = false;
				for (const waiter of waiters) waiter.resolve("next_wave");
				return;
			}

			for (const item of waitingItems) {
				await runtime.journal.finishPipelineStage({
					pipelineRunId,
					runId: item.runId,
					itemKey: item.itemKey,
					stageId: this.stageId,
					nodeKind: "probe",
					probeId: item.probeId,
					status: "waiting_batch",
				});
			}
			await runtime.journal.updatePipelineRunStatus(
				pipelineRunId,
				"waiting_batch",
			);

			if (detach) {
				for (const tok of this.waitingInWave.keys()) {
					this.coordinator.markItemDetachedAtStage(tok, this.stageId);
				}
				this.activeParticipants.clear();
				this.waitingInWave.clear();
				this.flushing = false;
				for (const waiter of waiters) waiter.resolve("detach");
				return;
			}

			let transientPollErrors = 0;
			for (;;) {
				let pollSummary:
					| Awaited<ReturnType<typeof pollAndHydrateBatchJobs>>
					| undefined;
				try {
					pollSummary = await pollAndHydrateBatchJobs({
						client: runtime.client,
						batchConfig,
						transportOverride,
						pipelineRunId,
					});
					transientPollErrors = 0;
				} catch (pollErr) {
					if (!isNetworkConnectivityError(pollErr)) {
						throw pollErr;
					}
					transientPollErrors += 1;
					const backoffMs = computeJitteredBackoffMs(transientPollErrors, {
						baseMs: Math.max(250, pollIntervalMs),
						maxMs: 120_000,
					});
					await new Promise<void>((r) => setTimeout(r, backoffMs));
					continue;
				}

				const stillHasOpenStageBatches = await hasOpenBatchJobs(
					runtime.client,
					{
						pipelineRunId,
						stageId: this.stageId,
					},
				);
				if (
					!stillHasOpenStageBatches &&
					(pollSummary?.stillOpenJobIds.length ?? 0) === 0
				) {
					break;
				}
				if (!stillHasOpenStageBatches) {
					break;
				}
				await new Promise<void>((r) => setTimeout(r, pollIntervalMs));
			}

			if (
				batchConfig.onBatchFail !== "fallback_sync" &&
				(await hasUnrecoveredFailedBatchItems(runtime.client, {
					pipelineRunId,
					stageId: this.stageId,
				}))
			) {
				for (const tok of this.waitingInWave.keys()) {
					this.coordinator.markItemDetachedAtStage(tok, this.stageId);
				}
				this.activeParticipants.clear();
				this.waitingInWave.clear();
				this.flushing = false;
				for (const waiter of waiters) waiter.resolve("detach");
				return;
			}

			await runtime.journal.updatePipelineRunStatus(pipelineRunId, "running");
			for (const item of waitingItems) {
				await runtime.journal.startPipelineStage({
					pipelineRunId,
					runId: item.runId,
					itemKey: item.itemKey,
					stageId: this.stageId,
					nodeKind: "probe",
					probeId: item.probeId,
				});
			}

			this.collector.clear();
			this.waitingInWave.clear();
			this.waveIndex += 1;
			this.settledInWave = 0;
			this.expectedInWave = this.activeParticipants.size;
			this.flushing = false;
			for (const waiter of waiters) waiter.resolve("next_wave");
		} catch (err) {
			this.activeParticipants.clear();
			this.waitingInWave.clear();
			this.flushing = false;
			for (const waiter of waiters) {
				waiter.reject(err);
			}
		}
	}
}

export class CampaignWaveCoordinator {
	private readonly activeTokens = new Set<string>();
	private readonly passedStagesByToken = new Map<string, Set<string>>();
	private readonly detachedStagesByToken = new Map<string, string>();
	private readonly arrivedByStage = new Map<
		string,
		Map<string, (session: StageWaveSession) => void>
	>();
	private readonly openSessions = new Set<StageWaveSession>();
	private readonly ancestorsByStage: Map<string, Set<string>>;
	private readonly externalUpstreamBatchStages: ReadonlySet<string>;

	constructor(
		readonly options: {
			runtime: ProbeRuntime;
			pipelineRunId: string;
			pipelineId: string;
			batchConfig: AqvenBatchConfig;
			transportOverride?: BatchTransport;
			detach: boolean;
			pollIntervalMs: number;
			graph?: PipelineGraph;
			stageBarrier?: PipelineStageBarrierMode;
			externalWaitingBatchStages?: ReadonlySet<string>;
		},
	) {
		this.ancestorsByStage = options.graph
			? buildStageAncestorMap(options.graph)
			: new Map();
		this.externalUpstreamBatchStages =
			options.externalWaitingBatchStages ?? new Set();
	}

	registerActiveItem(
		itemToken: string,
		alreadyPassedStages?: Iterable<string>,
	): void {
		this.activeTokens.add(itemToken);
		this.detachedStagesByToken.delete(itemToken);
		const passed = new Set<string>(alreadyPassedStages ?? []);
		this.passedStagesByToken.set(itemToken, passed);
	}

	markStagePassed(itemToken: string, stageId: string): void {
		let passed = this.passedStagesByToken.get(itemToken);
		if (!passed) {
			passed = new Set<string>();
			this.passedStagesByToken.set(itemToken, passed);
		}
		passed.add(stageId);
		if (this.detachedStagesByToken.get(itemToken) === stageId) {
			this.detachedStagesByToken.delete(itemToken);
		}
		this.recheckAllStageBarriers();
	}

	markItemDetachedAtStage(itemToken: string, stageId: string): void {
		this.detachedStagesByToken.set(itemToken, stageId);
	}

	removeActiveItem(itemToken: string): void {
		this.activeTokens.delete(itemToken);
		for (const session of this.openSessions) {
			session.removeParticipantOnAbort(itemToken);
		}
		this.recheckAllStageBarriers();
	}

	acquireStageSession(
		stageId: string,
		itemToken: string,
	): Promise<StageWaveSession> {
		if (!this.activeTokens.has(itemToken)) {
			this.registerActiveItem(itemToken);
		}
		return new Promise<StageWaveSession>((resolve) => {
			let arrived = this.arrivedByStage.get(stageId);
			if (!arrived) {
				arrived = new Map();
				this.arrivedByStage.set(stageId, arrived);
			}
			arrived.set(itemToken, resolve);
			this.tryOpenStageBarrier(stageId);
		});
	}

	private hasDetachedUpstreamSibling(stageId: string): boolean {
		const mode = this.options.stageBarrier ?? "batch";
		if (mode === "none") return false;
		const ancestors = this.ancestorsByStage.get(stageId);
		if (!ancestors || ancestors.size === 0) return false;
		for (const detachedStage of this.detachedStagesByToken.values()) {
			if (ancestors.has(detachedStage)) return true;
		}
		for (const extStage of this.externalUpstreamBatchStages) {
			if (ancestors.has(extStage)) return true;
		}
		return false;
	}

	private recheckAllStageBarriers(): void {
		for (const stageId of [...this.arrivedByStage.keys()]) {
			this.tryOpenStageBarrier(stageId);
		}
	}

	private tryOpenStageBarrier(stageId: string): void {
		const arrived = this.arrivedByStage.get(stageId);
		if (!arrived || arrived.size === 0) return;

		for (const activeTok of this.activeTokens) {
			if (arrived.has(activeTok)) continue;
			if (this.passedStagesByToken.get(activeTok)?.has(stageId)) continue;
			return;
		}

		this.arrivedByStage.delete(stageId);
		const participants = [...arrived.keys()];
		const resolvers = [...arrived.values()];
		const deferForUpstreamBatch =
			this.options.detach && this.hasDetachedUpstreamSibling(stageId);
		if (deferForUpstreamBatch) {
			for (const tok of participants) {
				this.markItemDetachedAtStage(tok, stageId);
			}
		}
		const session = new StageWaveSession(this, stageId, participants, {
			deferForUpstreamBatch,
		});
		this.openSessions.add(session);
		for (const resolve of resolvers) {
			resolve(session);
		}
	}
}
