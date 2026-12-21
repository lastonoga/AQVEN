import {
	Card,
	FilterChips,
	JsonViewer,
	SearchInput,
	StateBlock,
	StatusBadge,
	StructuredValueCell,
	TONE_BADGE_SOFT,
	Tip,
	ToneAlert,
	Toolbar,
	ToolbarSpacer,
	isStructuredFieldValue,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fmtCountNoun, fmtDateTime } from "@/lib/format";
import { statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type {
	HitlResumeRequest,
	HitlResumeResult,
	PipelineHitlGroup,
	PipelineItemRow,
	RunSuspensionView,
} from "@aqven/shared";
import {
	ArrowRight,
	Bell,
	CheckCircle2,
	ExternalLink,
	LoaderCircle,
	MessageSquarePlus,
	Play,
	X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";

/** True when a VoltAgent suspension checkpoint is an internal async batch barrier (`waiting_batch`), NOT a human-in-the-loop pause. */
export function isWaitingBatchSuspension(
	suspension: { reasonCode?: string | null } | null | undefined,
): boolean {
	return suspension?.reasonCode === "waiting_batch";
}

/** True when a VoltAgent suspension checkpoint is an internal automatic stage barrier (`waiting_barrier`), NOT a human-in-the-loop pause. */
export function isWaitingBarrierSuspension(
	suspension: { reasonCode?: string | null } | null | undefined,
): boolean {
	return suspension?.reasonCode === "waiting_barrier";
}

/** True when a run or pipeline item row is parked on an async provider batch rather than awaiting a human decision. */
export function isRunWaitingOnBatch(run: {
	status: string;
	currentStageStatus?: string | null;
	suspension?: { reasonCode?: string | null } | null;
}): boolean {
	if (run.currentStageStatus === "waiting_batch") return true;
	return run.status === "suspended" && isWaitingBatchSuspension(run.suspension);
}

/** True when a run or pipeline item row is parked at an automatic stage barrier waiting for sibling items to catch up. */
export function isRunWaitingOnBarrier(run: {
	status: string;
	currentStageStatus?: string | null;
	suspension?: { reasonCode?: string | null } | null;
}): boolean {
	if (run.currentStageStatus === "waiting_barrier") return true;
	return (
		run.status === "suspended" && isWaitingBarrierSuspension(run.suspension)
	);
}

/** Derives the honest StatusBadge `(domain, value)` pair so internal `waiting_batch` / `waiting_barrier` checkpoints render honestly instead of HITL `Suspended`. */
export function resolveRunBadgeTarget(run: {
	status: string;
	currentStageStatus?: string | null;
	suspension?: { reasonCode?: string | null } | null;
}): { domain: "run" | "pipelineStage"; value: string } {
	if (isRunWaitingOnBatch(run)) {
		return { domain: "pipelineStage", value: "waiting_batch" };
	}
	if (isRunWaitingOnBarrier(run)) {
		return { domain: "pipelineStage", value: "waiting_barrier" };
	}
	return { domain: "run", value: run.status };
}

/** Internal plumbing keys hidden from the human-facing Key Facts strip (still accessible in Raw JSON). */
const INTERNAL_SUSPEND_KEYS = new Set([
	"childExecutionId",
	"childWorkflowId",
	"stageId",
	"stepId",
	"reasonCode",
	"availableActions",
	"rationale",
	"reason",
	"notes",
	"objectId",
	"name",
	"objectName",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isHttpUrl(v: string): boolean {
	return /^https?:\/\/\S+$/i.test(v.trim());
}

export const RETRY_WITH_NOTE_ACTION = "retry_with_note";
export const RETRY_WITH_NOTE_HINT =
	"Enter instructions for the agent, then click Continue with comment…";

/** Convert snake_case / kebab-case action identifiers into readable button labels. */
export function humanizeHitlAction(action: string): string {
	if (action.trim().toLowerCase() === RETRY_WITH_NOTE_ACTION) {
		return "Continue with comment";
	}
	const cleaned = action.replace(/[_-]+/g, " ").trim();
	if (!cleaned) return action;
	return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/**
 * Pure decision helper for `HitlDecisionCard` action submission:
 * - `"retry_with_note"` with blank note opens/focuses the comment box without submitting.
 * - Any other action (or `"retry_with_note"` with non-empty note) submits immediately.
 */
export function resolveHitlActionSubmission(
	action: string,
	rawNote: string,
):
	| { kind: "prompt_for_note" }
	| { kind: "submit"; action: string; note: string | undefined } {
	const trimmed = rawNote.trim();
	if (action === RETRY_WITH_NOTE_ACTION && trimmed.length === 0) {
		return { kind: "prompt_for_note" };
	}
	return {
		kind: "submit",
		action,
		note: trimmed.length > 0 ? trimmed : undefined,
	};
}

export function shouldSubmitRetryWithNoteOnKey(input: {
	key: string;
	isComposing?: boolean;
	hasRetryWithNote: boolean;
	rawNote: string;
	disabled: boolean;
	submittingAction: string | null;
}): boolean {
	return (
		input.key === "Enter" &&
		!input.isComposing &&
		input.hasRetryWithNote &&
		input.rawNote.trim().length > 0 &&
		!input.disabled &&
		input.submittingAction === null
	);
}

export function buildSingleRunHitlResumeBody(
	action: string,
	note?: string,
): HitlResumeRequest {
	const trimmed = note?.trim();
	return {
		action,
		resumeData: {
			action,
			...(trimmed && trimmed.length > 0 ? { note: trimmed } : {}),
		},
	};
}

/** Humanize camelCase / snake_case context keys for compact fact tiles. */
function humanizeFactKey(key: string): string {
	const spaced = key
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.trim();
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * Strip redundant `[reason_code] Label (url): ` prefix from a suspension reason
 * when those exact attributes are already rendered as structured header badges.
 */
export function cleanHitlReason(reason: string): string {
	const trimmed = reason.trim();
	// Matches `[some_code] Anything (including http://...): Actual message` (colon followed by whitespace)
	const bracketMatch =
		/^\[[a-z0-9_.-]+\]\s*(?:(?!:\s).){2,160}:\s+(.+)$/is.exec(trimmed);
	if (bracketMatch?.[1]) {
		return bracketMatch[1].trim();
	}
	const codeOnly = /^\[[a-z0-9_.-]+\]\s*(.+)$/is.exec(trimmed);
	if (codeOnly?.[1]) {
		return codeOnly[1].trim();
	}
	return trimmed;
}

function isDismissiveAction(action: string): boolean {
	const lower = action.toLowerCase();
	return (
		lower.includes("skip") ||
		lower.includes("block") ||
		lower.includes("abort") ||
		lower.includes("reject") ||
		lower.includes("cancel")
	);
}

export interface ExtractedSuspendFacts {
	scalarFacts: Array<{ key: string; label: string; value: unknown }>;
	structuredFacts: Array<{ key: string; label: string; value: unknown }>;
	notes: string | null;
	rationale: string | null;
}

export function extractSuspendFacts(
	suspendData: unknown,
): ExtractedSuspendFacts {
	if (!isPlainObject(suspendData)) {
		return {
			scalarFacts: [],
			structuredFacts: [],
			notes: null,
			rationale: null,
		};
	}

	const notes =
		typeof suspendData.notes === "string" && suspendData.notes.trim().length > 0
			? suspendData.notes.trim()
			: null;
	const rationale =
		typeof suspendData.rationale === "string" &&
		suspendData.rationale.trim().length > 0
			? suspendData.rationale.trim()
			: null;

	const scalarFacts: Array<{ key: string; label: string; value: unknown }> = [];
	const structuredFacts: Array<{ key: string; label: string; value: unknown }> =
		[];

	for (const [key, val] of Object.entries(suspendData)) {
		if (INTERNAL_SUSPEND_KEYS.has(key)) continue;
		if (val === null || val === undefined || val === "") continue;
		if (Array.isArray(val) && val.length === 0) continue;

		const label = humanizeFactKey(key);
		if (isStructuredFieldValue(val)) {
			structuredFacts.push({ key, label, value: val });
		} else {
			scalarFacts.push({ key, label, value: val });
		}
	}

	return { scalarFacts, structuredFacts, notes, rationale };
}

export interface HitlCardDraft {
	noteOpen: boolean;
	note: string;
	notePrompted?: boolean;
}

const EMPTY_HITL_DRAFT: HitlCardDraft = {
	noteOpen: false,
	note: "",
	notePrompted: false,
};

export function hitlItemGroupIdentity(item: PipelineItemRow): {
	stageId: string;
	reasonCode: string;
	groupKey: string;
} {
	const stageId = item.suspension?.stageId ?? item.currentStageId ?? "unknown";
	const reasonCode = item.suspension?.reasonCode ?? "suspended";
	return { stageId, reasonCode, groupKey: `${stageId}::${reasonCode}` };
}

export function computeDisplayedBatchGroupItemKeys(
	displayedItems: readonly PipelineItemRow[],
	group: Pick<PipelineHitlGroup, "stageId" | "reasonCode">,
): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of displayedItems) {
		const id = hitlItemGroupIdentity(item);
		if (id.stageId === group.stageId && id.reasonCode === group.reasonCode) {
			if (!seen.has(item.itemKey)) {
				seen.add(item.itemKey);
				out.push(item.itemKey);
			}
		}
	}
	return out;
}

export function buildGroupHitlResumeRequest(
	group: Pick<PipelineHitlGroup, "stageId" | "reasonCode">,
	action: string,
	displayedGroupItemKeys: readonly string[],
): HitlResumeRequest {
	return {
		stageId: group.stageId,
		reasonCode: group.reasonCode,
		action,
		...(displayedGroupItemKeys.length > 0
			? { itemKeys: [...displayedGroupItemKeys] }
			: {}),
	};
}

export function reconcilePinnedSuspendedItems(
	suspendedItems: readonly PipelineItemRow[],
	pinnedRunIds: readonly string[] | null,
	isInteracting: boolean,
): {
	visibleItems: PipelineItemRow[];
	deferredItems: PipelineItemRow[];
	nextPinnedRunIds: string[];
} {
	if (!isInteracting || !pinnedRunIds || pinnedRunIds.length === 0) {
		return {
			visibleItems: [...suspendedItems],
			deferredItems: [],
			nextPinnedRunIds: suspendedItems.map((i) => i.runId),
		};
	}

	const byRunId = new Map<string, PipelineItemRow>();
	for (const item of suspendedItems) {
		byRunId.set(item.runId, item);
	}
	const pinnedSet = new Set(pinnedRunIds);
	const visibleItems: PipelineItemRow[] = [];
	for (const runId of pinnedRunIds) {
		const found = byRunId.get(runId);
		if (found) {
			visibleItems.push(found);
		}
	}
	const deferredItems = suspendedItems.filter(
		(item) => !pinnedSet.has(item.runId),
	);

	if (visibleItems.length === 0 && deferredItems.length > 0) {
		return {
			visibleItems: deferredItems,
			deferredItems: [],
			nextPinnedRunIds: deferredItems.map((i) => i.runId),
		};
	}

	return {
		visibleItems,
		deferredItems,
		nextPinnedRunIds: visibleItems.map((i) => i.runId),
	};
}

export function HitlDecisionCard({
	title,
	runId,
	shortRunId,
	showRunLink = false,
	suspension,
	highlighted = false,
	disabled = false,
	defaultNoteOpen = false,
	draft,
	onDraftChange,
	onSubmittingChange,
	onDecide,
}: {
	title: string;
	runId: string;
	shortRunId: string;
	showRunLink?: boolean;
	suspension: RunSuspensionView;
	highlighted?: boolean;
	disabled?: boolean;
	defaultNoteOpen?: boolean;
	draft?: HitlCardDraft;
	onDraftChange?: (next: HitlCardDraft) => void;
	onSubmittingChange?: (submitting: boolean) => void;
	onDecide: (action: string, note?: string) => Promise<unknown>;
}) {
	const [localDraft, setLocalDraft] = useState<HitlCardDraft>({
		noteOpen: defaultNoteOpen,
		note: "",
		notePrompted: false,
	});
	const activeDraft = draft ?? localDraft;
	const updateDraft = (next: HitlCardDraft) => {
		if (onDraftChange) {
			onDraftChange(next);
		} else {
			setLocalDraft(next);
		}
	};
	const { noteOpen, note } = activeDraft;
	const notePrompted = activeDraft.notePrompted ?? false;
	const [submittingAction, setSubmittingAction] = useState<string | null>(null);
	const noteInputRef = useRef<HTMLInputElement>(null);

	const actions =
		suspension.availableActions && suspension.availableActions.length > 0
			? suspension.availableActions
			: ["continue", "skip_item"];
	const hasRetryWithNote = actions.includes(RETRY_WITH_NOTE_ACTION);

	const facts = useMemo(
		() => extractSuspendFacts(suspension.suspendData),
		[suspension.suspendData],
	);

	const primaryReason =
		facts.rationale ??
		cleanHitlReason(
			suspension.reason ?? "Workflow paused awaiting human decision.",
		);

	const stageLabel = suspension.stageId ?? suspension.stepId ?? null;
	const primaryConstructiveIdx = actions.findIndex(
		(a) => !isDismissiveAction(a),
	);

	const handleAction = async (act: string) => {
		const intent = resolveHitlActionSubmission(act, note);
		if (intent.kind === "prompt_for_note") {
			updateDraft({ noteOpen: true, note, notePrompted: true });
			queueMicrotask(() => {
				noteInputRef.current?.focus();
			});
			return;
		}
		setSubmittingAction(intent.action);
		onSubmittingChange?.(true);
		try {
			await onDecide(intent.action, intent.note);
			updateDraft(EMPTY_HITL_DRAFT);
		} finally {
			setSubmittingAction(null);
			onSubmittingChange?.(false);
		}
	};

	return (
		<Card
			className={cn(
				"gap-3.5 border-border bg-card p-4 transition-colors",
				highlighted && "border-warning/70 ring-1 ring-warning/30",
			)}
		>
			{/* 1. Header: item identity + stage & reason badges + timestamp */}
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0 space-y-1">
					<div className="flex flex-wrap items-center gap-2">
						<span className="text-sm font-semibold text-foreground">
							{title}
						</span>
						{showRunLink && (
							<Link
								to={`/runs/${encodeURIComponent(runId)}?tab=hitl`}
								className="inline-flex items-center gap-1 rounded border border-border bg-secondary/50 px-1.5 py-0.5 font-mono text-[11px] text-accent hover:border-accent/50 hover:underline"
							>
								run {shortRunId}
								<ArrowRight className="size-2.5" aria-hidden />
							</Link>
						)}
					</div>
					<div className="flex flex-wrap items-center gap-1.5">
						<StatusBadge domain="run" value="suspended" soft />
						{stageLabel && (
							<Badge
								variant="outline"
								className={cn(
									"h-5 px-2 font-mono text-[11px]",
									TONE_BADGE_SOFT.neutral,
								)}
							>
								stage: {stageLabel}
							</Badge>
						)}
						{suspension.reasonCode && (
							<Badge
								variant="outline"
								className={cn(
									"h-5 px-2 font-mono text-[11px]",
									TONE_BADGE_SOFT.warning,
								)}
							>
								{suspension.reasonCode}
							</Badge>
						)}
					</div>
				</div>
				{suspension.suspendedAt &&
					suspension.suspendedAt !== new Date(0).toISOString() && (
						<span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
							{fmtDateTime(suspension.suspendedAt)}
						</span>
					)}
			</div>

			{/* 2. Key Facts Strip (generic scalar & structured fields from suspendData) */}
			{(facts.scalarFacts.length > 0 || facts.structuredFacts.length > 0) && (
				<div className="space-y-2 rounded-md border border-border/70 bg-secondary/20 p-2.5">
					{facts.scalarFacts.length > 0 && (
						<div className="flex flex-wrap gap-2">
							{facts.scalarFacts.map(({ key, label, value }) => {
								const strVal = Array.isArray(value)
									? value.map(String).join(", ")
									: String(value);
								const url = typeof value === "string" && isHttpUrl(value);
								return (
									<div
										key={key}
										className="inline-flex max-w-full items-center gap-1.5 rounded border border-border/80 bg-background/60 px-2 py-1 text-xs"
									>
										<span className="text-[11px] text-muted-foreground">
											{label}:
										</span>
										{url ? (
											<a
												href={strVal}
												target="_blank"
												rel="noopener noreferrer"
												className="inline-flex max-w-[34ch] items-center gap-1 truncate font-mono text-[11px] text-accent hover:underline"
											>
												<span className="truncate">{strVal}</span>
												<ExternalLink
													className="size-2.5 shrink-0"
													aria-hidden
												/>
											</a>
										) : (
											<span className="max-w-[36ch] truncate font-mono text-[11px] font-medium text-foreground tabular-nums">
												{strVal}
											</span>
										)}
									</div>
								);
							})}
						</div>
					)}

					{facts.structuredFacts.map(({ key, label, value }) => (
						<div
							key={key}
							className="flex flex-wrap items-baseline gap-2 border-t border-border/50 pt-2 first:border-t-0 first:pt-0"
						>
							<span className="text-[11px] font-medium text-muted-foreground">
								{label}:
							</span>
							<StructuredValueCell value={value} />
						</div>
					))}
				</div>
			)}

			{/* 3. Explanation + Secondary Notes */}
			<div className="space-y-2">
				<p className="text-[13px] leading-relaxed text-foreground break-words">
					{primaryReason}
				</p>
				{facts.notes && facts.notes !== primaryReason && (
					<div className="rounded-r-md border-l-2 border-input bg-secondary/25 px-3 py-2 text-xs leading-relaxed text-secondary-foreground break-words">
						{facts.notes}
					</div>
				)}
			</div>

			{/* 4. Optional / guided on-demand note input */}
			{noteOpen && (
				<div className="space-y-1.5">
					<div className="flex items-center gap-2">
						<Input
							ref={noteInputRef}
							autoFocus
							value={note}
							onChange={(e) => {
								const nextVal = e.target.value;
								updateDraft({
									noteOpen: true,
									note: nextVal,
									notePrompted:
										nextVal.trim().length > 0 ? false : notePrompted,
								});
							}}
							onKeyDown={(e) => {
								if (
									shouldSubmitRetryWithNoteOnKey({
										key: e.key,
										isComposing: e.nativeEvent.isComposing,
										hasRetryWithNote,
										rawNote: note,
										disabled,
										submittingAction,
									})
								) {
									e.preventDefault();
									void handleAction(RETRY_WITH_NOTE_ACTION);
								}
							}}
							placeholder={
								hasRetryWithNote || notePrompted
									? RETRY_WITH_NOTE_HINT
									: "Optional decision rationale / note…"
							}
							className="h-7 flex-1 text-xs"
						/>
						<Button
							size="xs"
							variant="ghost"
							onClick={() => updateDraft(EMPTY_HITL_DRAFT)}
							aria-label="Close note"
						>
							<X className="size-3.5" aria-hidden />
						</Button>
					</div>
					{notePrompted && note.trim().length === 0 && (
						<p className="text-[11px] text-warning">{RETRY_WITH_NOTE_HINT}</p>
					)}
				</div>
			)}

			{/* 5. Ergonomic Action Footer + Raw Payload Disclosure */}
			<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
				<div className="flex flex-wrap items-center gap-2">
					{actions.map((act, idx) => {
						const isPrimary = idx === primaryConstructiveIdx;
						const dismissive = isDismissiveAction(act);
						const busy = submittingAction === act;
						return (
							<Tip key={act} content={`Action token: ${act}`}>
								<Button
									size="xs"
									variant={
										isPrimary ? "default" : dismissive ? "outline" : "secondary"
									}
									disabled={disabled || submittingAction !== null}
									onClick={() => {
										void handleAction(act);
									}}
								>
									{busy ? (
										<LoaderCircle className="size-3 animate-spin" aria-hidden />
									) : (
										<Play className="size-3" aria-hidden />
									)}
									{humanizeHitlAction(act)}
								</Button>
							</Tip>
						);
					})}

					{!noteOpen && (
						<Button
							size="xs"
							variant="ghost"
							className="text-muted-foreground hover:text-foreground"
							disabled={disabled || submittingAction !== null}
							onClick={() =>
								updateDraft({ noteOpen: true, note, notePrompted })
							}
						>
							<MessageSquarePlus className="size-3" aria-hidden />
							Add note
						</Button>
					)}
				</div>
			</div>

			{suspension.suspendData !== undefined && (
				<JsonViewer
					title="Raw suspension payload"
					data={suspension.suspendData}
					defaultOpen={false}
				/>
			)}
		</Card>
	);
}

/**
 * Dedicated tab workbench for multi-item pipeline HITL reviews (`1..N` items):
 * - Filterable by `stageId · reasonCode` group and searchable by item/reason.
 * - Offers a compact optional batch-action bar when `>= 2` items share a group,
 *   while displaying every suspended item as its own structured `HitlDecisionCard`.
 */
export function HitlReviewWorkbench({
	pipelineRunId,
	items,
	hitlGroups,
	highlightedItemKey,
	disabled = false,
	error,
	onResumeCampaign,
	onResumeSingleRun,
	onReload,
}: {
	pipelineRunId: string;
	items: readonly PipelineItemRow[];
	hitlGroups: readonly PipelineHitlGroup[];
	highlightedItemKey?: string | null;
	disabled?: boolean;
	error?: Error | null;
	onResumeCampaign: (
		pipelineRunId: string,
		body: HitlResumeRequest,
	) => Promise<HitlResumeResult | null>;
	onResumeSingleRun: (
		runId: string,
		body: HitlResumeRequest,
	) => Promise<HitlResumeResult | null>;
	onReload: () => void;
}) {
	const [selectedGroupKey, setSelectedGroupKey] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const [batchBusyAction, setBatchBusyAction] = useState<string | null>(null);
	const [cardsFocused, setCardsFocused] = useState(false);
	const [busyRunIds, setBusyRunIds] = useState<Record<string, boolean>>({});
	const [draftsByRunId, setDraftsByRunId] = useState<
		Record<string, HitlCardDraft>
	>({});

	const suspendedItems = useMemo(
		() =>
			items.filter(
				(item) =>
					item.status === "suspended" &&
					!isRunWaitingOnBatch(item) &&
					!isRunWaitingOnBarrier(item),
			),
		[items],
	);

	const [pinnedRunIds, setPinnedRunIds] = useState<string[]>(() =>
		suspendedItems.map((i) => i.runId),
	);

	const hasDirtyDraft = useMemo(
		() =>
			suspendedItems.some((item) => {
				const d = draftsByRunId[item.runId];
				return Boolean(d && (d.noteOpen || d.note.trim().length > 0));
			}),
		[suspendedItems, draftsByRunId],
	);
	const hasCardBusy = useMemo(
		() => Object.values(busyRunIds).some(Boolean),
		[busyRunIds],
	);
	const isInteracting =
		cardsFocused || hasDirtyDraft || hasCardBusy || batchBusyAction !== null;

	const { visibleItems, deferredItems } = useMemo(
		() =>
			reconcilePinnedSuspendedItems(
				suspendedItems,
				pinnedRunIds,
				isInteracting,
			),
		[suspendedItems, pinnedRunIds, isInteracting],
	);

	useEffect(() => {
		if (!isInteracting) {
			const latestIds = suspendedItems.map((i) => i.runId);
			setPinnedRunIds((prev) =>
				prev.length === latestIds.length &&
				prev.every((id, idx) => id === latestIds[idx])
					? prev
					: latestIds,
			);
		}
	}, [isInteracting, suspendedItems]);

	const filteredItems = useMemo(() => {
		const q = query.trim().toLowerCase();
		return visibleItems.filter((item) => {
			if (selectedGroupKey) {
				if (hitlItemGroupIdentity(item).groupKey !== selectedGroupKey) {
					return false;
				}
			}
			if (q.length > 0) {
				const hay = [
					item.itemLabel,
					item.itemKey,
					item.shortRunId,
					item.suspension?.reason ?? "",
					item.suspension?.reasonCode ?? "",
					item.suspension?.stageId ?? "",
				]
					.join(" ")
					.toLowerCase();
				if (!hay.includes(q)) return false;
			}
			return true;
		});
	}, [visibleItems, selectedGroupKey, query]);

	const activeBatchGroup =
		selectedGroupKey !== null
			? hitlGroups.find(
					(g) => `${g.stageId}::${g.reasonCode}` === selectedGroupKey,
				)
			: hitlGroups.length === 1
				? hitlGroups[0]
				: undefined;
	const activeBatchActions = activeBatchGroup
		? activeBatchGroup.availableActions.filter(
				(act) => act !== RETRY_WITH_NOTE_ACTION,
			)
		: [];
	const displayedGroupItemKeys = useMemo(
		() =>
			activeBatchGroup
				? computeDisplayedBatchGroupItemKeys(filteredItems, activeBatchGroup)
				: [],
		[filteredItems, activeBatchGroup],
	);
	const batchTargetCount =
		items.length > 0
			? displayedGroupItemKeys.length
			: (activeBatchGroup?.count ?? 0);

	const hasFallbackGroupsOnly =
		items.length === 0 && hitlGroups.some((g) => g.count > 0);
	if (suspendedItems.length === 0 && !hasFallbackGroupsOnly) {
		let waitingBatchCount = 0;
		let waitingBarrierCount = 0;
		let liveCount = 0;
		let failedCount = 0;
		let doneCount = 0;
		let otherCount = 0;
		for (const item of items) {
			if (isRunWaitingOnBatch(item)) {
				waitingBatchCount += 1;
			} else if (isRunWaitingOnBarrier(item)) {
				waitingBarrierCount += 1;
			} else {
				const badge = resolveRunBadgeTarget(item);
				const meta = statusMeta(badge.domain, badge.value);
				if (meta.live) {
					liveCount += 1;
				} else if (meta.tone === "error") {
					failedCount += 1;
				} else if (meta.tone === "success") {
					doneCount += 1;
				} else {
					otherCount += 1;
				}
			}
		}
		const summaryParts = [
			waitingBatchCount > 0
				? `${fmtCountNoun(waitingBatchCount, "item")} waiting on background batch`
				: null,
			waitingBarrierCount > 0
				? `${fmtCountNoun(waitingBarrierCount, "item")} waiting at stage barrier`
				: null,
			liveCount > 0
				? `${fmtCountNoun(liveCount, "item")} currently running`
				: null,
			failedCount > 0
				? `${fmtCountNoun(failedCount, "item")} stopped by quality check or error`
				: null,
			doneCount > 0 ? `${fmtCountNoun(doneCount, "item")} completed` : null,
			otherCount > 0
				? `${fmtCountNoun(otherCount, "item")} skipped or inactive`
				: null,
		].filter((part): part is string => part !== null);

		const emptyHint =
			items.length === 0
				? "No pending human-in-the-loop checkpoints in this pipeline run."
				: doneCount === items.length
					? `No pending human-in-the-loop checkpoints — all ${fmtCountNoun(doneCount, "item")} completed without requiring review.`
					: summaryParts.length > 0
						? `No pending human-in-the-loop checkpoints — ${summaryParts.join(", ")}.`
						: "No pending human-in-the-loop checkpoints — items are processing in background or finished without triggering a review checkpoint.";

		return (
			<StateBlock
				kind="empty"
				title="No items waiting for human review"
				hint={emptyHint}
			/>
		);
	}

	const mergeDeferredNow = () => {
		setPinnedRunIds([
			...visibleItems.map((i) => i.runId),
			...deferredItems.map((i) => i.runId),
		]);
	};

	return (
		<div className="space-y-3">
			{error && (
				<ToneAlert tone="error" title="Human-in-the-loop resume failed">
					{error.message}
				</ToneAlert>
			)}

			{(hitlGroups.length > 1 || suspendedItems.length > 1) && (
				<Toolbar>
					{hitlGroups.length > 1 && (
						<FilterChips
							groups={[
								{
									id: "reason",
									label: "Reason",
									single: true,
									items: hitlGroups.map((g) => ({
										id: `${g.stageId}::${g.reasonCode}`,
										label: `${g.stageId} · ${g.reasonCode}`,
										count: g.count,
									})),
								},
							]}
							value={{
								reason: selectedGroupKey ? [selectedGroupKey] : [],
							}}
							onChange={(next) => {
								setSelectedGroupKey(next.reason?.[0] ?? null);
							}}
						/>
					)}
					<ToolbarSpacer />
					{suspendedItems.length > 1 && (
						<SearchInput
							value={query}
							onChange={setQuery}
							placeholder="Filter suspended items…"
							className="w-60"
						/>
					)}
				</Toolbar>
			)}

			{deferredItems.length > 0 && (
				<div
					data-hitl-deferred-banner=""
					className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-info/35 bg-info/8 px-3.5 py-2 text-xs"
				>
					<span className="inline-flex items-center gap-2 text-foreground">
						<Bell className="size-3.5 text-info" aria-hidden />
						<span>
							{deferredItems.length} new suspended item(s) arrived — Show now
						</span>
					</span>
					<Button size="xs" variant="outline" onClick={mergeDeferredNow}>
						Show now
					</Button>
				</div>
			)}

			{/* Slim optional batch-resolve bar when >= 2 displayed items share the same reason */}
			{activeBatchGroup &&
				batchTargetCount >= 2 &&
				activeBatchActions.length > 0 && (
					<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/35 bg-warning/6 px-3.5 py-2.5">
						<div className="flex flex-wrap items-center gap-2 text-xs">
							<CheckCircle2 className="size-3.5 text-warning" aria-hidden />
							<span className="font-medium text-foreground">
								Batch resolve {batchTargetCount} items
							</span>
							<Badge
								variant="outline"
								className={cn(
									"h-5 px-2 font-mono text-[10px]",
									TONE_BADGE_SOFT.neutral,
								)}
							>
								{activeBatchGroup.stageId}
							</Badge>
							<Badge
								variant="outline"
								className={cn(
									"h-5 px-2 font-mono text-[10px]",
									TONE_BADGE_SOFT.warning,
								)}
							>
								{activeBatchGroup.reasonCode}
							</Badge>
						</div>
						<div className="flex flex-wrap items-center gap-1.5">
							{activeBatchActions.map((act) => {
								const busy = batchBusyAction === act;
								const requestPayload = buildGroupHitlResumeRequest(
									activeBatchGroup,
									act,
									displayedGroupItemKeys,
								);
								return (
									<Tip
										key={act}
										content={`Apply "${act}" to all ${batchTargetCount} items in this group`}
									>
										<Button
											size="xs"
											variant="outline"
											disabled={disabled || batchBusyAction !== null}
											onClick={() => {
												setBatchBusyAction(act);
												void onResumeCampaign(pipelineRunId, requestPayload)
													.then(() => onReload())
													.finally(() => setBatchBusyAction(null));
											}}
										>
											{busy && (
												<LoaderCircle
													className="size-3 animate-spin"
													aria-hidden
												/>
											)}
											{humanizeHitlAction(act)} all ({batchTargetCount})
										</Button>
									</Tip>
								);
							})}
						</div>
					</div>
				)}

			{/* Individual item decision cards */}
			<div
				className="space-y-3"
				onFocusCapture={() => setCardsFocused(true)}
				onBlurCapture={(e) => {
					if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
						setCardsFocused(false);
					}
				}}
			>
				{filteredItems.map((item) => {
					const suspension: RunSuspensionView = item.suspension ?? {
						stageId: item.currentStageId ?? undefined,
						reason: "Item suspended awaiting human decision.",
						availableActions: ["continue", "skip_item"],
						suspendedAt: new Date(0).toISOString(),
					};
					return (
						<HitlDecisionCard
							key={item.runId}
							title={item.itemLabel || item.itemKey}
							runId={item.runId}
							shortRunId={item.shortRunId}
							showRunLink
							highlighted={
								Boolean(highlightedItemKey) &&
								(item.itemKey === highlightedItemKey ||
									item.runId === highlightedItemKey)
							}
							suspension={suspension}
							disabled={disabled}
							draft={draftsByRunId[item.runId] ?? EMPTY_HITL_DRAFT}
							onDraftChange={(next) => {
								setDraftsByRunId((prev) => ({
									...prev,
									[item.runId]: next,
								}));
							}}
							onSubmittingChange={(submitting) => {
								setBusyRunIds((prev) => {
									if (!submitting && !prev[item.runId]) return prev;
									const next = { ...prev };
									if (submitting) next[item.runId] = true;
									else delete next[item.runId];
									return next;
								});
							}}
							onDecide={async (action, note) => {
								await onResumeSingleRun(
									item.runId,
									buildSingleRunHitlResumeBody(action, note),
								);
								onReload();
							}}
						/>
					);
				})}
			</div>
		</div>
	);
}
