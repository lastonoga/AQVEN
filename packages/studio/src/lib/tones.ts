/**
 * Enum-domain presentation maps (tone + glyph + label, never color alone)
 * and platform bucket derive-functions.
 *
 * Source of truth for the vocabularies: @aqven/db/enums (owner rule
 * 2026-11-21). Maps transferred from the approved mockup
 * docs/ui-review/mockups/index.html (DOMAINS / ariBucket / ariWord / ariTone /
 * ratioTone, read 24.11.2026); buckets per redesign-spec §2.
 * Unknown value → neutral badge with the raw value (isOneOf), never dropped.
 *
 * `icon` carries the lucide-react icon name per component-architecture §5;
 * the glyph is kept as data for parity with the mockup. Rendering lives in
 * components (StatusBadge), not here.
 */
import {
	ATTEMPT_STATUSES,
	BATCH_JOB_STATUSES,
	BATCH_STAGE_MODES,
	type BatchJobStatus,
	CHECK_STATUSES,
	CONTROLLER_ALERT_CODES,
	CONTROLLER_ALERT_SEVERITIES,
	CONTROLLER_HEALTH_STATES,
	CONTROLLER_LOG_COMPONENTS,
	CONTROLLER_LOG_LEVELS,
	GOLDEN_SET_STATUSES,
	ISSUE_KINDS,
	ITEM_STABILITY_STATES,
	LLM_ROUTE_STATES,
	METRIC_KINDS,
	METRIC_POLARITIES,
	NOTE_KINDS,
	ORCHESTRATOR_DESIRED_STATES,
	ORCHESTRATOR_JOB_KINDS,
	ORCHESTRATOR_JOB_PHASES,
	type OrchestratorJobPhase,
	PARTITION_REPORT_STATUSES,
	PIPELINE_RUN_STATUSES,
	PIPELINE_STAGE_STATUSES,
	RUN_KINDS,
	RUN_STATUSES,
	STABILITY_REPORT_STATES,
	STEP_STATUSES,
	VERDICTS,
	isOneOf,
} from "@aqven/db/enums";
import type { Tone } from "@aqven/shared";
import { GLOSSARY } from "./glossary";

export type StatusDomain =
	| "run"
	| "runKind"
	| "step"
	| "pipelineRun"
	| "pipelineStage"
	| "batchJob"
	| "batchStageMode"
	| "attempt"
	| "check"
	| "report"
	| "partition"
	| "verdict"
	| "goldenSet"
	| "note"
	| "issueKind"
	| "itemStability"
	| "orchestratorJobPhase"
	| "orchestratorJobKind"
	| "orchestratorDesiredState"
	| "controllerLogLevel"
	| "controllerLogComponent"
	| "llmRouteState"
	| "controllerHealth"
	| "controllerAlertSeverity";

export type StatusMeta = {
	tone: Tone;
	glyph: string;
	/** lucide-react icon name (component-architecture §5). */
	icon: string;
	label: string;
	/** live-dot instead of a static glyph (running/evaluating). */
	live?: boolean;
	/** outline badge variant (fresh report). */
	outline?: boolean;
	tip?: string;
};

/* Lifecycle domains — keyed by the enum lists, exhaustiveness checked by TS. */

const RUN_STATUS: Record<(typeof RUN_STATUSES)[number], StatusMeta> = {
	running: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "Running",
	},
	evaluating: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "Evaluating",
	},
	done: { tone: "success", glyph: "✓", icon: "CircleCheck", label: "Done" },
	error: { tone: "error", glyph: "×", icon: "CircleX", label: "Error" },
	aborted: { tone: "error", glyph: "×", icon: "Ban", label: "Aborted" },
	suspended: {
		tone: "warning",
		glyph: "⏸",
		icon: "PauseCircle",
		label: "Suspended",
	},
};

const RUN_KIND: Record<(typeof RUN_KINDS)[number], StatusMeta> = {
	smoke: {
		tone: "warning",
		glyph: "⚗",
		icon: "FlaskConical",
		label: "Smoke",
	},
	full: { tone: "neutral", glyph: "▦", icon: "Layers", label: "Full" },
};

