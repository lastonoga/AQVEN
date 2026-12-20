/**
 * `createProbeRuntime` — top-level execution coordinator assembling scoped
 * `VoltAgent`, `LlmQueuePort`, `LlmCallInterceptor`, `AgentBuilder`,
 * `WorkflowPreparer`, and `RunFinalizer` for `runProbe`, `resumeProbe`,
 * `retryProbeInPlace`, `resumeHitlProbe`, `restartProbe`, and `abortCurrentRun`.
 */
import {
	type ResolvedPolicy,
	resolvePolicy,
	stableStringify,
} from "@aqven/core";
import type { RunKind } from "@aqven/journal";
import { createStepSuspendController } from "@aqven/patterns";
import { WorkflowRegistry } from "@voltagent/core";
import {
	type Embedder,
	loadAqvenConfig,
	projectEmbedderOf,
	queueOptionsOf,
	resolveWorkflowMaxInFlight,
} from "../config";
import {
	CheckpointHashMismatchError,
	RunNotReplayableError,
	RuntimeStateError,
	SmokeGateError,
} from "../errors";
import { createCachedEmbedder, createLifecycleRegistry } from "../lifecycle";
import {
	LlmQueue,
	type LlmQueueOptions,
	type LlmQueuePort,
	wrapQueueForEmbedder,
} from "../llm";
import {
	hasActiveOperatorGuidance,
	withOperatorGuidance,
} from "../operator-guidance";
import { EntityNotFoundError } from "../repositories";
import { createAgentBuilder } from "./agent-builder";
import { acquireRestartLease } from "./lease";
import { createDefaultBatchCallInterceptor } from "./model-middleware";
import { createRunFinalizer } from "./run-finalizer";
import {
	type DurableExecutionResult,
	type ProbeDefinition,
	type ProbeRuntime,
	type ProbeRuntimeOptions,
	type RestartProbeOptions,
	type ResumeHitlOptions,
	type ResumeProbeOptions,
	type RetryProbeInPlaceOptions,
	type RunOptions,
	type RunSummary,
	gitSha,
	isLlmQueuePort,
	isPlainRecord,
	writeRunFile,
} from "./types";
import { createScopedVoltBootstrap } from "./volt-bootstrap";
import { createWorkflowPreparer } from "./workflow-preparer";

