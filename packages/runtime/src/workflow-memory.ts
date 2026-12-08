import { AsyncLocalStorage } from "node:async_hooks";
import { currentScope } from "@aqven/core";
import type { Client } from "@libsql/client";
import { Memory, type WorkflowStateEntry } from "@voltagent/core";
import { PlatformMemoryAdapter } from "./checkpoint-dedup";

const RESTART_CHECKPOINT_KEY = "__voltagent_restart_checkpoint";

type RecordValue = Record<string, unknown>;

interface ReplayRecoveryContext {
	sourceExecutionId?: string;
	sourceState: WorkflowStateEntry;
	stepIds: readonly string[];
	inputData?: unknown;
}

function isRecord(value: unknown): value is RecordValue {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function eventStepIndex(event: unknown): number | undefined {
	if (!isRecord(event)) return undefined;
	const direct = event.stepIndex;
	if (typeof direct === "number" && Number.isInteger(direct)) return direct;
	if (!isRecord(event.metadata)) return undefined;
	const value = event.metadata.stepIndex;
	const parsed = typeof value === "string" ? Number(value) : value;
	return typeof parsed === "number" && Number.isInteger(parsed)
		? parsed
		: undefined;
}

function eventStepId(event: unknown): string | undefined {
	if (!isRecord(event)) return undefined;
	if (typeof event.stepId === "string" && event.stepId) return event.stepId;
	if (!isRecord(event.metadata)) return undefined;
	const value = event.metadata.stepId;
	return typeof value === "string" && value ? value : undefined;
}

/**
 * VoltAgent 2.11.1 strips the source restart checkpoint when it creates a
 * replay. Until the replay target completes, restart() would otherwise start
 * at step zero and recompute restored history. Recreate the same checkpoint
 * shape at the replay target before any user code runs (core dist 11419-11473).
 */
function replayRestartCheckpoint(
	context: ReplayRecoveryContext,
	replayFromStepId: string,
): RecordValue {
	const { sourceState, stepIds, inputData } = context;
	const targetStepIndex = stepIds.indexOf(replayFromStepId);
	if (targetStepIndex < 0) {
		throw new Error(`Replay recovery step not found: ${replayFromStepId}`);
	}
	const sourceCheckpoint = isRecord(
		sourceState.metadata?.[RESTART_CHECKPOINT_KEY],
	)
		? sourceState.metadata[RESTART_CHECKPOINT_KEY]
		: undefined;
	const sourceStepData = isRecord(sourceCheckpoint?.stepData)
		? sourceCheckpoint.stepData
		: {};
	const stepData: Record<string, RecordValue> = {};
	const completedStepsData: RecordValue[] = [];
	const sourceEvents = sourceState.events ?? [];
	for (let index = 0; index < targetStepIndex; index += 1) {
		const stepId = stepIds[index] as string;
		let snapshot = isRecord(sourceStepData[stepId])
			? (sourceStepData[stepId] as RecordValue)
			: undefined;
		if (!snapshot) {
			const event = sourceEvents.find((candidate) => {
				if (!isRecord(candidate) || candidate.type !== "step-complete") {
					return false;
				}
				return (
					eventStepIndex(candidate) === index ||
					eventStepId(candidate) === stepId ||
					candidate.from === stepId ||
					candidate.name === stepId
				);
			});
			if (isRecord(event)) {
				snapshot = {
					input: event.input,
					output: event.output,
					status: event.status,
					error: null,
				};
			}
		}
		if (!snapshot) {
			throw new Error(
				`Replay recovery is missing historical snapshot for ${stepId}`,
			);
		}
		stepData[stepId] = {
			input: snapshot.input,
			output: snapshot.output,
			status: snapshot.status,
			error: snapshot.error,
		};
		const prior = Array.isArray(sourceCheckpoint?.completedStepsData)
			? sourceCheckpoint.completedStepsData.find(
					(entry) => isRecord(entry) && entry.stepId === stepId,
				)
			: undefined;
		completedStepsData.push({
			stepId,
			stepName: isRecord(prior) ? (prior.stepName ?? stepId) : stepId,
			stepIndex: index,
			output: snapshot.output,
			status: snapshot.status,
		});
	}
	const targetSnapshot = isRecord(sourceStepData[replayFromStepId])
		? (sourceStepData[replayFromStepId] as RecordValue)
		: undefined;
	const previousStepOutput =
		targetStepIndex > 0
			? stepData[stepIds[targetStepIndex - 1] as string]?.output
			: undefined;
	const checkpointInputFallback =
		sourceCheckpoint?.resumeStepIndex === targetStepIndex
			? sourceCheckpoint.stepExecutionState
			: undefined;
	const replayStepInput =
		inputData ??
		targetSnapshot?.input ??
		previousStepOutput ??
		(targetStepIndex === 0 ? sourceState.input : checkpointInputFallback);
	if (replayStepInput === undefined) {
		throw new Error(`Replay recovery is missing input for ${replayFromStepId}`);
	}
	return {
		resumeStepIndex: targetStepIndex,
		lastCompletedStepIndex: targetStepIndex - 1,
		stepExecutionState: replayStepInput,
		completedStepsData,
		workflowState:
			sourceCheckpoint?.workflowState ?? sourceState.workflowState ?? {},
		stepData,
		usage: sourceCheckpoint?.usage,
		eventSequence: sourceCheckpoint?.eventSequence,
		checkpointedAt: new Date(),
	};
}

/**
 * Runtime-owned workflow memory. Besides durable checkpoints it binds every
 * VoltAgent execution to the journal run BEFORE user steps can execute.
 * timeTravel generates its execution ID internally, so writing this mapping
 * after await timeTravel() would leave a crash window with orphaned steps.
 */
export class PlatformWorkflowMemory extends Memory {
	private readonly adapter: PlatformMemoryAdapter;
	private readonly replayRecovery =
		new AsyncLocalStorage<ReplayRecoveryContext>();

	constructor(
		private readonly client: Client,
		dbUrl: string,
	) {
		const adapter = new PlatformMemoryAdapter({
			url: dbUrl,
			tablePrefix: "voltagent_memory",
			journalClient: client,
		});
		super({ storage: adapter });
		this.adapter = adapter;
	}

	withReplayRecovery<T>(context: ReplayRecoveryContext, fn: () => T): T {
		return this.replayRecovery.run(context, fn);
	}

	getExecutionStatus(
		executionId: string,
		options?: { requireInput?: boolean },
	): Promise<string | null> {
		return this.adapter.getExecutionStatus(executionId, options);
	}

	releaseExecution(executionId: string): void {
		this.adapter.releaseExecution(executionId);
	}

	compactExecutionStateIfOversized(
		executionId: string,
		thresholdBytes?: number,
	): Promise<boolean> {
		return this.adapter.compactExecutionStateIfOversized(
			executionId,
			thresholdBytes,
		);
	}

	override async getWorkflowState(
		executionId: string,
	): Promise<WorkflowStateEntry | null> {
		const recovery = this.replayRecovery.getStore();
		if (
			recovery?.sourceExecutionId !== undefined &&
			recovery.sourceExecutionId === executionId
		) {
			return recovery.sourceState;
		}
		return super.getWorkflowState(executionId);
	}

	override async setWorkflowState(
		executionId: string,
		state: WorkflowStateEntry,
	): Promise<void> {
		const scope = currentScope();
		if (!scope?.runId) {
			throw new Error(
				`Workflow execution ${executionId} has no journal run scope`,
			);
		}
		const replayedFromExecutionId = state.metadata?.replayedFromExecutionId;
		const replayFromStepId = state.metadata?.replayFromStepId;
		let persistedState = state;
		if (replayedFromExecutionId !== undefined) {
			if (
				typeof replayedFromExecutionId !== "string" ||
				typeof replayFromStepId !== "string"
			) {
				throw new Error("Replay state is missing execution lineage metadata");
			}
			const recovery = this.replayRecovery.getStore();
			if (!recovery) {
				throw new Error("Replay execution is missing its recovery context");
			}
			persistedState = {
				...state,
				metadata: {
					...state.metadata,
					[RESTART_CHECKPOINT_KEY]: replayRestartCheckpoint(
						recovery,
						replayFromStepId,
					),
				},
			};
			// One statement binds replay ID → target run and replay source → prior run.
			// In-place retries execute on the same run_id (where workflow_execution_id
			// equals replayedFromExecutionId) and must not self-link resumed_from.
			const attached = await this.client.execute({
				sql: `UPDATE runs
				      SET workflow_execution_id = ?,
				          resumed_from = CASE
				            WHEN (SELECT run_id FROM runs WHERE workflow_execution_id = ?) = ?
				            THEN resumed_from
				            ELSE COALESCE((SELECT run_id FROM runs WHERE workflow_execution_id = ?), resumed_from)
				          END,
				          replay_from_step = ?
				      WHERE run_id = ?
				        AND (workflow_execution_id IS NULL OR workflow_execution_id = ? OR workflow_execution_id = ?)
				        AND EXISTS (
				          SELECT 1 FROM runs WHERE workflow_execution_id = ? OR workflow_execution_id = ?
				        )`,
				args: [
					executionId,
					replayedFromExecutionId,
					scope.runId,
					replayedFromExecutionId,
					replayFromStepId,
					scope.runId,
					executionId,
					replayedFromExecutionId,
					replayedFromExecutionId,
					executionId,
				],
			});
			if (attached.rowsAffected !== 1) {
				throw new Error(
					`Cannot attach replay execution ${executionId} to run ${scope.runId}`,
				);
			}
		} else if (!executionId.includes("::")) {
			const attached = await this.client.execute({
				sql: `UPDATE runs SET workflow_execution_id = ?
				      WHERE run_id = ?
				        AND (workflow_execution_id IS NULL OR workflow_execution_id = ?)`,
				args: [executionId, scope.runId, executionId],
			});
			if (attached.rowsAffected !== 1) {
				throw new Error(
					`Cannot attach workflow execution ${executionId} to run ${scope.runId}`,
				);
			}
		}
		await super.setWorkflowState(executionId, persistedState);
	}

	async close(): Promise<void> {
		// LibSQLMemoryAdapter 2.1.2 close() is a no-op; keep this explicit call
		// as the adapter lifecycle boundary and verify process shutdown in tests.
		await this.adapter.close();
	}
}