const STEP_STATUS: Record<(typeof STEP_STATUSES)[number], StatusMeta> = {
	running: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "Running",
	},
	success: {
		tone: "success",
		glyph: "✓",
		icon: "CircleCheck",
		label: "Success",
	},
	error: { tone: "error", glyph: "×", icon: "CircleX", label: "Error" },
	skipped: { tone: "neutral", glyph: "–", icon: "Minus", label: "Skipped" },
	suspended: {
		tone: "warning",
		glyph: "⏸",
		icon: "PauseCircle",
		label: "Suspended",
	},
};

const PIPELINE_RUN_STATUS: Record<
	(typeof PIPELINE_RUN_STATUSES)[number],
	StatusMeta
> = {
	running: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "Running",
	},
	waiting_batch: {
		tone: "info",
		glyph: "◷",
		icon: "Layers",
		live: true,
		label: "Waiting batch",
		tip: "Awaiting asynchronous provider batch completion",
	},
	suspended: {
		tone: "warning",
		glyph: "⏸",
		icon: "PauseCircle",
		label: "Suspended (HITL)",
	},
	done: { tone: "success", glyph: "✓", icon: "CircleCheck", label: "Done" },
	error: { tone: "error", glyph: "×", icon: "CircleX", label: "Error" },
	aborted: { tone: "error", glyph: "×", icon: "Ban", label: "Aborted" },
};

const PIPELINE_STAGE_STATUS: Record<
	(typeof PIPELINE_STAGE_STATUSES)[number],
	StatusMeta
> = {
	running: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "Running",
	},
	waiting_batch: {
		tone: "info",
		glyph: "◷",
		icon: "Layers",
		live: true,
		label: "Waiting batch",
		tip: "Stage queued in asynchronous provider batch",
	},
	waiting_barrier: {
		tone: "info",
		glyph: "◷",
		icon: "Clock",
		live: true,
		label: "Waiting barrier",
		tip: "Synchronizing cohort at stage barrier until sibling items finish upstream",
	},
	suspended: {
		tone: "warning",
		glyph: "⏸",
		icon: "PauseCircle",
		label: "Suspended",
	},
	done: { tone: "success", glyph: "✓", icon: "CircleCheck", label: "Done" },
	blocked: {
		tone: "error",
		glyph: "⊘",
		icon: "Ban",
		label: "Blocked",
	},
	skipped: { tone: "neutral", glyph: "–", icon: "Minus", label: "Skipped" },
	error: { tone: "error", glyph: "×", icon: "CircleX", label: "Error" },
};

const BATCH_JOB_STATUS: Record<
	(typeof BATCH_JOB_STATUSES)[number],
	StatusMeta
> = {
	collecting: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "Collecting",
	},
	submitting: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "Submitting",
	},
	validating: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "Validating",
	},
	in_progress: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "In progress",
	},
	finalizing: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "Finalizing",
	},
	completed: {
		tone: "success",
		glyph: "✓",
		icon: "CircleCheck",
		label: "Completed",
	},
	failed: {
		tone: "error",
		glyph: "×",
		icon: "CircleX",
		label: "Failed",
	},
	expired: {
		tone: "warning",
		glyph: "!",
		icon: "TriangleAlert",
		label: "Expired",
	},
	cancelled: {
		tone: "neutral",
		glyph: "⊘",
		icon: "Ban",
		label: "Cancelled",
	},
};