export async function createProbeRuntime(
	options: ProbeRuntimeOptions = {},
): Promise<ProbeRuntime> {
	const bootstrap = await createScopedVoltBootstrap({
		dbUrl: options.dbUrl,
		blobsDir: options.blobsDir,
	});
	const { dbUrl, client, workflowMemory, voltAgent, journal, ownedWorkflows } =
		bootstrap;

	const projectConfig =
		options.config ?? (await loadAqvenConfig(options.probesDir)) ?? undefined;
	const resourceOverrides = options.resources;
	const stabilityOverrides = options.stability;

	const customQueuePort = isLlmQueuePort(options.llmQueue)
		? options.llmQueue
		: undefined;
	const queueConfigOptions = !customQueuePort
		? (options.llmQueue as LlmQueueOptions | undefined)
		: undefined;
	const llmQueue: LlmQueuePort =
		customQueuePort ??
		new LlmQueue(queueConfigOptions ?? queueOptionsOf(projectConfig ?? {}));

	const effectiveConfigForQueue =
		projectConfig ??
		(queueConfigOptions
			? {
					defaultLimit: queueConfigOptions.defaultLimit,
					providers: queueConfigOptions.providers,
				}
			: undefined);
	const maxInFlightWindow = resolveWorkflowMaxInFlight(effectiveConfigForQueue);
	const waitForBackpressure = () => llmQueue.waitForBackpressure();
	const wrapEmbedderForQueue = (rawEmbedder: Embedder): Embedder =>
		wrapQueueForEmbedder(rawEmbedder, llmQueue, "embedder|project");

	const llmCallInterceptor =
		options.llmCallInterceptor ?? createDefaultBatchCallInterceptor(client);
	const lifecycle = createLifecycleRegistry(projectConfig?.hooks ?? []);

	let activeRunId: string | null = null;
	const activeRunTracker = {
		get: () => activeRunId,
		set: (next: string | null) => {
			activeRunId = next;
		},
	};

	const { agentModels, buildAgent, agent } = createAgentBuilder({
		journal,
		llmQueue,
		llmCallInterceptor,
		modelFactory: options.modelFactory,
	});

	const { prepareProbeWorkflow, prepareProbeWorkflowUncached } =
		createWorkflowPreparer({
			client,
			journal,
			voltAgent,
			ownedWorkflows,
			projectConfig,
			resourceOverrides,
			stabilityOverrides,
			maxInFlightWindow,
			waitForBackpressure,
			wrapEmbedderForQueue,
			buildAgent,
		});

	const { executeAndFinalize } = createRunFinalizer({
		dbUrl,
		client,
		journal,
		workflowMemory,
		lifecycle,
		projectConfig,
		probesDir: options.probesDir,
		resourceOverrides,
		stabilityOverrides,
		maxInFlightWindow,
		waitForBackpressure,
		wrapEmbedderForQueue,
		activeRunTracker,
	});

	async function markUiProcessLaunch(runId: string): Promise<void> {
		const launchId = process.env.AQVEN_UI_LAUNCH_ID;
		if (launchId) {
			await journal.emit(runId, "ui_process_launch", {
				launchId,
				pid: process.pid,
			});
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

		if (
			runOptions.kind === "full" &&
			!runOptions.force &&
			!runOptions.skipSmokeGate
		) {
			const smoke = await journal.findDoneSmokeRun(
				probeHash,
				runOptions.datasetRef,
			);
			if (!smoke) throw new SmokeGateError(probe.id);
		}

		const input: unknown =
			runOptions.input !== undefined
				? runOptions.input
				: probe.prepareInput
					? await probe.prepareInput({
							datasetPath: runOptions.datasetRef,
							limit: runOptions.limit,
							only: runOptions.only,
						})
					: {
							datasetPath: runOptions.datasetRef,
							...(runOptions.limit !== undefined
								? { limit: runOptions.limit }
								: {}),
						};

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
			pipelineRunId: runOptions.pipelineRunId,
			pipelineId: runOptions.pipelineId,
			itemKey: runOptions.itemKey,
			itemLabel: runOptions.itemLabel,
			variant: runOptions.force
				? { ...runOptions.variant, force: true }
				: runOptions.variant,
			gitSha: gitSha(),
		});
		const lease = await acquireRestartLease(client, runId);
		let handedOffLease = false;
		try {
			const prevActiveRunId = activeRunId;
			activeRunId = runId;
			await markUiProcessLaunch(runId);
			await writeRunFile(probe.id, runId, "input", persistedInput);
			handedOffLease = true;
			return executeAndFinalize({
				probe,
				workflow,
				runId,
				probeHash,
				policy,
				input,
				skipLifecycleHooks: runOptions.skipLifecycleHooks,
				previousActiveRunId: prevActiveRunId,
				executionLease: lease,
				execute: () =>
					workflow.run(input, {
						executionId: runId,
						checkpointInterval: 1,
						suspendController: createStepSuspendController(),
					}),
			});
		} catch (err) {
			if (!handedOffLease) {
				await lease.release().catch(() => {});
			}
			throw err;
		}
	}

	async function resumeProbe(
		probe: ProbeDefinition,
		resumeOptions: ResumeProbeOptions,
	): Promise<RunSummary> {
		const found = await client.execute({
			sql: `SELECT r.run_id, r.probe_id, r.probe_hash, r.kind, r.status,
			             r.dataset_ref, r.model_requested, r.resolved_policy_json,
			             r.matrix_id, r.pipeline_run_id, r.pipeline_id,
			             r.item_key, r.item_label, r.variant_json, r.workflow_execution_id,
			             i.input_json
			      FROM runs r JOIN run_inputs i ON i.run_id = r.run_id
			      WHERE r.run_id = ?`,
			args: [resumeOptions.runId],
		});
		const source = found.rows[0];
		if (!source) {
			throw new EntityNotFoundError(
				"run",
				resumeOptions.runId,
				`Run not found: ${resumeOptions.runId}`,
			);
		}
		if (source.probe_id !== probe.id) {
			throw new RunNotReplayableError(
				`Run ${resumeOptions.runId} belongs to probe ${String(source.probe_id)}, not ${probe.id}`,
				resumeOptions.runId,
			);
		}
		if (source.status === "running") {
			throw new RunNotReplayableError(
				`run ${resumeOptions.runId} is running; use restart() for crash recovery instead of timeTravel`,
				resumeOptions.runId,
			);
		}
		if (source.status === "evaluating") {
			throw new RunNotReplayableError(
				`run ${resumeOptions.runId} is evaluating; use restart() to recover an interrupted finalize`,
				resumeOptions.runId,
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
		const hashMismatch = probeHash !== String(source.probe_hash);
		if (hashMismatch && !resumeOptions.forceDanger) {
			throw new CheckpointHashMismatchError(
				String(source.probe_hash),
				probeHash,
				`probe_hash mismatch for run ${resumeOptions.runId}: source ${String(source.probe_hash)}, current ${probeHash} (pass --force-danger only when upstream checkpoint schemas remain compatible)`,
			);
		}
		const sourceExecutionId = source.workflow_execution_id
			? String(source.workflow_execution_id)
			: undefined;
		const sourceState = sourceExecutionId
			? await workflowMemory.getWorkflowState(sourceExecutionId)
			: null;
		if (!sourceExecutionId || !sourceState) {
			throw new RunNotReplayableError(
				`run is not replayable: ${resumeOptions.runId} has no durable workflow state`,
				resumeOptions.runId,
			);
		}
		if (sourceState.status === "running") {
			throw new RunNotReplayableError(
				`run ${resumeOptions.runId} is running; use restart() for crash recovery instead of timeTravel`,
				resumeOptions.runId,
			);
		}
		if (!workflow.steps.some((step) => step.id === resumeOptions.stepId)) {
			throw new RunNotReplayableError(
				`Step '${resumeOptions.stepId}' not found in workflow '${probe.workflow?.id ?? probe.id}'`,
				resumeOptions.runId,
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
				throw new RunNotReplayableError(
					`Run ${resumeOptions.runId} has no result artifact — nothing to resume from.`,
					resumeOptions.runId,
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
			pipelineRunId: source.pipeline_run_id
				? String(source.pipeline_run_id)
				: undefined,
			pipelineId: source.pipeline_id ? String(source.pipeline_id) : undefined,
			itemKey: source.item_key ? String(source.item_key) : undefined,
			itemLabel: source.item_label ? String(source.item_label) : undefined,
			variant: {
				...sourceVariant,
				resumedFrom: resumeOptions.runId,
				replayFromStep: resumeOptions.stepId,
				...(hashMismatch
					? {
							forceDanger: true,
							sourceProbeHash: String(source.probe_hash),
						}
					: resumeOptions.forceDanger
						? { forceDanger: true }
						: {}),
			},
			gitSha: gitSha(),
		});
		const prevActiveRunId = activeRunId;
		activeRunId = runId;
		await markUiProcessLaunch(runId);
		if (hashMismatch && resumeOptions.forceDanger) {
			await journal.emit(runId, "resume_force_danger", {
				sourceRunId: resumeOptions.runId,
				sourceProbeHash: String(source.probe_hash),
				currentProbeHash: probeHash,
				stepId: resumeOptions.stepId,
			});
		}
		await writeRunFile(probe.id, runId, "input", input);
		if (inputData !== undefined) {
			await journal.addArtifact(runId, "replay", {
				sourceRunId: resumeOptions.runId,
				sourceExecutionId,
				stepId: resumeOptions.stepId,
				inputData,
			});
		}

		return executeAndFinalize({
			probe,
			workflow,
			runId,
			probeHash,
			policy,
			input,
			previousActiveRunId: prevActiveRunId,
			execute: () =>
				workflowMemory.withReplayRecovery(
					{
						sourceExecutionId,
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

	async function retryProbeInPlace(
		probe: ProbeDefinition,
		retryOptions: RetryProbeInPlaceOptions,
	): Promise<RunSummary> {
		const found = await client.execute({
			sql: `SELECT r.run_id, r.probe_id, r.probe_hash, r.kind, r.status,
			             r.dataset_ref, r.model_requested, r.resolved_policy_json,
			             r.variant_json, r.workflow_execution_id,
			             i.input_json
			      FROM runs r JOIN run_inputs i ON i.run_id = r.run_id
			      WHERE r.run_id = ?`,
			args: [retryOptions.runId],
		});
		const source = found.rows[0];
		if (!source) {
			throw new EntityNotFoundError(
				"run",
				retryOptions.runId,
				`Run not found: ${retryOptions.runId}`,
			);
		}
		if (source.probe_id !== probe.id) {
			throw new RunNotReplayableError(
				`Run ${retryOptions.runId} belongs to probe ${String(source.probe_id)}, not ${probe.id}`,
				retryOptions.runId,
			);
		}
		if (source.status === "running") {
			throw new RunNotReplayableError(
				`run ${retryOptions.runId} is running; wait for completion or abort before retrying in place`,
				retryOptions.runId,
			);
		}
		if (source.status === "evaluating") {
			throw new RunNotReplayableError(
				`run ${retryOptions.runId} is evaluating; use restart() to recover an interrupted finalize`,
				retryOptions.runId,
			);
		}
		if (source.status === "suspended") {
			throw new RunNotReplayableError(
				`run ${retryOptions.runId} is suspended; use resumeHitlProbe() for human-in-the-loop resume`,
				retryOptions.runId,
			);
		}

		const storedPolicy = JSON.parse(
			String(source.resolved_policy_json),
		) as ResolvedPolicy;
		const policy = retryOptions.policyOverride
			? resolvePolicy({
					probe: {
						concurrency: storedPolicy.concurrency,
						retry: storedPolicy.retry,
					},
					cli: retryOptions.policyOverride,
				})
			: storedPolicy;
		let { workflow, probeHash } = await prepareProbeWorkflow(probe, {
			policy,
			modelOverride: retryOptions.modelOverride,
		});
		const sourceProbeHash = String(source.probe_hash);
		const hashMismatch = probeHash !== sourceProbeHash;
		if (hashMismatch && !retryOptions.forceDanger) {
			throw new CheckpointHashMismatchError(
				sourceProbeHash,
				probeHash,
				`probe_hash mismatch for run ${retryOptions.runId}: source ${sourceProbeHash}, current ${probeHash} (pass --force-danger only when upstream checkpoint schemas remain compatible)`,
			);
		}
		if (hashMismatch) {
			const defCheck = await client.execute({
				sql: "SELECT 1 FROM definitions WHERE hash = ? LIMIT 1",
				args: [probeHash],
			});
			if (defCheck.rows.length === 0) {
				({ workflow, probeHash } = await prepareProbeWorkflowUncached(probe, {
					policy,
					modelOverride: retryOptions.modelOverride,
				}));
			}
		}

		const sourceExecutionId = source.workflow_execution_id
			? String(source.workflow_execution_id)
			: undefined;
		const sourceState = sourceExecutionId
			? await workflowMemory.getWorkflowState(sourceExecutionId)
			: null;
		const canFreshStartInPlace =
			(!sourceExecutionId || !sourceState) &&
			Boolean(retryOptions.allowFreshStartWhenMissingState);
		if ((!sourceExecutionId || !sourceState) && !canFreshStartInPlace) {
			throw new RunNotReplayableError(
				`run is not replayable: ${retryOptions.runId} has no durable workflow state`,
				retryOptions.runId,
			);
		}
		const effectiveSourceState =
			sourceState && retryOptions.mutateSourceState
				? retryOptions.mutateSourceState(sourceState)
				: sourceState;
		if (effectiveSourceState?.status === "running") {
			throw new RunNotReplayableError(
				`run ${retryOptions.runId} is running; use restart() for crash recovery instead of timeTravel`,
				retryOptions.runId,
			);
		}
		const resolvedStepId =
			effectiveSourceState && sourceExecutionId
				? typeof retryOptions.stepId === "function"
					? retryOptions.stepId(effectiveSourceState, workflow.steps)
					: retryOptions.stepId
				: (workflow.steps[0]?.id ?? "start");
		if (
			!canFreshStartInPlace &&
			!workflow.steps.some((step) => step.id === resolvedStepId)
		) {
			throw new RunNotReplayableError(
				`Step '${resolvedStepId}' not found in workflow '${probe.workflow?.id ?? probe.id}'`,
				retryOptions.runId,
			);
		}

		const runId = retryOptions.runId;
		const lease = await acquireRestartLease(client, runId);
		let handedOffLease = false;
		try {
			const retryStartedAt = new Date().toISOString();
			const maxStepRowRes = await client.execute({
				sql: "SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM steps WHERE run_id = ?",
				args: [runId],
			});
			const afterStepRowId = Number(maxStepRowRes.rows[0]?.max_rowid ?? 0);

			const sourceVariant = source.variant_json
				? (JSON.parse(String(source.variant_json)) as Record<string, unknown>)
				: {};
			const nextVariant: Record<string, unknown> = {
				...sourceVariant,
				retriedInPlaceAt: retryStartedAt,
				replayFromStep: resolvedStepId,
				...(hashMismatch
					? {
							forceDanger: true,
							sourceProbeHash,
						}
					: retryOptions.forceDanger
						? { forceDanger: true }
						: {}),
			};
			const nextModelRequested =
				retryOptions.modelOverride ??
				(source.model_requested === null
					? null
					: String(source.model_requested));

			await client.batch(
				[
					{
						sql: `UPDATE runs
						      SET status = 'running',
						          probe_hash = ?,
						          suspend_json = NULL,
						          error = NULL,
						          finished_at = NULL,
						          variant_json = ?,
						          model_requested = ?,
						          resolved_policy_json = ?
						      WHERE run_id = ?`,
						args: [
							probeHash,
							stableStringify(nextVariant),
							nextModelRequested,
							stableStringify(policy),
							runId,
						],
					},
					{
						sql: "UPDATE attempts SET status = 'retried' WHERE run_id = ? AND status = 'error' AND superseded_by_pass_id IS NULL",
						args: [runId],
					},
					{
						sql: "DELETE FROM checks WHERE run_id = ?",
						args: [runId],
					},
					{
						sql: "DELETE FROM metrics WHERE run_id = ?",
						args: [runId],
					},
					{
						sql: "DELETE FROM artifacts WHERE run_id = ? AND name = 'result'",
						args: [runId],
					},
				],
				"write",
			);

			const prevActiveRunId = activeRunId;
			activeRunId = runId;
			await markUiProcessLaunch(runId);
			if (hashMismatch && retryOptions.forceDanger) {
				await journal.emit(runId, "resume_force_danger", {
					sourceRunId: runId,
					sourceProbeHash,
					currentProbeHash: probeHash,
					stepId: resolvedStepId,
					inPlace: true,
				});
			}
			await journal.emit(runId, "run_retried_in_place", {
				stepId: resolvedStepId,
				sourceExecutionId,
				forceDanger: Boolean(retryOptions.forceDanger),
				...(hashMismatch
					? { sourceProbeHash, currentProbeHash: probeHash }
					: {}),
			});
			if (retryOptions.inputData !== undefined) {
				await client.execute({
					sql: "DELETE FROM artifacts WHERE run_id = ? AND name = 'replay'",
					args: [runId],
				});
				await journal.addArtifact(runId, "replay", {
					sourceRunId: runId,
					sourceExecutionId,
					stepId: resolvedStepId,
					inputData: retryOptions.inputData,
				});
			}

			const input = JSON.parse(String(source.input_json)) as unknown;
			handedOffLease = true;
			return executeAndFinalize({
				probe,
				workflow,
				runId,
				probeHash,
				policy,
				input,
				skipLifecycleHooks: retryOptions.skipLifecycleHooks,
				previousActiveRunId: prevActiveRunId,
				retryStartedAt,
				afterStepRowId,
				executionLease: lease,
				execute: () =>
					canFreshStartInPlace || !sourceExecutionId || !effectiveSourceState
						? workflow.run(input, {
								executionId: runId,
								checkpointInterval: 1,
								suspendController: createStepSuspendController(),
							})
						: workflowMemory.withReplayRecovery(
								{
									sourceExecutionId,
									sourceState: effectiveSourceState,
									stepIds: workflow.steps.map((step) => step.id),
									inputData: retryOptions.inputData,
								},
								() =>
									workflow.timeTravel({
										executionId: sourceExecutionId,
										stepId: resolvedStepId,
										inputData: retryOptions.inputData,
									}),
							),
			});
		} catch (err) {
			if (!handedOffLease) {
				await lease.release().catch(() => {});
			}
			throw err;
		}
	}

	async function resumeHitlProbe(
		probe: ProbeDefinition,
		hitlOptions: ResumeHitlOptions,
	): Promise<RunSummary> {
		const found = await client.execute({
			sql: `SELECT r.run_id, r.probe_id, r.probe_hash, r.status,
			             r.resolved_policy_json, r.workflow_execution_id, r.suspend_json,
			             i.input_json
			      FROM runs r JOIN run_inputs i ON i.run_id = r.run_id
			      WHERE r.run_id = ?`,
			args: [hitlOptions.runId],
		});
		const source = found.rows[0];
		if (!source) {
			throw new EntityNotFoundError(
				"run",
				hitlOptions.runId,
				`Run not found: ${hitlOptions.runId}`,
			);
		}
		if (source.probe_id !== probe.id) {
			throw new RunNotReplayableError(
				`Run ${hitlOptions.runId} belongs to probe ${String(source.probe_id)}, not ${probe.id}`,
				hitlOptions.runId,
			);
		}
		if (source.status !== "suspended") {
			throw new RunNotReplayableError(
				`Run ${hitlOptions.runId} is in status "${String(source.status)}", expected "suspended"`,
				hitlOptions.runId,
			);
		}
		const storedPolicy = JSON.parse(
			String(source.resolved_policy_json),
		) as ResolvedPolicy;
		const policy = hitlOptions.policyOverride
			? resolvePolicy({
					probe: {
						concurrency: storedPolicy.concurrency,
						retry: storedPolicy.retry,
					},
					cli: hitlOptions.policyOverride,
				})
			: storedPolicy;
		const { workflow } = await prepareProbeWorkflow(probe, {
			policy,
			modelOverride: hitlOptions.modelOverride,
		});
		const executionId = source.workflow_execution_id
			? String(source.workflow_execution_id)
			: hitlOptions.runId;
		const input = JSON.parse(String(source.input_json)) as unknown;
		const resumePayload =
			hitlOptions.resumeData !== undefined
				? isPlainRecord(hitlOptions.resumeData) &&
					hitlOptions.action !== undefined &&
					hitlOptions.resumeData.action === undefined
					? { action: hitlOptions.action, ...hitlOptions.resumeData }
					: hitlOptions.resumeData
				: hitlOptions.action !== undefined
					? { action: hitlOptions.action }
					: {};
		const standaloneNote = isPlainRecord(resumePayload)
			? typeof resumePayload.note === "string" &&
				resumePayload.note.trim().length > 0
				? resumePayload.note.trim()
				: typeof resumePayload.comment === "string" &&
						resumePayload.comment.trim().length > 0
					? resumePayload.comment.trim()
					: typeof resumePayload.guidance === "string" &&
							resumePayload.guidance.trim().length > 0
						? resumePayload.guidance.trim()
						: ""
			: "";
		let priorSuspendReason: string | undefined;
		if (standaloneNote.length > 0 && typeof source.suspend_json === "string") {
			try {
				const parsedSusp = JSON.parse(source.suspend_json) as {
					reason?: unknown;
				};
				if (typeof parsedSusp.reason === "string" && parsedSusp.reason.trim()) {
					priorSuspendReason = parsedSusp.reason.trim();
				}
			} catch {
				// ignore malformed suspend_json
			}
		}

		const lease = await acquireRestartLease(client, hitlOptions.runId);
		let handedOffLease = false;
		try {
			const prevActiveRunId = activeRunId;
			activeRunId = hitlOptions.runId;
			await markUiProcessLaunch(hitlOptions.runId);
			await journal.markRunResumed(hitlOptions.runId, resumePayload);
			handedOffLease = true;
			return executeAndFinalize({
				probe,
				workflow,
				runId: hitlOptions.runId,
				probeHash: String(source.probe_hash),
				policy,
				input,
				skipLifecycleHooks: hitlOptions.skipLifecycleHooks,
				previousActiveRunId: prevActiveRunId,
				executionLease: lease,
				execute: async () => {
					const runResume = async () => {
						const resumed =
							await WorkflowRegistry.getInstance().resumeSuspendedWorkflow(
								workflow.id,
								executionId,
								resumePayload,
								hitlOptions.stepId,
							);
						if (!resumed) {
							throw new RuntimeStateError(
								`Failed to resume suspended workflow ${workflow.id} (${executionId})`,
							);
						}
						return resumed as unknown as DurableExecutionResult;
					};
					if (standaloneNote.length > 0 && !hasActiveOperatorGuidance()) {
						return withOperatorGuidance(
							{
								note: standaloneNote,
								...(priorSuspendReason
									? { priorReason: priorSuspendReason }
									: {}),
							},
							runResume,
						);
					}
					return runResume();
				},
			});
		} catch (err) {
			if (!handedOffLease) {
				await lease.release().catch(() => {});
			}
			throw err;
		}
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
		if (!source) {
			throw new EntityNotFoundError(
				"run",
				restartOptions.runId,
				`Run not found: ${restartOptions.runId}`,
			);
		}
		if (source.probe_id !== probe.id) {
			throw new RunNotReplayableError(
				`Run ${restartOptions.runId} belongs to probe ${String(source.probe_id)}, not ${probe.id}`,
				restartOptions.runId,
			);
		}
		if (!["running", "evaluating", "aborted"].includes(String(source.status))) {
			throw new RunNotReplayableError(
				`run ${restartOptions.runId} is not interrupted; restart() is only for crash recovery`,
				restartOptions.runId,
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
				throw new CheckpointHashMismatchError(
					String(source.probe_hash),
					probeHash,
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
					alreadyLeased: true,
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
				alreadyLeased: true,
				execute: () => workflow.restart(executionId),
			});
		} finally {
			await lease.release();
		}
	}

	const defaultResolvedEmbedder = projectEmbedderOf(
		projectConfig,
		resourceOverrides?.embedder ?? stabilityOverrides?.embedder,
	);
	const runtimeEmbedder = defaultResolvedEmbedder
		? createCachedEmbedder(
				client,
				wrapEmbedderForQueue(defaultResolvedEmbedder),
				resourceOverrides?.cache ?? stabilityOverrides?.cache,
			)
		: undefined;

	return {
		journal,
		client,
		...(projectConfig ? { config: projectConfig } : {}),
		...(runtimeEmbedder ? { embedder: runtimeEmbedder } : {}),
		maxInFlightWindow,
		waitForBackpressure,
		releaseExecution: (executionId: string) =>
			workflowMemory.releaseExecution(executionId),
		compactExecutionStateIfOversized: (
			executionId: string,
			thresholdBytes?: number,
		) =>
			workflowMemory.compactExecutionStateIfOversized(
				executionId,
				thresholdBytes,
			),
		agent,
		runProbe,
		resumeProbe,
		retryProbeInPlace,
		resumeHitlProbe,
		restartProbe,
		prepareProbeWorkflow,
		abortCurrentRun: async () => {
			const runId = activeRunId;
			if (!runId) return;
			activeRunId = null;
			await journal.finishRun(runId, "aborted", {
				error: "aborted by signal",
			});
			workflowMemory.releaseExecution(runId);
		},
		close: bootstrap.close,
	};
}
