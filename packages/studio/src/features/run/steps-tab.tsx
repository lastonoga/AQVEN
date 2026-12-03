import {
	type Column,
	DataTable,
	Delta,
	Drawer,
	EmptyState,
	FieldStructure,
	GlossaryTerm,
	JsonViewer,
	KeyValue,
	StateBlock,
	StatusBadge,
	TONE_BADGE_SOFT,
	Tip,
	ToneAlert,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { useApiMode, useRunAction } from "@/lib/api";
import { fmtDateTime, fmtDuration, fmtNumber, fmtUsd } from "@/lib/format";
import { LazyJsonViewer } from "@/lib/lazy-body";
import { retryClassMeta, statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type { Attempt, Step, StepRetryTraceEntry } from "@aqven/shared";
import { ArrowRight, Braces, ChevronRight, RotateCw } from "lucide-react";
/**
 * Run Steps tab (§1.5, R2/R15/R22): StepsTable (NOT a graph — the graph
 * lives on Probe), row → StepDrawer with attempts IMMEDIATELY (R15) and
 * pretty input/output JSON (R2); attempt row → AttemptDrawer (level 2:
 * error alert + raw prompt / raw / parsed + Retry). Func steps honestly
 * show «No LLM attempts».
 * R66 (owner @52): retry-trace — WHY the chain continued: for attempt n>1
 * a card «Retry triggered by attempt n-1» with the PREVIOUS attempt's
 * status/finishReason/error; when a next attempt exists, a card with THIS
 * attempt's outcome that triggered it. Plus a clickable attempt chain.
 * R74: the persisted failure cause is VISIBLE — steps.error in the table
 * and drawer, plus the llm_retry repair chain (step.retryTrace) as
 * structured round cards; ok attempts inside a failed step explicitly say
 * «LLM call ok, schema validation failed after» (no fake contradiction).
 * R76: per-step Replay (control replay) — honest disabled + tooltip from
 * the server-projected replayDisabledReason (nested/foreach, no durable
 * state, not failed); only error/aborted runs carry the replay context.
 */
import { useState } from "react";
import { Link } from "react-router-dom";
import { LlmMessageTrace } from "./llm-message-trace";

export { LlmMessageTrace } from "./llm-message-trace";

/* ---------- R76: per-step Replay (the server guard projected) ---------- */

/** The replay context a failed run carries (run DTO resume presence =
 *  error/aborted class; the per-step reason drives the disabled state). */
export interface ReplayContext {
	runId: string;
	probeId: string;
}

function ReplayButton({
	step,
	onReplay,
	pending,
	size = "xs",
}: {
	step: Step;
	onReplay: (stepId: string) => void;
	pending: boolean;
	size?: "xs" | "sm";
}) {
	const mode = useApiMode();
	const reason = step.replayDisabledReason;
	const mockTip =
		"Mock mode — replay requires the live API (no run is relaunched in mocks).";
	const disabled = reason != null || pending || mode === "mocks";
	const tip =
		reason ?? (mode === "mocks" ? mockTip : pending ? "Replaying…" : undefined);
	const button = (
		<Button
			size={size}
			variant="outline"
			disabled={disabled}
			onClick={(e) => {
				// Table rows open the drawer on click — the action must not.
				e.stopPropagation();
				onReplay(step.id);
			}}
		>
			<RotateCw aria-hidden /> Replay
		</Button>
	);
	if (!disabled || !tip) return button;
	return (
		<Tip content={tip}>
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — a disabled button cannot receive focus itself */}
			<span tabIndex={0} className="inline-flex cursor-not-allowed">
				{button}
			</span>
		</Tip>
	);
}

/* ---------- R74: persisted failure cause + repair chain ---------- */

/** Table badges from the persisted retry trace: repair rounds grouped by
 *  class («schema repair ×N»), transport retries as raw class ×N. Unknown
 *  classes render neutral with the raw value — never dropped. */
function repairBadges(trace: StepRetryTraceEntry[] | undefined) {
	if (!trace || trace.length === 0) return null;
	const groups = new Map<string, { cls: string; repair: boolean; n: number }>();
	for (const entry of trace) {
		const key = `${entry.repair ? "repair" : "retry"}:${entry.class}`;
		const group = groups.get(key) ?? {
			cls: entry.class,
			repair: entry.repair,
			n: 0,
		};
		group.n += 1;
		groups.set(key, group);
	}
	return [...groups.entries()].map(([key, group]) => {
		const meta = retryClassMeta(group.cls);
		const tone = group.repair ? meta.tone : "neutral";
		const label = group.repair
			? `${meta.label} ×${group.n}`
			: `${group.cls} ×${group.n}`;
		return (
			<Badge
				key={key}
				variant="outline"
				className={cn("h-4 px-1.5 text-[10px]", TONE_BADGE_SOFT[tone])}
			>
				{label}
			</Badge>
		);
	});
}

/** One persisted llm_retry event as a structured card: class badge (raw
 *  value), message, validator-issue count and the recorded issue examples
 *  (path/code/message) — never text-in-a-row. */
function RetryRoundCard({ entry }: { entry: StepRetryTraceEntry }) {
	const meta = retryClassMeta(entry.class);
	const issues = entry.issuesTop ?? [];
	const title = entry.repair
		? `Repair round ${entry.round ?? "?"}`
		: `Model retry${entry.attempt != null ? ` ${entry.attempt}` : ""}${
				entry.retryBudget === "until_success"
					? " · until success"
					: entry.maxRetries != null
						? ` of ${entry.maxRetries}`
						: ""
			}`;
	return (
		<FieldStructure
			title={title}
			rows={[
				{
					key: "class",
					value: (
						<Badge
							variant="outline"
							className={cn(
								"h-4 px-1.5 font-mono text-[10px]",
								TONE_BADGE_SOFT[meta.tone],
							)}
						>
							{entry.class}
						</Badge>
					),
				},
				...(entry.message ? [{ key: "message", value: entry.message }] : []),
				...(entry.issuesCount != null
					? [
							{
								key: "validator issues",
								value:
									issues.length > 0 && issues.length < entry.issuesCount
										? `${entry.issuesCount} (${issues.length} recorded examples)`
										: String(entry.issuesCount),
							},
						]
					: []),
				{ key: "at", value: fmtDateTime(entry.at) },
			]}
			nested={issues.map((issue, i) => ({
				title: `Issue ${i + 1}`,
				rows: [
					...(issue.path
						? [{ key: "path", value: issue.path, mono: true }]
						: []),
					...(issue.code
						? [{ key: "code", value: issue.code, mono: true }]
						: []),
					...(issue.message ? [{ key: "message", value: issue.message }] : []),
				],
			}))}
		/>
	);
}

/** WHY this step failed / retried — persisted steps.error + the llm_retry
 *  chain. Ok attempts inside a failed step are explicitly reconciled: the
 *  LLM calls succeeded, the failure happened AFTER them (schema repair). */
function StepFailureTrace({ step }: { step: Step }) {
	const trace = step.retryTrace ?? [];
	const repairRounds = trace.filter((entry) => entry.repair);
	const okCalls = step.attempts.filter((a) => a.status === "ok").length;
	const failed = step.status === "error";
	return (
		<div className="space-y-2">
			{step.error && (
				<ToneAlert tone="error" title="Why this step failed">
					<span className="break-words">{step.error}</span>
				</ToneAlert>
			)}
			{failed && okCalls > 0 && (
				<ToneAlert
					tone="info"
					title="LLM calls ok — the failure happened after them"
				>
					{okCalls} of {step.attempts.length} LLM calls returned ok
					{repairRounds.length > 0
						? "; the step failed in output schema validation/repair after the calls."
						: "; the step failed after the calls (see the step error)."}
				</ToneAlert>
			)}
			{trace.length > 0 && (
				<div>
					<div className="mb-1 text-xs font-medium">
						Retry trace ({trace.length})
					</div>
					<div className="space-y-2">
						{trace.map((entry, i) => (
							<RetryRoundCard key={`${entry.at}-${i}`} entry={entry} />
						))}
					</div>
				</div>
			)}
			{failed && repairRounds.length > 0 && (
				<ToneAlert tone="error" title="Repair did not recover the step">
					{repairRounds.length} repair round
					{repairRounds.length === 1 ? " was" : "s were"} journaled; the step
					still ended in error.
				</ToneAlert>
			)}
		</div>
	);
}

export function stepRowKey(step: Step, index: number): string {
	// Loop ids repeat across separate executions; never drop or reconcile them
	// as the same React row (owner live duplicate-key rule).
	return `${step.id}#${index}`;
}

/** Compute safe nesting depth for a flat step row using parent links, guarding against cycles. */
export function computeStepDepth(
	step: Step,
	byId: ReadonlyMap<string, Step>,
): number {
	const visited = new Set<string>([step.id]);
	let depth = 0;
	let current: Step | undefined = step;
	while (current) {
		const parentId = current.parentStepId;
		if (parentId) {
			if (visited.has(parentId)) break;
			depth += 1;
			visited.add(parentId);
			current = byId.get(parentId);
			continue;
		}
		if (current.parentStepRowId) {
			depth += 1;
		}
		break;
	}
	return depth;
}

const HELPER_PARENT_SUFFIXES = [
	"-initial",
	"-finalize",
	"-result",
	"-prepare",
] as const;

function helperParentCandidate(
	stepId: string,
	stepById: ReadonlyMap<string, Step>,
): string | undefined {
	for (const suffix of HELPER_PARENT_SUFFIXES) {
		if (stepId.endsWith(suffix)) {
			const candidate = stepId.slice(0, -suffix.length);
			if (candidate.length > 0 && !stepById.has(candidate)) {
				return candidate;
			}
		}
	}
	return undefined;
}

function findRootVirtualParentId(
	step: Step,
	stepById: ReadonlyMap<string, Step>,
): string | undefined {
	const visited = new Set<string>([step.id]);
	let current: Step | undefined = step;
	while (current?.parentStepId) {
		const pid = current.parentStepId;
		if (visited.has(pid)) return undefined;
		if (!stepById.has(pid)) return pid;
		visited.add(pid);
		current = stepById.get(pid);
	}
	return undefined;
}

function collectAncestors(
	step: Step,
	stepById: ReadonlyMap<string, Step>,
	groupParentId?: string,
): Set<string> {
	const ancestors = new Set<string>([step.id]);
	if (groupParentId) ancestors.add(groupParentId);
	let current: Step | undefined = step;
	while (current?.parentStepId) {
		if (ancestors.has(current.parentStepId)) break;
		ancestors.add(current.parentStepId);
		current = stepById.get(current.parentStepId);
	}
	return ancestors;
}

type StepDisplayItem =
	| { kind: "group"; parentId: string; count: number }
	| {
			kind: "step";
			step: Step;
			index: number;
			depth: number;
			groupParentId?: string;
			showParentLabel: boolean;
			parentLabel?: string;
	  };

function buildStepDisplayItems(
	steps: Step[],
	stepById: ReadonlyMap<string, Step>,
): StepDisplayItem[] {
	const explicitVirtualParents = new Set<string>();
	const helperCounts = new Map<string, number>();

	for (const s of steps) {
		const vp = findRootVirtualParentId(s, stepById);
		if (vp) {
			explicitVirtualParents.add(vp);
		} else if (!s.parentStepId) {
			const cand = helperParentCandidate(s.id, stepById);
			if (cand) {
				helperCounts.set(cand, (helperCounts.get(cand) ?? 0) + 1);
			}
		}
	}

	const groupIds = steps.map((s) => {
		const vp = findRootVirtualParentId(s, stepById);
		if (vp) return vp;
		if (!s.parentStepId) {
			const cand = helperParentCandidate(s.id, stepById);
			if (
				cand &&
				(explicitVirtualParents.has(cand) || (helperCounts.get(cand) ?? 0) >= 2)
			) {
				return cand;
			}
		}
		return undefined;
	});

	const items: StepDisplayItem[] = [];
	let prevAncestors = new Set<string>();
	let i = 0;

	while (i < steps.length) {
		const groupId = groupIds[i];
		if (groupId) {
			let end = i + 1;
			while (end < steps.length && groupIds[end] === groupId) {
				end += 1;
			}
			const count = end - i;
			items.push({ kind: "group", parentId: groupId, count });
			prevAncestors = new Set([groupId]);
			for (let k = i; k < end; k++) {
				const step = steps[k] as Step;
				const depth = Math.max(1, computeStepDepth(step, stepById));
				const parentLabel = step.parentStepId ?? step.parentStepRowId;
				const showParentLabel = Boolean(
					parentLabel &&
						!(step.parentStepId && prevAncestors.has(step.parentStepId)),
				);
				items.push({
					kind: "step",
					step,
					index: k,
					depth,
					groupParentId: groupId,
					showParentLabel,
					parentLabel,
				});
				prevAncestors = collectAncestors(step, stepById, groupId);
			}
			i = end;
		} else {
			const step = steps[i] as Step;
			const nextStep = steps[i + 1];
			if (
				step.parentStepId &&
				nextStep &&
				nextStep.id === step.parentStepId &&
				!groupIds[i + 1]
			) {
				const parentDepth = computeStepDepth(nextStep, stepById);
				const parentAncestors = collectAncestors(nextStep, stepById);
				const nextParentLabel =
					nextStep.parentStepId ?? nextStep.parentStepRowId;
				items.push({
					kind: "step",
					step: nextStep,
					index: i + 1,
					depth: parentDepth,
					showParentLabel: Boolean(
						nextParentLabel &&
							!(
								nextStep.parentStepId &&
								prevAncestors.has(nextStep.parentStepId)
							),
					),
					parentLabel: nextParentLabel,
				});
				const childDepth = computeStepDepth(step, stepById);
				const childParentLabel = step.parentStepId ?? step.parentStepRowId;
				items.push({
					kind: "step",
					step,
					index: i,
					depth: childDepth,
					showParentLabel: Boolean(
						childParentLabel &&
							!(step.parentStepId && parentAncestors.has(step.parentStepId)),
					),
					parentLabel: childParentLabel,
				});
				prevAncestors = collectAncestors(step, stepById);
				i += 2;
				continue;
			}
			const depth = computeStepDepth(step, stepById);
			const parentLabel = step.parentStepId ?? step.parentStepRowId;
			const showParentLabel = Boolean(
				parentLabel &&
					!(step.parentStepId && prevAncestors.has(step.parentStepId)),
			);
			items.push({
				kind: "step",
				step,
				index: i,
				depth,
				showParentLabel,
				parentLabel,
			});
			prevAncestors = collectAncestors(step, stepById);
			i += 1;
		}
	}

	return items;
}

function renderStepTitleCell(item: Extract<StepDisplayItem, { kind: "step" }>) {
	const { step: s, depth, showParentLabel, parentLabel } = item;
	const showPurpose = Boolean(s.purpose && s.purpose !== s.id);
	return (
		<div
			className="min-w-36"
			style={
				depth > 0 ? { paddingLeft: `${Math.min(depth, 5) * 14}px` } : undefined
			}
		>
			<div className={cn(depth > 0 && "border-l border-border pl-2")}>
				<div className="flex flex-wrap items-center gap-1.5">
					{depth > 0 && (
						<span
							aria-hidden
							className="font-mono text-[11px] text-muted-foreground"
						>
							↳
						</span>
					)}
					<span className="font-mono text-xs font-semibold">{s.id}</span>
					{s.iteration != null && (
						<Badge
							variant="outline"
							className="h-4 px-1.5 font-mono text-[10px] text-secondary-foreground"
						>
							iter {s.iteration}
						</Badge>
					)}
				</div>
				{showParentLabel && parentLabel && (
					<div className="font-mono text-[10px] text-muted-foreground">
						parent: {parentLabel}
					</div>
				)}
				{showPurpose && (
					<div className="text-[11px] text-secondary-foreground">
						{s.purpose}
					</div>
				)}
				{/* R74: the persisted failure cause, not a silent red badge. */}
				{s.error && (
					<div className="mt-0.5 break-words text-[11px] text-error">
						{s.error}
					</div>
				)}
			</div>
		</div>
	);
}

export function StepsTable({
	steps,
	onStep,
	replay,
}: {
	steps: Step[];
	onStep: (step: Step) => void;
	/** R76: present only for error/aborted runs (the DTO replay context). */
	replay?: { onReplay: (stepId: string) => void; pending: boolean };
}) {
	const stepById = new Map<string, Step>();
	for (const s of steps) {
		if (!stepById.has(s.id)) stepById.set(s.id, s);
	}
	const displayItems = buildStepDisplayItems(steps, stepById);
	const stickyCls =
		"sticky left-0 z-[1] bg-background group-hover/row:bg-muted";

	const columns: {
		key: string;
		label: React.ReactNode;
		termKey?: string;
		num?: boolean;
		render: (s: Step) => React.ReactNode;
	}[] = [
		{
			key: "pattern",
			label: "Pattern",
			render: (s) => (
				<span className="inline-flex flex-wrap items-center gap-1">
					<span className="font-mono text-[11px] text-secondary-foreground">
						{s.pattern}
					</span>
					{s.llm && (
						<Badge
							variant="outline"
							className={cn("h-4 px-1.5 text-[10px]", TONE_BADGE_SOFT.info)}
						>
							LLM
						</Badge>
					)}
				</span>
			),
		},
		{
			key: "status",
			label: "Status",
			render: (s) => (
				<span className="inline-flex flex-wrap items-center gap-1">
					<StatusBadge domain="step" value={s.status} size="xs" />
					{repairBadges(s.retryTrace)}
				</span>
			),
		},
		{
			key: "attempts",
			label: "Attempts",
			termKey: "attempts",
			render: (s) =>
				s.attempts.length > 0 ? (
					<span className="text-xs tabular-nums">{s.attempts.length}</span>
				) : (
					<span className="text-xs text-muted-foreground">
						{s.llm ? "0" : "func"}
					</span>
				),
		},
		{
			key: "durationMs",
			label: "Duration",
			termKey: "duration",
			num: true,
			render: (s) => fmtDuration(s.durationMs),
		},
		{
			key: "costUsd",
			label: "Cost",
			termKey: "cost",
			num: true,
			render: (s) => fmtUsd(s.costUsd),
		},
		{
			key: "delta",
			label: "Δ in/out",
			termKey: "deltaInOut",
			render: (s) =>
				s.deltaInOut ? (
					<span className="inline-flex gap-2">
						<Delta
							value={s.deltaInOut.input}
							tip="items in vs previous done step"
						/>
						<Delta
							value={s.deltaInOut.output}
							tip="items out vs previous done step"
						/>
					</span>
				) : (
					<span className="text-xs text-muted-foreground">—</span>
				),
		},
		// R76: the Replay action column exists ONLY for failed runs — healthy
		// tables keep their exact column set.
		...(replay
			? [
					{
						key: "replay",
						label: "",
						render: (s: Step) => (
							<ReplayButton
								step={s}
								onReplay={replay.onReplay}
								pending={replay.pending}
							/>
						),
					},
				]
			: []),
	];
	const totalColumns = columns.length + 1;

	return (
		<div className="min-w-0">
			<div className="relative overflow-hidden rounded-lg border border-border bg-card">
				<Table className="text-[13px] [&_th]:h-8 [&_th]:text-[11px]">
					<TableHeader>
						<TableRow className="hover:bg-transparent">
							<TableHead
								className={cn(
									"text-xs font-medium text-secondary-foreground",
									stickyCls,
								)}
							>
								Step
							</TableHead>
							{columns.map((col) => (
								<TableHead
									key={col.key}
									className={cn(
										"text-xs font-medium text-secondary-foreground",
										col.num && "text-right",
									)}
								>
									{col.termKey ? (
										<GlossaryTerm termKey={col.termKey}>
											{col.label}
										</GlossaryTerm>
									) : (
										col.label
									)}
								</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{displayItems.map((item, itemIndex) => {
							if (item.kind === "group") {
								return (
									<TableRow
										key={`group:${item.parentId}#${itemIndex}`}
										data-step-group={item.parentId}
										className="bg-muted/35 hover:bg-muted/35"
									>
										<TableCell colSpan={totalColumns} className="px-2.5 py-1.5">
											<div className="flex items-center gap-2">
												<span className="font-mono text-xs font-semibold text-foreground">
													{item.parentId}
												</span>
												<Badge
													variant="outline"
													className="h-4 px-1.5 text-[10px] text-secondary-foreground"
												>
													{item.count} {item.count === 1 ? "step" : "steps"}
												</Badge>
											</div>
										</TableCell>
									</TableRow>
								);
							}
							const s = item.step;
							return (
								<TableRow
									key={stepRowKey(s, item.index)}
									className="group/row cursor-pointer"
									onClick={() => onStep(s)}
									onKeyDown={(e) => {
										if (e.key === "Enter" || e.key === " ") {
											e.preventDefault();
											onStep(s);
										}
									}}
									tabIndex={0}
									aria-label="Open details"
								>
									<TableCell
										className={cn(
											"px-2.5 py-1 align-top whitespace-normal",
											stickyCls,
										)}
									>
										{renderStepTitleCell(item)}
									</TableCell>
									{columns.map((col) => {
										const raw = col.render(s);
										const empty = raw == null || raw === "";
										return (
											<TableCell
												key={col.key}
												className={cn(
													"px-2.5 py-1 align-top whitespace-normal",
													col.num && "text-right tabular-nums",
												)}
											>
												{empty ? (
													<span className="text-muted-foreground">—</span>
												) : (
													raw
												)}
											</TableCell>
										);
									})}
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			</div>
		</div>
	);
}

/** Outcome rows of an attempt that TRIGGERED a retry (persisted data only:
 *  status / finishReason / error.code / error.message — owner @52). */
function retryCauseRows(a: Attempt) {
	return [
		{
			key: "status",
			value: <StatusBadge domain="attempt" value={a.status} size="xs" />,
		},
		{
			key: "finish reason",
			value: a.finishReason || "—",
			mono: true,
		},
		...(a.error
			? [
					{ key: "error code", value: a.error.code, mono: true },
					{ key: "error message", value: a.error.message },
				]
			: []),
	];
}

/** Format an attempt error alert title: prepend "HTTP " only for numeric status codes. */
export function formatAttemptErrorTitle(
	error: NonNullable<Attempt["error"]>,
): string {
	const prefix = /^\d+$/.test(error.code) ? `HTTP ${error.code}` : error.code;
	return `${prefix} — ${error.message}`;
}

/** Pick the latest attempt (highest launch index `n`, breaking ties by array order). */
export function pickLatestAttempt(attempts: Attempt[]): Attempt | null {
	if (attempts.length === 0) return null;
	let latest = attempts[attempts.length - 1] as Attempt;
	for (const a of attempts) {
		if (a.n > latest.n) latest = a;
	}
	return latest;
}

function AttemptMetricsGrid({ attempt }: { attempt: Attempt }) {
	return (
		<div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
			<KeyValue>
				Cost:{" "}
				<b className="text-foreground tabular-nums">
					{fmtUsd(attempt.costUsd)}
				</b>
			</KeyValue>
			<KeyValue>
				Duration:{" "}
				<b className="text-foreground tabular-nums">
					{fmtDuration(attempt.durationMs)}
				</b>
			</KeyValue>
			<KeyValue>
				Tokens in:{" "}
				<b className="text-foreground tabular-nums">
					{fmtNumber(attempt.tokensIn)}
				</b>
			</KeyValue>
			<KeyValue>
				Tokens out:{" "}
				<b className="text-foreground tabular-nums">
					{fmtNumber(attempt.tokensOut)}
				</b>
			</KeyValue>
		</div>
	);
}

function AttemptErrorBlock({ attempt }: { attempt: Attempt }) {
	if (!attempt.error) return null;
	return (
		<ToneAlert tone="error" title={formatAttemptErrorTitle(attempt.error)}>
			{attempt.error.responseBody != null && (
				<JsonViewer
					data={attempt.error.responseBody}
					title="response body"
					defaultOpen
					className="mt-2"
				/>
			)}
		</ToneAlert>
	);
}

function RawDebugPayloads({ attempt }: { attempt: Attempt }) {
	const [open, setOpen] = useState(false);
	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
			className="overflow-hidden rounded-lg border border-border bg-background"
		>
			<div className="flex items-center gap-2 bg-card px-3 py-1.5">
				<CollapsibleTrigger className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
					<ChevronRight
						aria-hidden
						className={cn(
							"size-3.5 shrink-0 text-muted-foreground transition-transform",
							open && "rotate-90",
						)}
					/>
					<Braces aria-hidden className="size-3.5 shrink-0" />
					<span className="truncate font-medium">Raw debug payloads</span>
					<span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
						prompt · raw · parsed
					</span>
				</CollapsibleTrigger>
			</div>
			<CollapsibleContent>
				<div className="space-y-2 border-t border-border p-2.5">
					<LazyJsonViewer
						data={attempt.promptJson}
						title="Raw prompt"
						defaultOpen={false}
					/>
					<LazyJsonViewer
						data={attempt.rawJson}
						title="Raw response"
						defaultOpen={false}
					/>
					<LazyJsonViewer
						data={attempt.parsedJson}
						title="Parsed output"
						defaultOpen={false}
					/>
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

function AttemptIoBlocks({
	attempt,
	openBodies = true,
	openMessages = openBodies,
	showRawDebug = false,
}: {
	attempt: Attempt;
	openBodies?: boolean;
	openMessages?: boolean;
	showRawDebug?: boolean;
}) {
	if (attempt.modelMessages != null) {
		return (
			<>
				<LlmMessageTrace
					data={attempt.modelMessages}
					output={attempt.parsedJson}
					rawOutput={attempt.rawJson}
					defaultOpen={openMessages}
				/>
				{showRawDebug && <RawDebugPayloads attempt={attempt} />}
			</>
		);
	}
	return (
		<>
			<LlmMessageTrace
				data={attempt.modelMessages}
				defaultOpen={openMessages}
			/>
			<LazyJsonViewer
				data={attempt.promptJson}
				title="Raw prompt"
				defaultOpen={openBodies}
			/>
			<LazyJsonViewer
				data={attempt.rawJson}
				title="Raw response"
				defaultOpen={openBodies}
			/>
			<LazyJsonViewer
				data={attempt.parsedJson}
				title="Parsed output"
				defaultOpen={openBodies}
			/>
		</>
	);
}

export function AttemptDetails({
	attempt,
	attempts,
	step,
	onPick,
}: {
	attempt: Attempt;
	/** The step's full attempt chain (order = launch order). */
	attempts: Attempt[];
	/** Owning step — its persisted error/retry trace explain ok attempts
	 *  inside a failed step (R74). */
	step: Step | null;
	onPick: (a: Attempt) => void;
}) {
	const mode = useApiMode();
	const idx = attempts.findIndex((a) => a.id === attempt.id);
	const prev = idx > 0 ? attempts[idx - 1] : null;
	const next = idx >= 0 && idx < attempts.length - 1 ? attempts[idx + 1] : null;
	/* A retry cause is a FAILED outcome (error/retried — tone from the enum
	   meta, data-first). Foreach batch steps have many ok attempts: they are
	   items, not retries — no causal card is invented for them. */
	const failed = (a: Attempt) => {
		const tone = statusMeta("attempt", a.status).tone;
		return tone === "error" || tone === "warning";
	};
	const prevCause = prev && failed(prev) ? prev : null;
	const nextCause = next && failed(attempt) ? next : null;
	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<StatusBadge domain="attempt" value={attempt.status} />
				<KeyValue>
					model:{" "}
					<b className="font-mono text-[11px] text-foreground">
						{attempt.model}
					</b>
				</KeyValue>
				{attempt.providerObserved && (
					<KeyValue>
						provider:{" "}
						<b className="font-mono text-[11px] text-foreground">
							{attempt.providerObserved}
						</b>
					</KeyValue>
				)}
				<KeyValue>
					finish: <b className="text-foreground">{attempt.finishReason}</b>
				</KeyValue>
			</div>
			{/* R66: the chain is visible and navigable (1 error → 2 ok). */}
			{attempts.length > 1 && (
				<div>
					<div className="mb-1 text-xs font-medium">Attempt chain</div>
					<div className="flex flex-wrap items-center gap-1">
						{attempts.map((a, i) => (
							<span key={a.id} className="inline-flex items-center gap-1">
								{i > 0 && (
									<ArrowRight
										className="size-3 text-muted-foreground"
										aria-hidden
									/>
								)}
								<Button
									size="xs"
									variant={a.id === attempt.id ? "default" : "outline"}
									aria-current={a.id === attempt.id ? "true" : undefined}
									onClick={() => onPick(a)}
								>
									#{a.n}
									<StatusBadge domain="attempt" value={a.status} size="xs" />
								</Button>
							</span>
						))}
					</div>
				</div>
			)}
			{/* R74: step-level cause — an ok attempt inside a failed step is
			    not a contradiction: the LLM call succeeded, schema repair
			    failed after it. The chain below explains the retries. */}
			{step && (step.error || step.retryTrace) && (
				<StepFailureTrace step={step} />
			)}
			{/* R66: WHY this attempt exists — the previous attempt's outcome. */}
			{prevCause && (
				<FieldStructure
					title={`Retry triggered by attempt #${prevCause.n}`}
					rows={retryCauseRows(prevCause)}
				/>
			)}
			{/* R66: WHY the chain continued — this attempt's outcome. */}
			{nextCause && (
				<FieldStructure
					title={`Next attempt (#${nextCause.n}) triggered by`}
					rows={retryCauseRows(attempt)}
				/>
			)}
			<AttemptErrorBlock attempt={attempt} />
			<AttemptMetricsGrid attempt={attempt} />
			<AttemptIoBlocks
				attempt={attempt}
				openBodies={false}
				openMessages
				showRawDebug
			/>
			<Button
				size="sm"
				variant="outline"
				disabled
				title={
					mode === "mocks"
						? "Mock mode — retry launches a real LLM call; the API is pending."
						: "Retry API pending (backend gap #14) — no attempt is relaunched."
				}
			>
				<RotateCw aria-hidden /> Retry attempt
			</Button>
		</>
	);
}

function AttemptDrawer({
	attempt,
	attempts,
	step,
	onPick,
	open,
	onOpenChange,
}: {
	attempt: Attempt | null;
	/** The step's full attempt chain (order = launch order). */
	attempts: Attempt[];
	/** Owning step — its persisted error/retry trace explain ok attempts
	 *  inside a failed step (R74). */
	step: Step | null;
	onPick: (a: Attempt) => void;
	open: boolean;
	onOpenChange: (o: boolean) => void;
}) {
	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			level={2}
			title={attempt ? `Attempt #${attempt.n}` : "Attempt"}
			description="Model message history, raw bodies and structured output"
		>
			{attempt && (
				<AttemptDetails
					key={attempt.id}
					attempt={attempt}
					attempts={attempts}
					step={step}
					onPick={onPick}
				/>
			)}
		</Drawer>
	);
}

/** Build the StepDrawer attempt table columns; includes Provider only when observed on at least one attempt. */
export function buildAttemptColumns(attempts: Attempt[]): Column<Attempt>[] {
	const hasObservedProvider = attempts.some((a) => Boolean(a.providerObserved));
	return [
		{ key: "n", label: "#", num: true },
		{
			key: "status",
			label: "Status",
			render: (a) => (
				<StatusBadge domain="attempt" value={a.status} size="xs" />
			),
		},
		{
			key: "model",
			label: "Model",
			render: (a) => <span className="font-mono text-[11px]">{a.model}</span>,
		},
		...(hasObservedProvider
			? [
					{
						key: "providerObserved",
						label: "Provider",
						render: (a: Attempt) =>
							a.providerObserved ? (
								<span className="font-mono text-[11px]">
									{a.providerObserved}
								</span>
							) : (
								<span className="text-xs text-muted-foreground">—</span>
							),
					} satisfies Column<Attempt>,
				]
			: []),
		{
			key: "costUsd",
			label: "Cost",
			termKey: "cost",
			num: true,
			render: (a) => fmtUsd(a.costUsd),
		},
		{
			key: "durationMs",
			label: "Duration",
			termKey: "duration",
			num: true,
			render: (a) => fmtDuration(a.durationMs),
		},
		{
			key: "tokens",
			label: "Tokens",
			render: (a) => (
				<span className="tabular-nums text-xs">
					{fmtNumber(a.tokensIn)}→{fmtNumber(a.tokensOut)}
				</span>
			),
		},
		{
			key: "finishReason",
			label: "Finish",
			render: (a) => (
				<Badge variant="outline" className="h-5 px-2 font-mono text-[11px]">
					{a.finishReason}
				</Badge>
			),
		},
	];
}

export function StepDetails({
	step,
	onSelectAttempt,
	replay,
}: {
	step: Step;
	onSelectAttempt: (a: Attempt) => void;
	/** R76: present only for error/aborted runs (the DTO replay context). */
	replay?: { onReplay: (stepId: string) => void; pending: boolean };
}) {
	const attemptColumns = buildAttemptColumns(step.attempts);
	const latestAttempt = pickLatestAttempt(step.attempts);
	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<StatusBadge domain="step" value={step.status} />
				<KeyValue>{step.purpose}</KeyValue>
				{replay && (
					<ReplayButton
						step={step}
						onReplay={replay.onReplay}
						pending={replay.pending}
						size="sm"
					/>
				)}
			</div>
			{/* R74: the persisted failure cause + repair chain, before the
			    evidence tables (decision-first). */}
			{(step.error || step.retryTrace) && <StepFailureTrace step={step} />}
			{/* attempts IMMEDIATELY (R15) */}
			{step.attempts.length > 0 ? (
				<div>
					<div className="mb-1.5 text-xs font-medium">
						LLM attempts ({step.attempts.length})
					</div>
					<DataTable
						columns={attemptColumns}
						rows={step.attempts}
						rowKey={(a) => a.id}
						size="sm"
						onRowClick={onSelectAttempt}
					/>
				</div>
			) : step.llm ? (
				<StateBlock
					kind="empty"
					title="No attempts yet"
					hint="The step has not made an LLM call (running or skipped)."
				/>
			) : (
				<EmptyState
					title="No LLM attempts"
					hint="This is a functional step — it runs deterministic code, not model calls."
				/>
			)}
			{latestAttempt && (
				<section
					data-latest-attempt={latestAttempt.id}
					aria-label={`Latest attempt #${latestAttempt.n}`}
					className="space-y-3 border-t border-border pt-3"
				>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex flex-wrap items-center gap-2">
							<span className="text-xs font-medium">
								Latest attempt (#{latestAttempt.n})
							</span>
							<StatusBadge
								domain="attempt"
								value={latestAttempt.status}
								size="xs"
							/>
							<KeyValue>
								model:{" "}
								<b className="font-mono text-[11px] text-foreground">
									{latestAttempt.model}
								</b>
							</KeyValue>
							{latestAttempt.providerObserved && (
								<KeyValue>
									provider:{" "}
									<b className="font-mono text-[11px] text-foreground">
										{latestAttempt.providerObserved}
									</b>
								</KeyValue>
							)}
							<KeyValue>
								finish:{" "}
								<b className="text-foreground">{latestAttempt.finishReason}</b>
							</KeyValue>
						</div>
						<Button
							size="xs"
							variant="outline"
							onClick={() => onSelectAttempt(latestAttempt)}
						>
							Open attempt #{latestAttempt.n}
						</Button>
					</div>
					<AttemptErrorBlock attempt={latestAttempt} />
					<AttemptMetricsGrid attempt={latestAttempt} />
					<AttemptIoBlocks attempt={latestAttempt} openBodies={false} />
				</section>
			)}
			<section
				aria-label="Step I/O"
				className="space-y-2 border-t border-border pt-3"
			>
				<div className="text-xs font-medium">Step I/O</div>
				<LazyJsonViewer
					data={step.inputJson}
					title="input_json"
					defaultOpen={false}
				/>
				<LazyJsonViewer
					data={step.outputJson}
					title="output_json"
					defaultOpen={false}
				/>
			</section>
		</>
	);
}

export function StepDrawer({
	step,
	open,
	onOpenChange,
	replay,
}: {
	step: Step | null;
	open: boolean;
	onOpenChange: (o: boolean) => void;
	/** R76: present only for error/aborted runs (the DTO replay context). */
	replay?: { onReplay: (stepId: string) => void; pending: boolean };
}) {
	const [attempt, setAttempt] = useState<Attempt | null>(null);
	return (
		<>
			<Drawer
				open={open}
				onOpenChange={onOpenChange}
				title={step ? `Step: ${step.id}` : "Step"}
				description="Run step data: attempts, input/output and latest model messages"
			>
				{step && (
					<StepDetails
						step={step}
						onSelectAttempt={setAttempt}
						replay={replay}
					/>
				)}
			</Drawer>
			<AttemptDrawer
				attempt={attempt}
				attempts={step?.attempts ?? []}
				step={step}
				onPick={setAttempt}
				open={attempt != null}
				onOpenChange={(o) => !o && setAttempt(null)}
			/>
		</>
	);
}

export function StepsTab({
	steps,
	replay,
}: {
	steps: Step[];
	/** R76: the run-level replay context (error/aborted runs only). */
	replay?: ReplayContext;
}) {
	const [step, setStep] = useState<Step | null>(null);
	const { pending, error, act } = useRunAction();
	const [launched, setLaunched] = useState(false);
	const replayControls = replay
		? {
				onReplay: (stepId: string) => {
					void act(replay.runId, "replay", { stepId }).then((ok) => {
						if (ok) setLaunched(true);
					});
				},
				pending,
			}
		: undefined;
	return (
		<div className="space-y-[var(--sp-4)]">
			<ToneAlert tone="info" title="LLM calls">
				Attempts are billed per call; retries are counted separately.
			</ToneAlert>
			{/* R76: replay refusal is data (the server re-checks the guard). */}
			{error && (
				<ToneAlert tone="error" title="Run control refused">
					{error.message}
				</ToneAlert>
			)}
			{launched && replay && (
				<ToneAlert tone="success" title="Replay launched">
					The recovered run appears in the probe's run list.{" "}
					<Link
						to={`/probes/${replay.probeId}`}
						className="font-medium text-accent underline-offset-3 hover:underline"
					>
						Open probe
					</Link>
				</ToneAlert>
			)}
			<StepsTable steps={steps} onStep={setStep} replay={replayControls} />
			<StepDrawer
				step={step}
				open={step != null}
				onOpenChange={(o) => !o && setStep(null)}
				replay={replayControls}
			/>
		</div>
	);
}