const BATCH_STAGE_MODE: Record<(typeof BATCH_STAGE_MODES)[number], StatusMeta> =
	{
		batch: {
			tone: "success",
			glyph: "▦",
			icon: "Layers",
			label: "Batch",
			tip: "Eligible for asynchronous provider batch execution",
		},
		sync_tools: {
			tone: "info",
			glyph: "⚙",
			icon: "Wrench",
			label: "Sync (tools)",
			tip: "Uses interactive tool calls; automatically routed synchronously",
		},
		sync_disabled: {
			tone: "neutral",
			glyph: "–",
			icon: "Minus",
			label: "Sync (disabled)",
			tip: "Batching explicitly disabled for this route or stage",
		},
		sync_unsupported_media: {
			tone: "warning",
			glyph: "!",
			icon: "TriangleAlert",
			label: "Sync (media fallback)",
			tip: "Contains media fields unsupported by batch transport without stager; falls back to sync",
		},
		sync_no_transport: {
			tone: "warning",
			glyph: "○",
			icon: "CircleDashed",
			label: "Sync (no transport)",
			tip: "No batch transport configured or supported for this model",
		},
		non_llm_step: {
			tone: "neutral",
			glyph: "–",
			icon: "Minus",
			label: "Non-LLM step",
			tip: "Deterministic transform step (zero LLM requests)",
		},
	};

export const TERMINAL_BATCH_STATUSES: ReadonlySet<BatchJobStatus> =
	new Set<BatchJobStatus>(["completed", "failed", "expired", "cancelled"]);

export const ACTIVE_BATCH_STATUSES: ReadonlySet<BatchJobStatus> =
	new Set<BatchJobStatus>(
		BATCH_JOB_STATUSES.filter((s) => !TERMINAL_BATCH_STATUSES.has(s)),
	);

export function isActiveBatchStatus(status: string): status is BatchJobStatus {
	return (
		isOneOf(BATCH_JOB_STATUSES, status) && ACTIVE_BATCH_STATUSES.has(status)
	);
}

export const TERMINAL_ORCHESTRATOR_JOB_PHASES: ReadonlySet<OrchestratorJobPhase> =
	new Set<OrchestratorJobPhase>(["succeeded", "failed", "cancelled"]);

export const NON_TERMINAL_ORCHESTRATOR_JOB_PHASES: ReadonlySet<OrchestratorJobPhase> =
	new Set<OrchestratorJobPhase>(
		ORCHESTRATOR_JOB_PHASES.filter(
			(phase) => !TERMINAL_ORCHESTRATOR_JOB_PHASES.has(phase),
		),
	);

export function isNonTerminalOrchestratorJobPhase(
	phase: string,
): phase is OrchestratorJobPhase {
	return (
		isOneOf(ORCHESTRATOR_JOB_PHASES, phase) &&
		NON_TERMINAL_ORCHESTRATOR_JOB_PHASES.has(phase)
	);
}

export const RETRYABLE_ORCHESTRATOR_JOB_PHASES: ReadonlySet<OrchestratorJobPhase> =
	new Set<OrchestratorJobPhase>([
		"failed",
		"cancelled",
		"crash_loop_backoff",
		"network_wait",
	]);

export function isRetryableOrchestratorJobPhase(
	phase: string,
): phase is OrchestratorJobPhase {
	return (
		isOneOf(ORCHESTRATOR_JOB_PHASES, phase) &&
		RETRYABLE_ORCHESTRATOR_JOB_PHASES.has(phase)
	);
}

const ATTEMPT_STATUS: Record<(typeof ATTEMPT_STATUSES)[number], StatusMeta> = {
	running: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "Running",
	},
	ok: { tone: "success", glyph: "✓", icon: "CircleCheck", label: "OK" },
	error: { tone: "error", glyph: "×", icon: "CircleX", label: "Error" },
	retried: { tone: "warning", glyph: "↻", icon: "RotateCw", label: "Retried" },
};

const CHECK_STATUS: Record<(typeof CHECK_STATUSES)[number], StatusMeta> = {
	passed: { tone: "success", glyph: "✓", icon: "CircleCheck", label: "Passed" },
	failed: { tone: "error", glyph: "×", icon: "CircleX", label: "Failed" },
	skipped: { tone: "neutral", glyph: "–", icon: "Minus", label: "Skipped" },
};

const REPORT_STATE: Record<
	(typeof STABILITY_REPORT_STATES)[number],
	StatusMeta
> = {
	fresh: {
		tone: "success",
		glyph: "✓",
		icon: "CircleCheck",
		outline: true,
		label: "Fresh",
		tip: GLOSSARY.fresh.tip,
	},
	stale: {
		tone: "warning",
		glyph: "!",
		icon: "TriangleAlert",
		label: "Stale",
		tip: GLOSSARY.stale.tip,
	},
	not_computed: {
		tone: "neutral",
		glyph: "○",
		icon: "CircleDashed",
		label: "Not computed",
		tip: GLOSSARY.notComputed.tip,
	},
};

const PARTITION_STATUS: Record<
	(typeof PARTITION_REPORT_STATUSES)[number],
	StatusMeta
> = {
	ok: { tone: "success", glyph: "✓", icon: "CircleCheck", label: "ok" },
	not_applicable: { tone: "neutral", glyph: "–", icon: "Minus", label: "n/a" },
	measurement_error: {
		tone: "error",
		glyph: "×",
		icon: "CircleX",
		label: "measurement error",
	},
};

const VERDICT: Record<(typeof VERDICTS)[number], StatusMeta> = {
	keep: { tone: "success", glyph: "✓", icon: "Check", label: "keep" },
	drop: { tone: "neutral", glyph: "–", icon: "Minus", label: "drop" },
	fix: { tone: "warning", glyph: "!", icon: "Wrench", label: "fix" },
};

const GOLDEN_SET: Record<(typeof GOLDEN_SET_STATUSES)[number], StatusMeta> = {
	draft: { tone: "neutral", glyph: "○", icon: "Circle", label: "draft" },
	approved: {
		tone: "success",
		glyph: "✓",
		icon: "CircleCheck",
		label: "approved",
	},
};

const NOTE_KIND: Record<(typeof NOTE_KINDS)[number], StatusMeta> = {
	human: {
		tone: "info",
		glyph: "✎",
		icon: "MessageSquare",
		label: "Human note",
	},
	auto: {
		tone: "neutral",
		glyph: "⚙",
		icon: "Bot",
		label: "Auto note",
	},
};

const ISSUE_KIND: Record<(typeof ISSUE_KINDS)[number], StatusMeta> = {
	blind: {
		tone: "warning",
		glyph: "!",
		icon: "TriangleAlert",
		label: "blind spot",
	},
	flaky: {
		tone: "info",
		glyph: "↻",
		icon: "RotateCw",
		label: "flaky",
	},
};

const ITEM_STABILITY: Record<
	(typeof ITEM_STABILITY_STATES)[number],
	StatusMeta
> = {
	stable: {
		tone: "success",
		glyph: "✓",
		icon: "CircleCheck",
		label: "stable",
	},
	flaky: {
		tone: "warning",
		glyph: "!",
		icon: "TriangleAlert",
		label: "flaky",
	},
	never: {
		tone: "error",
		glyph: "×",
		icon: "CircleX",
		label: "never",
	},
};

const ORCHESTRATOR_JOB_PHASE: Record<
	(typeof ORCHESTRATOR_JOB_PHASES)[number],
	StatusMeta
> = {
	pending: {
		tone: "neutral",
		glyph: "○",
		icon: "CircleDashed",
		live: true,
		label: "Pending",
	},
	spawning: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "Spawning",
	},
	running: {
		tone: "info",
		glyph: "●",
		icon: "LoaderCircle",
		live: true,
		label: "Running",
	},
	paused: {
		tone: "warning",
		glyph: "⏸",
		icon: "PauseCircle",
		label: "Paused",
	},
	waiting_batch: {
		tone: "info",
		glyph: "◷",
		icon: "Layers",
		live: true,
		label: "Waiting batch",
	},
	waiting_children: {
		tone: "info",
		glyph: "◷",
		icon: "Layers",
		live: true,
		label: "Waiting children",
	},
	network_wait: {
		tone: "warning",
		glyph: "◷",
		icon: "WifiOff",
		live: true,
		label: "Network Wait",
		tip: "Held safely while waiting for upstream network connectivity",
	},
	crash_loop_backoff: {
		tone: "warning",
		glyph: "↻",
		icon: "RotateCw",
		live: true,
		label: "Auto-retry backoff",
		tip: "Waiting briefly before the next automatic restart attempt",
	},
	succeeded: {
		tone: "success",
		glyph: "✓",
		icon: "CircleCheck",
		label: "Succeeded",
	},
	failed: {
		tone: "error",
		glyph: "×",
		icon: "CircleX",
		label: "Failed",
	},
	cancelled: {
		tone: "neutral",
		glyph: "⊘",
		icon: "Ban",
		label: "Cancelled",
	},
};

const ORCHESTRATOR_JOB_KIND: Record<
	(typeof ORCHESTRATOR_JOB_KINDS)[number],
	StatusMeta
> = {
	probe_run: {
		tone: "info",
		glyph: "⚗",
		icon: "FlaskConical",
		label: "Probe run",
	},
	matrix_run: {
		tone: "info",
		glyph: "▦",
		icon: "Layers",
		label: "Matrix run",
	},
	pipeline_run: {
		tone: "info",
		glyph: "▦",
		icon: "Layers",
		label: "Pipeline run",
	},
	pipeline_item_stage: {
		tone: "neutral",
		glyph: "○",
		icon: "Circle",
		label: "Item stage",
	},
	hitl_resume: {
		tone: "warning",
		glyph: "⏸",
		icon: "PauseCircle",
		label: "HITL resume",
	},
	checkpoint_retry: {
		tone: "warning",
		glyph: "↻",
		icon: "RotateCw",
		label: "Checkpoint retry",
	},
	batch_sync: {
		tone: "info",
		glyph: "↻",
		icon: "Layers",
		label: "Batch Sync",
	},
};

const ORCHESTRATOR_DESIRED_STATE: Record<
	(typeof ORCHESTRATOR_DESIRED_STATES)[number],
	StatusMeta
> = {
	running: {
		tone: "info",
		glyph: "●",
		icon: "Check",
		label: "Running",
	},
	paused: {
		tone: "warning",
		glyph: "⏸",
		icon: "PauseCircle",
		label: "Paused",
	},
	cancelled: {
		tone: "neutral",
		glyph: "⊘",
		icon: "Ban",
		label: "Cancelled",
	},
};

const CONTROLLER_LOG_LEVEL: Record<
	(typeof CONTROLLER_LOG_LEVELS)[number],
	StatusMeta
> = {
	info: {
		tone: "info",
		glyph: "●",
		icon: "CircleCheck",
		label: "Info",
	},
	warn: {
		tone: "warning",
		glyph: "!",
		icon: "TriangleAlert",
		label: "Warning",
	},
	error: {
		tone: "error",
		glyph: "×",
		icon: "CircleX",
		label: "Error",
	},
	debug: {
		tone: "neutral",
		glyph: "○",
		icon: "CircleDashed",
		label: "Debug",
	},
};

const CONTROLLER_LOG_COMPONENT: Record<
	(typeof CONTROLLER_LOG_COMPONENTS)[number],
	StatusMeta
> = {
	daemon: {
		tone: "neutral",
		glyph: "⚙",
		icon: "Bot",
		label: "Daemon",
	},
	lease: {
		tone: "info",
		glyph: "✓",
		icon: "CircleCheck",
		label: "Lease",
	},
	reconciler: {
		tone: "info",
		glyph: "↻",
		icon: "RotateCw",
		label: "Reconciler",
	},
	worker: {
		tone: "info",
		glyph: "⚗",
		icon: "FlaskConical",
		label: "Worker",
	},
	batch: {
		tone: "info",
		glyph: "▦",
		icon: "Layers",
		label: "Batch",
	},
	llm_broker: {
		tone: "warning",
		glyph: "⚙",
		icon: "Wrench",
		label: "LLM broker",
	},
	definitions: {
		tone: "neutral",
		glyph: "✎",
		icon: "MessageSquare",
		label: "Definitions",
	},
	rpc: {
		tone: "neutral",
		glyph: "○",
		icon: "Circle",
		label: "RPC",
	},
};

const LLM_ROUTE_STATE: Record<(typeof LLM_ROUTE_STATES)[number], StatusMeta> = {
	active: {
		tone: "success",
		glyph: "✓",
		icon: "CircleCheck",
		label: "Active",
	},
	cooling_down: {
		tone: "warning",
		glyph: "!",
		icon: "TriangleAlert",
		live: true,
		label: "Cooling down",
	},
	circuit_open: {
		tone: "error",
		glyph: "×",
		icon: "Ban",
		live: true,
		label: "Circuit open",
	},
};

const CONTROLLER_HEALTH_STATE: Record<
	(typeof CONTROLLER_HEALTH_STATES)[number],
	StatusMeta
> = {
	healthy: {
		tone: "success",
		glyph: "✓",
		icon: "CircleCheck",
		label: "Healthy",
	},
	degraded: {
		tone: "warning",
		glyph: "!",
		icon: "TriangleAlert",
		label: "Degraded",
	},
	critical: {
		tone: "error",
		glyph: "×",
		icon: "ShieldAlert",
		label: "Critical",
	},
	stopped: {
		tone: "neutral",
		glyph: "○",
		icon: "Power",
		label: "Stopped",
	},
};

const CONTROLLER_ALERT_SEVERITY: Record<
	(typeof CONTROLLER_ALERT_SEVERITIES)[number],
	StatusMeta
> = {
	critical: {
		tone: "error",
		glyph: "×",
		icon: "ShieldAlert",
		label: "Critical",
	},
	warning: {
		tone: "warning",
		glyph: "!",
		icon: "TriangleAlert",
		label: "Warning",
	},
	info: {
		tone: "info",
		glyph: "●",
		icon: "Info",
		label: "Info",
	},
};

export const DOMAINS: Record<StatusDomain, Record<string, StatusMeta>> = {
	run: RUN_STATUS,
	runKind: RUN_KIND,
	step: STEP_STATUS,
	pipelineRun: PIPELINE_RUN_STATUS,
	pipelineStage: PIPELINE_STAGE_STATUS,
	batchJob: BATCH_JOB_STATUS,
	batchStageMode: BATCH_STAGE_MODE,
	attempt: ATTEMPT_STATUS,
	check: CHECK_STATUS,
	report: REPORT_STATE,
	partition: PARTITION_STATUS,
	verdict: VERDICT,
	goldenSet: GOLDEN_SET,
	note: NOTE_KIND,
	issueKind: ISSUE_KIND,
	itemStability: ITEM_STABILITY,
	orchestratorJobPhase: ORCHESTRATOR_JOB_PHASE,
	orchestratorJobKind: ORCHESTRATOR_JOB_KIND,
	orchestratorDesiredState: ORCHESTRATOR_DESIRED_STATE,
	controllerLogLevel: CONTROLLER_LOG_LEVEL,
	controllerLogComponent: CONTROLLER_LOG_COMPONENT,
	llmRouteState: LLM_ROUTE_STATE,
	controllerHealth: CONTROLLER_HEALTH_STATE,
	controllerAlertSeverity: CONTROLLER_ALERT_SEVERITY,
};

/** Enum list per domain — the guard source for unknown values. */
export const DOMAIN_ENUMS: Record<StatusDomain, readonly string[]> = {
	run: RUN_STATUSES,
	runKind: RUN_KINDS,
	step: STEP_STATUSES,
	pipelineRun: PIPELINE_RUN_STATUSES,
	pipelineStage: PIPELINE_STAGE_STATUSES,
	batchJob: BATCH_JOB_STATUSES,
	batchStageMode: BATCH_STAGE_MODES,
	attempt: ATTEMPT_STATUSES,
	check: CHECK_STATUSES,
	report: STABILITY_REPORT_STATES,
	partition: PARTITION_REPORT_STATUSES,
	verdict: VERDICTS,
	goldenSet: GOLDEN_SET_STATUSES,
	note: NOTE_KINDS,
	issueKind: ISSUE_KINDS,
	itemStability: ITEM_STABILITY_STATES,
	orchestratorJobPhase: ORCHESTRATOR_JOB_PHASES,
	orchestratorJobKind: ORCHESTRATOR_JOB_KINDS,
	orchestratorDesiredState: ORCHESTRATOR_DESIRED_STATES,
	controllerLogLevel: CONTROLLER_LOG_LEVELS,
	controllerLogComponent: CONTROLLER_LOG_COMPONENTS,
	llmRouteState: LLM_ROUTE_STATES,
	controllerHealth: CONTROLLER_HEALTH_STATES,
	controllerAlertSeverity: CONTROLLER_ALERT_SEVERITIES,
};

/**
 * Resolve presentation for a domain value. Unknown → neutral + raw value
 * + explanatory tip (never silently dropped).
 */
export function statusMeta(domain: StatusDomain, value: string): StatusMeta {
	const list = DOMAIN_ENUMS[domain];
	if (isOneOf(list, value)) {
		const meta = DOMAINS[domain][value];
		if (meta) return meta;
	}
	return {
		tone: "neutral",
		glyph: "?",
		icon: "CircleHelp",
		label: value,
		tip: `Unknown value in domain ${domain}`,
	};
}

export function controllerHealthMeta(value: string): StatusMeta {
	return statusMeta("controllerHealth", value);
}

export function controllerHealthTone(value: string | null | undefined): Tone {
	if (!value) return "neutral";
	return statusMeta("controllerHealth", value).tone;
}

export function controllerAlertSeverityMeta(value: string): StatusMeta {
	return statusMeta("controllerAlertSeverity", value);
}

export function controllerAlertSeverityTone(
	value: string | null | undefined,
): Tone {
	if (!value) return "neutral";
	return statusMeta("controllerAlertSeverity", value).tone;
}

const CONTROLLER_ALERT_CODE_MAP: Record<
	(typeof CONTROLLER_ALERT_CODES)[number],
	{ label: string; tone: Tone }
> = {
	waiting_batch_deadlock: {
		label: "Batch queue stalled",
		tone: "error",
	},
	batch_stuck_submitting: {
		label: "Batch submission stalled",
		tone: "error",
	},
	batch_collecting_starved: {
		label: "Batch queue delayed",
		tone: "warning",
	},
	campaign_parked_batch_failure: {
		label: "Batch failed",
		tone: "error",
	},
	batch_expired_unsettled: {
		label: "Batch past deadline",
		tone: "warning",
	},
	batch_poll_stale: {
		label: "Batch check overdue",
		tone: "warning",
	},
	worker_progress_stalled: {
		label: "Task progress stalled",
		tone: "error",
	},
	job_spawn_stalled: {
		label: "Task startup delayed",
		tone: "warning",
	},
	job_crash_loop_backoff: {
		label: "Auto-retry backoff",
		tone: "warning",
	},
	network_outage_hold: {
		label: "Waiting for network",
		tone: "warning",
	},
	pipeline_job_status_divergence: {
		label: "Run status out of sync",
		tone: "error",
	},
	waiting_barrier_deadlock: {
		label: "Stage sync barrier stalled",
		tone: "error",
	},
	llm_route_circuit_open: {
		label: "Model paused after errors",
		tone: "error",
	},
	llm_route_rate_limited: {
		label: "Model rate-limited",
		tone: "warning",
	},
	controller_stopped_with_active_work: {
		label: "Background runner stopped",
		tone: "error",
	},
};

export function controllerAlertCodeMeta(value: string): {
	label: string;
	tone: Tone;
	known: boolean;
} {
	if (isOneOf(CONTROLLER_ALERT_CODES, value)) {
		return { ...CONTROLLER_ALERT_CODE_MAP[value], known: true };
	}
	return { label: value, tone: "neutral", known: false };
}

/* ---------- llm_retry class presentation (R74) ---------- */

/** Presentation labels for persisted llm_retry classes. Vocabulary source:
 *  ErrorClass in @aqven/core/errors.ts (type-only there; studio has no
 *  core dependency). The repairable classes (patterns/inference.ts repair
 *  loop) get a human label + warning tone; every other or unknown value
 *  renders as a neutral badge with the RAW value (owner rule 2026-11-21),
 *  never dropped. The persisted entry.repair flag — not this map — decides
 *  whether an event is a repair round. */
const REPAIR_CLASS_LABEL: Record<string, string> = {
	schema_validation: "schema repair",
	parse: "parse repair",
};

export function retryClassMeta(value: string): { label: string; tone: Tone } {
	const label = REPAIR_CLASS_LABEL[value];
	return label ? { label, tone: "warning" } : { label: value, tone: "neutral" };
}

/* ---------- Metric kind & polarity presentation ---------- */

const METRIC_KIND_MAP: Record<
	(typeof METRIC_KINDS)[number],
	{ label: string; tone: Tone }
> = {
	scalar: { label: "scalar", tone: "neutral" },
	ratio: { label: "ratio", tone: "neutral" },
	distribution: { label: "distribution", tone: "neutral" },
	funnel: { label: "funnel", tone: "neutral" },
	stats: { label: "stats", tone: "neutral" },
};

export function metricKindMeta(value: string): {
	label: string;
	tone: Tone;
	known: boolean;
} {
	if (isOneOf(METRIC_KINDS, value)) {
		return { ...METRIC_KIND_MAP[value], known: true };
	}
	return { label: value, tone: "neutral", known: false };
}

const METRIC_POLARITY_MAP: Record<
	(typeof METRIC_POLARITIES)[number],
	{ label: string; shortLabel: string; tone: Tone }
> = {
	higher: {
		label: "↑ higher is better",
		shortLabel: "↑ higher",
		tone: "neutral",
	},
	lower: {
		label: "↓ lower is better",
		shortLabel: "↓ lower",
		tone: "neutral",
	},
	neutral: {
		label: "neutral",
		shortLabel: "neutral",
		tone: "neutral",
	},
};

export function metricPolarityMeta(value: string): {
	label: string;
	shortLabel: string;
	tone: Tone;
	known: boolean;
} {
	if (isOneOf(METRIC_POLARITIES, value)) {
		return { ...METRIC_POLARITY_MAP[value], known: true };
	}
	return { label: value, shortLabel: value, tone: "neutral", known: false };
}

/* ---------- platform buckets (redesign-spec §2, mockup as-is) ---------- */

/** Heatmap bucket index b0…b6: <0, <0.3, <0.65, <0.8, <0.9, <0.95, ≥0.95. */
export function ariBucket(v: number): 0 | 1 | 2 | 3 | 4 | 5 | 6 {
	if (v < 0) return 0;
	if (v < 0.3) return 1;
	if (v < 0.65) return 2;
	if (v < 0.8) return 3;
	if (v < 0.9) return 4;
	if (v < 0.95) return 5;
	return 6;
}

export function ariWord(v: number): string {
	if (v < 0) return "worse than random";
	if (v < 0.3) return "as random";
	if (v < 0.65) return "weak";
	if (v < 0.9) return "moderate";
	if (v < 0.95) return "near-identical";
	return "identical";
}

export function ariTone(v: number): Tone {
	if (v < 0.65) return "error";
	if (v < 0.9) return "warning";
	return "success";
}

export function ratioTone(r: number, threshold?: number): Tone {
	if (threshold !== undefined && Number.isFinite(threshold)) {
		if (r >= threshold) return "success";
		if (r >= threshold * 0.85) return "warning";
		return "error";
	}
	if (r >= 0.95) return "success";
	if (r >= 0.8) return "warning";
	return "error";
}

/** AriMeter axis: fill from the zero (chance) line, left for negative ARI. */
export const ARI_METER_RANGE = { lo: -0.2, hi: 1 } as const;

/** Heatmap legend words per bucket (legend in words, R10/G8). */
export const ARI_BUCKET_LEGEND: {
	bucket: number;
	upTo: number | null;
	word: string;
}[] = [
	{ bucket: 0, upTo: 0, word: "worse than random" },
	{ bucket: 1, upTo: 0.3, word: "as random" },
	{ bucket: 2, upTo: 0.65, word: "weak" },
	{ bucket: 3, upTo: 0.8, word: "moderate" },
	{ bucket: 4, upTo: 0.9, word: "moderate" },
	{ bucket: 5, upTo: 0.95, word: "near-identical" },
	{ bucket: 6, upTo: null, word: "identical" },
];
