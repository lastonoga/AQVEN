import {
	Card,
	ConfirmActionPopover,
	EntityHeader,
	FieldStructure,
	JsonViewer,
	KeyValue,
	Meter,
	NaBadge,
	NoteCard,
	Segmented,
	StateBlock,
	StructuredContentView,
	StructuredValueCell,
	Tabs,
	Tip,
	ToneAlert,
	containsMediaBlobRef,
	extractTabularMediaPreview,
	formatFieldValueText,
	hasSchemaMedia,
	isStructuredFieldValue,
} from "@/components/core";
import { ScreenSkeleton } from "@/components/layout/app-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RunConfigDrawer } from "@/features/config/run-config-drawer";
import { ChecksTable } from "@/features/shared/checks-table";
import {
	HitlDecisionCard,
	buildSingleRunHitlResumeBody,
	isRunWaitingOnBarrier,
	isRunWaitingOnBatch,
} from "@/features/shared/hitl-workbench";
import {
	DIST_PALETTE,
	FormulaDisclosureBadge,
	MetricHeader,
	evaluateTargetTone,
	formatMetricScalar,
	resolveMetricDisplayLabel,
	thresholdOfTarget,
} from "@/features/shared/metric-helpers";
import { NotFound, ScreenError, useTabParam } from "@/features/shared/screen";
import {
	useAddRunNote,
	useApiMode,
	useHitlResume,
	useProbe,
	useProbeRuns,
	useRecompute,
	useRecomputeEvaluation,
	useRun,
	useRunAction,
	useRunControl,
	useSyncBatches,
} from "@/lib/api";
import {
	datasetCardOf,
	fmtDateTime,
	fmtDuration,
	fmtNumber,
	fmtPct,
	fmtScore,
} from "@/lib/format";
import { LazyJsonViewer, useLazyBody } from "@/lib/lazy-body";
import { runInProgress, runProgress } from "@/lib/live";
import { statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import {
	type DistributionMetricPayload,
	type FunnelMetricPayload,
	type MetricValue,
	type RatioMetricPayload,
	type SummaryStatsMetricPayload,
	isLazyBodyRef,
} from "@aqven/shared";
import {
	ArrowRight,
	Bell,
	BookMarked,
	FileText,
	GitCompareArrows,
	LoaderCircle,
	Pause,
	Play,
	Plus,
	RefreshCw,
	RotateCw,
	Square,
} from "lucide-react";
/**
 * Run (/runs/:id) — unified EntityHeader with golden KPIs lifted into the
 * header (R4); tabs Steps / Result / Golden / Input & files / Events &
 * policy. Renders all 5 canonical v0.1.1 metric shapes (`scalar`, `ratio`,
 * `distribution`, `funnel`, `stats`) plus legacy flat records, uses
 * `previousRunId` / `previousShortId` for Compare previous, and offers
 * `Preview | JSON` when `outputSchema` or `resultJson` carries media.
 */
import { useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { GoldenTab } from "./golden-tab";
import {
	StepsTab,
	getStepRowId,
	resolveLiveAttempt,
	resolveLiveStep,
	resolveStepsView,
	sameStepIdentity,
} from "./steps-tab";

export { getStepRowId, resolveLiveAttempt, resolveLiveStep, sameStepIdentity };

const TABS = ["hitl", "steps", "result", "golden", "input", "events"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

function isRatioPayload(v: unknown): v is RatioMetricPayload {
	return (
		isPlainObject(v) &&
		typeof v.numerator === "number" &&
		typeof v.denominator === "number"
	);
}

function isDistributionPayload(v: unknown): v is DistributionMetricPayload {
	return (
		isPlainObject(v) && typeof v.total === "number" && isPlainObject(v.counts)
	);
}

function isFunnelPayload(v: unknown): v is FunnelMetricPayload {
	return (
		isPlainObject(v) &&
		Array.isArray(v.stages) &&
		v.stages.every(
			(s) =>
				isPlainObject(s) &&
				typeof s.stage === "string" &&
				typeof s.value === "number",
		)
	);
}

function isStatsPayload(v: unknown): v is SummaryStatsMetricPayload {
	return (
		isPlainObject(v) && typeof v.count === "number" && "p50" in v && "p95" in v
	);
}

export function MetricStructure({ metrics }: { metrics: MetricValue[] }) {
	return (
		<div className="space-y-2.5">
			{metrics.map((m) => {
				const label = resolveMetricDisplayLabel(m.name);

				// 1. Scalar (number | null | kind === "scalar")
				if (
					m.kind === "scalar" ||
					typeof m.value === "number" ||
					m.value === null
				) {
					const numVal = typeof m.value === "number" ? m.value : null;
					const tone = evaluateTargetTone(numVal, m.target, m.polarity);
					return (
						<Card key={m.name} className="gap-1.5 px-3.5 py-2.5">
							<MetricHeader
								m={m}
								label={label}
								effectiveKind="scalar"
								evaluatedValue={numVal}
							/>
							<div className="flex items-baseline gap-2">
								{numVal == null ? (
									<NaBadge reason="no applicable items" />
								) : (
									<span
										className={cn(
											"text-base font-semibold tabular-nums",
											tone === "error" && "text-error",
											tone === "success" &&
												m.target !== undefined &&
												"text-success",
										)}
									>
										{formatMetricScalar(numVal, m.unit)}
									</span>
								)}
								{m.unit === "ms" && numVal != null && numVal >= 1000 && (
									<span className="text-[11px] text-muted-foreground tabular-nums">
										({fmtDuration(numVal)})
									</span>
								)}
							</div>
						</Card>
					);
				}

				// 2. Ratio (kind === "ratio" | { numerator, denominator } | legacy { total: 0 })
				if (m.kind === "ratio" || isRatioPayload(m.value)) {
					const payload = m.value as RatioMetricPayload;
					const denom = payload.denominator ?? 0;
					const numer = payload.numerator ?? 0;
					const ratio =
						denom === 0
							? null
							: (payload.value ?? (denom > 0 ? numer / denom : null));
					if (denom === 0 || ratio == null) {
						return (
							<div
								key={m.name}
								data-metric={m.name}
								className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-card/50 px-3.5 py-2 text-xs text-muted-foreground"
							>
								<span className="inline-flex flex-wrap items-center gap-2">
									<span className="font-medium text-secondary-foreground">
										{label}
									</span>
									<NaBadge reason="denominator is 0 — no applicable items" />
									<span className="tabular-nums">
										0 / 0 — 0 batched items evaluated
									</span>
								</span>
								{m.formula && (
									<FormulaDisclosureBadge
										expression={m.formula}
										rawKey={m.name !== label ? m.name : undefined}
									/>
								)}
							</div>
						);
					}
					const tone = evaluateTargetTone(ratio, m.target, m.polarity);
					return (
						<Card key={m.name} className="gap-1.5 px-3.5 py-2.5">
							<MetricHeader
								m={m}
								label={label}
								effectiveKind="ratio"
								evaluatedValue={ratio}
							/>
							<div className="flex flex-wrap items-baseline gap-2">
								<span className="text-base font-semibold tabular-nums">
									{fmtPct(ratio, 1)}
								</span>
								<span className="font-mono text-xs text-secondary-foreground tabular-nums">
									({fmtNumber(numer)} / {fmtNumber(denom)})
								</span>
							</div>
							<Meter
								value={ratio}
								threshold={thresholdOfTarget(m.target)}
								tone={tone}
								label={`${label}: ${fmtPct(ratio, 1)}`}
							/>
						</Card>
					);
				}

				// 3. Distribution (kind === "distribution" | { total, counts })
				if (m.kind === "distribution" || isDistributionPayload(m.value)) {
					const payload = m.value as DistributionMetricPayload;
					const entries = Object.entries(payload.counts ?? {});
					const total = payload.total ?? 0;
					return (
						<Card key={m.name} className="gap-2 px-3.5 py-2.5">
							<MetricHeader m={m} label={label} effectiveKind="distribution" />
							{total > 0 && entries.length > 0 ? (
								<>
									<div
										role="img"
										aria-label={`${label} distribution (${total} total)`}
										className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted"
									>
										{entries.map(([cat, count], idx) => {
											const pct = total > 0 ? (count / total) * 100 : 0;
											if (pct <= 0) return null;
											return (
												<div
													key={cat}
													title={`${cat}: ${count} (${pct.toFixed(1)}%)`}
													style={{
														width: `${pct}%`,
														background: DIST_PALETTE[idx % DIST_PALETTE.length],
													}}
													className="h-full"
												/>
											);
										})}
									</div>
									<div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
										{entries.map(([cat, count], idx) => (
											<span
												key={cat}
												className="inline-flex items-center gap-1.5"
											>
												<span
													aria-hidden
													style={{
														background: DIST_PALETTE[idx % DIST_PALETTE.length],
													}}
													className="size-2 rounded-full"
												/>
												<span className="font-mono text-[11px]">{cat}</span>
												<span className="font-semibold tabular-nums">
													{fmtNumber(count)}
												</span>
												<span className="text-[11px] text-muted-foreground tabular-nums">
													({fmtPct(count / total, 1)})
												</span>
											</span>
										))}
									</div>
								</>
							) : (
								<span className="text-xs text-muted-foreground tabular-nums">
									0 total
									{entries.length > 0
										? ` (${entries.map(([k, v]) => `${k}: ${v}`).join(", ")})`
										: ""}
								</span>
							)}
						</Card>
					);
				}

				// 4. Funnel (kind === "funnel" | { stages: [{ stage, value }] })
				if (m.kind === "funnel" || isFunnelPayload(m.value)) {
					const payload = m.value as FunnelMetricPayload;
					const stages = payload.stages ?? [];
					const topVal = stages[0]?.value ?? 0;
					const maxStageVal = Math.max(1, ...stages.map((s) => s.value));
					const headlineStageVal = m.headlineKey
						? (stages.find((s) => s.stage === m.headlineKey)?.value ?? null)
						: null;
					return (
						<Card key={m.name} className="gap-2 px-3.5 py-2.5">
							<MetricHeader
								m={m}
								label={label}
								effectiveKind="funnel"
								evaluatedValue={headlineStageVal}
							/>
							{stages.length > 0 ? (
								<div className="space-y-1.5">
									{stages.map((st, idx) => {
										const prevVal = idx > 0 ? stages[idx - 1]?.value : null;
										const stepRet =
											prevVal != null && prevVal > 0
												? st.value / prevVal
												: null;
										const totalRet =
											idx > 0 && topVal > 0 ? st.value / topVal : null;
										const widthPct = Math.min(
											100,
											Math.max(0, (st.value / maxStageVal) * 100),
										);
										return (
											<div
												key={`${st.stage}-${idx}`}
												className="grid grid-cols-[minmax(110px,160px)_1fr_auto] items-center gap-3 text-xs"
											>
												<span
													className={cn(
														"truncate font-mono text-[11px]",
														m.headlineKey === st.stage &&
															"font-semibold text-accent",
													)}
												>
													{st.stage}
												</span>
												<div className="h-2 overflow-hidden rounded-full bg-muted">
													<div
														style={{
															width: `${widthPct}%`,
															background: "var(--accent)",
														}}
														className="h-full rounded-full"
													/>
												</div>
												<span className="font-mono text-[11px] whitespace-nowrap tabular-nums">
													<b className="text-foreground">
														{fmtNumber(st.value)}
													</b>
													{stepRet != null && (
														<span className="ml-1.5 text-muted-foreground">
															{fmtPct(stepRet, 1)}
															{totalRet != null && idx > 1
																? ` (${fmtPct(totalRet, 1)} total)`
																: ""}
														</span>
													)}
												</span>
											</div>
										);
									})}
								</div>
							) : (
								<NaBadge reason="no funnel stages" />
							)}
						</Card>
					);
				}

				// 5. Summary stats (kind === "stats" | { count, min, p50, mean, p95, max, bins? })
				if (m.kind === "stats" || isStatsPayload(m.value)) {
					const st = m.value as SummaryStatsMetricPayload;
					const bins = st.bins ?? [];
					const maxBin = Math.max(1, ...bins.map((b) => b.count));
					const headlineStatVal =
						m.headlineKey &&
						typeof (st as Record<string, unknown>)[m.headlineKey] === "number"
							? ((st as Record<string, unknown>)[m.headlineKey] as number)
							: st.mean;
					return (
						<Card key={m.name} className="gap-2 px-3.5 py-2.5">
							<MetricHeader
								m={m}
								label={label}
								effectiveKind="stats"
								evaluatedValue={headlineStatVal}
							/>
							{st.count === 0 ? (
								<NaBadge reason="empty sample (count = 0)" />
							) : (
								<>
									<div className="grid grid-cols-3 gap-2 text-xs sm:grid-cols-7">
										{(
											[
												["count", st.count, "count"],
												["sum", st.sum, m.unit],
												["min", st.min, m.unit],
												["p50", st.p50, m.unit],
												["mean", st.mean, m.unit],
												["p95", st.p95, m.unit],
												["max", st.max, m.unit],
											] as const
										).map(([statName, statVal, statUnit]) => {
											const isHeadline = m.headlineKey === statName;
											return (
												<div
													key={statName}
													className={cn(
														"rounded border px-2 py-1",
														isHeadline
															? "border-accent/60 bg-accent/5"
															: "border-border/60 bg-background/50",
													)}
												>
													<div
														className={cn(
															"font-mono text-[10px]",
															isHeadline
																? "font-semibold text-accent"
																: "text-muted-foreground",
														)}
													>
														{statName}
													</div>
													<div className="font-semibold tabular-nums">
														{statVal == null
															? "—"
															: statName === "mean" && statUnit === undefined
																? fmtScore(statVal, 2)
																: formatMetricScalar(statVal, statUnit)}
													</div>
												</div>
											);
										})}
									</div>
									{bins.length > 0 && (
										<div className="space-y-1 pt-1">
											<div className="text-[10px] font-medium text-muted-foreground">
												Histogram bins
											</div>
											<div className="space-y-1">
												{bins.map((b) => (
													<div
														key={String(b.le)}
														className="grid grid-cols-[72px_1fr_48px] items-center gap-2 text-[11px]"
													>
														<span className="font-mono text-muted-foreground tabular-nums">
															≤ {b.le}
														</span>
														<div className="h-1.5 overflow-hidden rounded-full bg-muted">
															<div
																style={{
																	width: `${(b.count / maxBin) * 100}%`,
																	background: "var(--info)",
																}}
																className="h-full rounded-full"
															/>
														</div>
														<span className="text-right font-mono tabular-nums">
															{fmtNumber(b.count)}
														</span>
													</div>
												))}
											</div>
										</div>
									)}
								</>
							)}
						</Card>
					);
				}

				// 6. Legacy flat record (with generic zero-denominator n/a guard — never checking metric name!)
				if (isPlainObject(m.value)) {
					const rec = m.value;
					const zeroDenom =
						(rec.total === 0 || rec.denominator === 0) &&
						(rec.rate === null ||
							rec.rate === 0 ||
							rec.value === null ||
							rec.errors === 0);
					if (zeroDenom) {
						return (
							<div
								key={m.name}
								data-metric={m.name}
								className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-card/50 px-3.5 py-2 text-xs text-muted-foreground"
							>
								<span className="inline-flex flex-wrap items-center gap-2">
									<span className="font-medium text-secondary-foreground">
										{label}
									</span>
									<NaBadge reason="0 / 0 — no applicable items" />
									<span className="tabular-nums">
										0 / 0 — 0 applicable items evaluated
									</span>
								</span>
								{m.formula && (
									<FormulaDisclosureBadge
										expression={m.formula}
										rawKey={m.name !== label ? m.name : undefined}
									/>
								)}
							</div>
						);
					}
					const headlineNumericVal =
						m.headlineKey && typeof rec[m.headlineKey] === "number"
							? (rec[m.headlineKey] as number)
							: undefined;
					const orderedEntries = Object.entries(rec).sort(([a], [b]) =>
						a === m.headlineKey ? -1 : b === m.headlineKey ? 1 : 0,
					);
					return (
						<Card key={m.name} className="gap-2 px-3.5 py-2.5">
							<MetricHeader
								m={m}
								label={label}
								evaluatedValue={headlineNumericVal}
							/>
							<div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3 md:grid-cols-4">
								{orderedEntries.map(([key, value]) => {
									const isHeadline = m.headlineKey === key;
									const structured = isStructuredFieldValue(value);
									const displayVal =
										typeof value === "number"
											? fmtNumber(value)
											: value == null
												? "n/a"
												: (formatFieldValueText(value) ?? "—");
									return (
										<div
											key={key}
											className={cn(
												"rounded border px-2.5 py-1.5",
												isHeadline
													? "border-accent/60 bg-accent/5"
													: "border-border/60 bg-background/50",
											)}
										>
											<div className="flex items-center justify-between gap-1 font-mono text-[10px]">
												<span
													className={cn(
														isHeadline
															? "font-semibold text-accent"
															: "text-muted-foreground",
													)}
												>
													{key}
												</span>
												{isHeadline && (
													<span className="text-[9px] text-accent">
														headline
													</span>
												)}
											</div>
											{structured ? (
												<div className="mt-1">
													<StructuredValueCell value={value} />
												</div>
											) : (
												<div className="mt-0.5 font-mono text-sm font-semibold break-words tabular-nums">
													{displayVal}
												</div>
											)}
										</div>
									);
								})}
							</div>
						</Card>
					);
				}

				return (
					<Card key={m.name} className="gap-1.5 px-3.5 py-2.5">
						<MetricHeader m={m} label={label} />
						{isStructuredFieldValue(m.value) ? (
							<StructuredValueCell value={m.value} />
						) : (
							<span className="font-mono text-xs tabular-nums">
								{formatFieldValueText(m.value) ?? "—"}
							</span>
						)}
					</Card>
				);
			})}
		</div>
	);
}

function ResultArtifactSection({
	data,
	outputSchema,
	baseRef,
}: {
	data: unknown;
	outputSchema?: unknown;
	baseRef?: string;
}) {
	const [mode, setMode] = useState<"preview" | "json">("preview");
	const schemaHasMedia = hasSchemaMedia(outputSchema);
	const lazy = isLazyBodyRef(data);
	const {
		data: resolved,
		loading,
		error,
		reload,
	} = useLazyBody(data, schemaHasMedia || !lazy);

	const dataHasMedia =
		schemaHasMedia ||
		(resolved != null &&
			(containsMediaBlobRef(resolved) ||
				Boolean(
					extractTabularMediaPreview(resolved, outputSchema)?.columnDescriptors
						.size,
				)));

	if (!dataHasMedia) {
		return <LazyJsonViewer data={data} title="result.json" defaultOpen />;
	}

	return (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="text-[13px] font-semibold">Result artifact</div>
				<Segmented
					items={[
						{ id: "preview", label: "Preview" },
						{ id: "json", label: "JSON" },
					]}
					value={mode}
					onChange={(m) => setMode(m as "preview" | "json")}
					ariaLabel="Result view mode"
				/>
			</div>
			{mode === "json" ? (
				resolved != null && !lazy ? (
					<JsonViewer data={resolved} title="result.json" defaultOpen />
				) : (
					<LazyJsonViewer data={data} title="result.json" defaultOpen />
				)
			) : loading ? (
				<KeyValue>Loading result preview…</KeyValue>
			) : error ? (
				<ScreenError error={error} reload={reload} />
			) : (
				<StructuredContentView
					data={resolved}
					schema={outputSchema}
					baseRef={baseRef}
				/>
			)}
		</div>
	);
}

export default function RunScreen() {
	const { id = "" } = useParams();
	const navigate = useNavigate();
	const run = useRun(id);
	const isPipelineItemRun = Boolean(
		run.data?.pipeline || run.data?.pipelineRunId,
	);
	const probe = useProbe(isPipelineItemRun ? "" : (run.data?.probeId ?? ""));
	const needsSiblingsFallback =
		!isPipelineItemRun &&
		run.data != null &&
		run.data.previousRunId === undefined;
	const siblings = useProbeRuns(
		needsSiblingsFallback ? (run.data?.probeId ?? "") : "",
		{
			page: 1,
			perPage: 50,
		},
	);
	const initialHitlSuspended = Boolean(
		run.data &&
			run.data.status === "suspended" &&
			!isRunWaitingOnBatch(run.data) &&
			!isRunWaitingOnBarrier(run.data),
	);
	const [tab, setTab] = useTabParam(
		TABS,
		initialHitlSuspended ? "hitl" : "steps",
	);
	const {
		pending: recomputePending,
		error: recomputeError,
		recompute,
	} = useRecompute();
	const evalRecompute = useRecomputeEvaluation();
	const runControl = useRunControl();
	const noteWriter = useAddRunNote();
	const { pending: controlPending, error: controlError, act } = useRunAction();
	const syncBatches = useSyncBatches();
	const mode = useApiMode();
	const [resumeLaunched, setResumeLaunched] = useState(false);
	const [restartOpen, setRestartOpen] = useState(false);
	const [noteComposerOpen, setNoteComposerOpen] = useState(false);
	const [noteDraft, setNoteDraft] = useState("");
	const hitl = useHitlResume();

	const r = run.data;
	const stepsView = useMemo(() => (r ? resolveStepsView(r.steps) : null), [r]);
	const fallbackPrev =
		r && r.previousRunId === undefined
			? ((siblings.data?.items ?? []).find(
					(x) =>
						x.id !== r.id && Date.parse(x.startedAt) < Date.parse(r.startedAt),
				) ?? null)
			: null;
	const prevId = r
		? r.previousRunId !== undefined
			? r.previousRunId
			: (fallbackPrev?.id ?? null)
		: null;
	const prevShort = r
		? r.previousShortId !== undefined
			? r.previousShortId
			: (fallbackPrev?.shortId ?? (prevId ? prevId.slice(0, 8) : null))
		: null;

	if (run.loading) return <ScreenSkeleton />;
	if (run.error) return <ScreenError error={run.error} reload={run.reload} />;
	if (!r) return <NotFound what="Run" />;

	const isWaitingBatch = isRunWaitingOnBatch(r);
	const isWaitingBarrier = isRunWaitingOnBarrier(r);
	const isHitlSuspended =
		r.status === "suspended" && !isWaitingBatch && !isWaitingBarrier;
	const activeTab = !isHitlSuspended && tab === "hitl" ? "steps" : tab;
	const rawBatchSuspendData =
		isWaitingBatch &&
		r.suspension?.suspendData &&
		typeof r.suspension.suspendData === "object" &&
		!Array.isArray(r.suspension.suspendData)
			? (r.suspension.suspendData as Record<string, unknown>)
			: null;
	const waitingWaveIndex =
		typeof rawBatchSuspendData?.waveIndex === "number"
			? rawBatchSuspendData.waveIndex
			: null;

	const live = runInProgress(r.status);
	const isFailed = statusMeta("run", r.status).tone === "error";
	const dsCard = datasetCardOf({
		ref: r.datasetRef,
		label: r.datasetLabel,
		note: r.datasetNote,
	});
	const prog = runProgress(r);
	const doRecompute = () => {
		void recompute("run_golden", r.id).then((ok) => {
			if (ok) run.reload();
		});
	};
	const doEvalRecompute = () => {
		void evalRecompute.recomputeEvaluation("run", r.id).then((res) => {
			if (res) run.reload();
		});
	};
	const effectiveFreshness = r.pipeline ? null : r.freshness;
	const canEvalRecompute =
		!live &&
		r.status !== "suspended" &&
		r.resultJson != null &&
		!effectiveFreshness;

	const liveControlEntry = live
		? ((runControl.data ?? []).find((c) => c.runId === r.id) ?? null)
		: null;
	const canSignalLiveRun = Boolean(
		liveControlEntry &&
			liveControlEntry.ownership === "ui" &&
			liveControlEntry.alive &&
			!liveControlEntry.orphan,
	);
	const isLiveRunPaused = Boolean(
		liveControlEntry?.phase &&
			statusMeta("orchestratorJobPhase", liveControlEntry.phase).icon ===
				"PauseCircle",
	);
	const liveControlDisabledReason =
		mode === "mocks"
			? "Mock mode — live run control requires the live API."
			: !liveControlEntry
				? runControl.loading
					? "Checking live process ownership…"
					: "No live controller/UI execution lease found for this run."
				: liveControlEntry.orphan
					? "Run lease is orphaned — owner process is no longer alive."
					: liveControlEntry.ownership !== "ui"
						? "Run was launched externally outside Studio/Controller — stop it in its originating terminal."
						: !liveControlEntry.alive
							? "Owner process is no longer alive."
							: undefined;
	const latestFailedStep = isFailed
		? [...r.steps]
				.reverse()
				.find(
					(s) =>
						s.status === "error" &&
						!s.superseded &&
						typeof s.error === "string" &&
						s.error.trim().length > 0,
				)
		: undefined;
	const primaryErrorReason =
		latestFailedStep?.error ?? r.headlineVerdict?.sentence;
	const stateBlock = isWaitingBatch ? (
		<StateBlock
			kind="running"
			title="Waiting on Provider Batch"
			partial={[
				waitingWaveIndex !== null ? `Wave #${waitingWaveIndex}` : null,
				r.suspension?.stageId ? `Stage ${r.suspension.stageId}` : null,
				"Parked at $0 idle compute waiting for asynchronous provider batch completion",
			]
				.filter(Boolean)
				.join(" · ")}
			reason={syncBatches.error?.message}
			actions={
				<>
					<Button
						size="xs"
						disabled={syncBatches.pending || mode === "mocks"}
						onClick={() => {
							void syncBatches
								.syncBatches({
									...(r.pipeline?.pipelineRunId
										? { pipelineRunId: r.pipeline.pipelineRunId }
										: {}),
									resumeWaitingPipelines: true,
								})
								.then(() => run.reload());
						}}
					>
						{syncBatches.pending ? (
							<LoaderCircle aria-hidden className="size-3 animate-spin" />
						) : (
							<RefreshCw aria-hidden className="size-3" />
						)}
						{syncBatches.pending ? "Polling & syncing…" : "Poll & Sync Now"}
					</Button>
					{r.pipeline && (
						<Button size="xs" variant="outline" asChild>
							<Link
								to={`/pipeline-runs/${encodeURIComponent(r.pipeline.pipelineRunId)}?tab=batches`}
							>
								Open Batches <ArrowRight aria-hidden />
							</Link>
						</Button>
					)}
				</>
			}
		/>
	) : live ? (
		<StateBlock
			kind="running"
			pct={prog.pct}
			partial={
				prog.heartbeat
					? r.progress
						? `${prog.heartbeat} — ${r.progress.partial}`
						: prog.heartbeat
					: undefined
			}
		/>
	) : isFailed ? (
		<StateBlock
			kind="error"
			reason={primaryErrorReason}
			actions={
				<>
					{r.resume &&
						(r.resume.available && !controlPending && mode !== "mocks" ? (
							<Button
								size="xs"
								variant="outline"
								onClick={() => {
									void act(r.id, "resume").then((ok) => {
										if (ok) setResumeLaunched(true);
									});
								}}
							>
								<RotateCw aria-hidden /> Resume from failed step
							</Button>
						) : (
							<Tip
								content={
									mode === "mocks"
										? "Mock mode — resume requires the live API (no run is relaunched in mocks)."
										: (r.resume.disabledReason ??
											(controlPending ? "Resuming…" : "Resume unavailable"))
								}
							>
								{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — a disabled button cannot receive focus itself */}
								<span tabIndex={0} className="inline-flex cursor-not-allowed">
									<Button size="xs" variant="outline" disabled>
										<RotateCw aria-hidden /> Resume from failed step
									</Button>
								</span>
							</Tip>
						))}
					{r.pipeline ? (
						<Button size="xs" variant="outline" asChild>
							<Link
								to={`/pipeline-runs/${encodeURIComponent(r.pipeline.pipelineRunId)}?retryItem=${encodeURIComponent(r.pipeline.itemKey)}`}
							>
								<RotateCw aria-hidden /> Retry item in pipeline
							</Link>
						</Button>
					) : (
						<Button
							size="xs"
							variant="outline"
							onClick={() => setRestartOpen(true)}
						>
							<RotateCw aria-hidden /> Restart as new run
						</Button>
					)}
				</>
			}
		/>
	) : r.freshness?.state === "not_computed" ? (
		<StateBlock
			kind="not_computed"
			actions={
				<Button size="xs" variant="outline" onClick={doRecompute}>
					<RefreshCw aria-hidden /> Recompute
				</Button>
			}
		/>
	) : !r.golden.bound && !r.pipeline ? (
		<StateBlock
			kind="no-reference"
			actions={
				<>
					{!live && r.status !== "suspended" && r.resultJson != null && (
						<Button
							size="xs"
							variant="outline"
							disabled={evalRecompute.pending || mode === "mocks"}
							onClick={doEvalRecompute}
						>
							{evalRecompute.pending ? (
								<LoaderCircle aria-hidden className="animate-spin" />
							) : (
								<RefreshCw aria-hidden />
							)}
							{evalRecompute.pending ? "Recomputing…" : "Recompute checks"}
						</Button>
					)}
					<Button size="xs" variant="outline" asChild>
						<Link to={`/golden/${r.probeId}`}>
							<BookMarked aria-hidden /> Bind golden
						</Link>
					</Button>
				</>
			}
		/>
	) : null;

	const onDrawer = (drawerId: string) => {
		if (drawerId === "golden") setTab("golden");
		else if (drawerId === "steps") setTab("steps");
		else if (drawerId === "recompute") doRecompute();
		else if (drawerId === "run") setRestartOpen(true);
		else if (drawerId === "attempt") setTab("steps");
	};

	const isSameTabDrawer = (drawer?: string) =>
		Boolean(
			drawer &&
				((activeTab === "golden" && drawer === "golden") ||
					(activeTab === "steps" &&
						(drawer === "steps" || drawer === "attempt"))),
		);
	const headerKpis = r.qualityKpis.map((kpi) =>
		isSameTabDrawer(kpi.link?.drawer) ? { ...kpi, link: undefined } : kpi,
	);
	const headerVerdict = r.headlineVerdict
		? {
				...r.headlineVerdict,
				links: r.headlineVerdict.links?.filter(
					(link) => !isSameTabDrawer(link.drawer),
				),
			}
		: r.headlineVerdict;

	return (
		<div className="space-y-[var(--sp-5)]">
			<EntityHeader
				breadcrumb={
					r.pipeline
						? [
								{ label: "Overview", to: "/" },
								{ label: "Pipelines", to: "/pipelines" },
								{
									label: r.pipeline.pipelineId,
									to: `/pipelines/${encodeURIComponent(r.pipeline.pipelineId)}`,
								},
								{
									label: r.pipeline.pipelineRunId.slice(0, 8),
									to: `/pipeline-runs/${encodeURIComponent(r.pipeline.pipelineRunId)}`,
								},
								{
									label: `Run ${r.shortId}`,
								},
							]
						: [
								{ label: "Overview", to: "/" },
								{ label: r.probeId, to: `/probes/${r.probeId}` },
								{ label: `Run ${r.shortId}` },
							]
				}
				title={`Run ${r.shortId}`}
				uuid={r.id}
				meta={
					r.pipeline
						? [
								{
									label: "Pipeline",
									value: (
										<Link
											to={`/pipelines/${encodeURIComponent(r.pipeline.pipelineId)}`}
											className="font-mono text-[11px] text-accent underline-offset-3 hover:underline"
										>
											{r.pipeline.pipelineId}
										</Link>
									),
								},
								{
									label: "Item",
									value: r.pipeline.itemLabel ?? r.pipeline.itemKey,
								},
								{
									label: "pipeline_hash",
									value: (
										<span className="font-mono text-[11px]">{r.probeHash}</span>
									),
								},
								{ label: "Started", value: fmtDateTime(r.startedAt) },
							]
						: [
								{
									label: "Probe",
									value: (
										<Link
											to={`/probes/${r.probeId}`}
											className="font-mono text-[11px] text-accent underline-offset-3 hover:underline"
										>
											{r.probeId}
										</Link>
									),
								},
								{
									label: "probe_hash",
									value: (
										<span className="font-mono text-[11px]">{r.probeHash}</span>
									),
								},
								{ label: "Started", value: fmtDateTime(r.startedAt) },
								...(r.rep != null
									? [{ label: "Repeat", value: `rep ${r.rep}` }]
									: []),
							]
				}
				dataset={{ name: dsCard.name, source: dsCard.source, ref: dsCard.ref }}
				status={
					isWaitingBatch
						? "waiting_batch"
						: isWaitingBarrier
							? "waiting_barrier"
							: r.status
				}
				statusDomain={
					isWaitingBatch || isWaitingBarrier ? "pipelineStage" : "run"
				}
				kind={r.kind}
				freshness={r.pipeline ? null : r.freshness}
				onRecompute={r.pipeline ? undefined : doRecompute}
				recomputePending={recomputePending}
				golden={r.pipeline ? undefined : r.golden}
				headline={r.status === "suspended" ? undefined : headerVerdict}
				kpis={headerKpis}
				secondary={r.processKpis}
				onDrawer={onDrawer}
				stateBlock={stateBlock}
				live={run}
				primaryAction={
					<>
						{live && !isWaitingBatch && (
							<>
								{!canSignalLiveRun || controlPending || mode === "mocks" ? (
									<Tip content={liveControlDisabledReason ?? "Working…"}>
										<span className="inline-flex cursor-not-allowed">
											<Button size="sm" variant="outline" disabled>
												{isLiveRunPaused ? (
													<Play aria-hidden className="size-3.5" />
												) : (
													<Pause aria-hidden className="size-3.5" />
												)}
												{isLiveRunPaused ? "Unpause" : "Pause"}
											</Button>
										</span>
									</Tip>
								) : (
									<Button
										size="sm"
										variant="outline"
										onClick={() => {
											void act(
												r.id,
												isLiveRunPaused ? "unpause" : "pause",
											).then((ok) => {
												if (ok) {
													run.reload();
													runControl.reload();
												}
											});
										}}
									>
										{isLiveRunPaused ? (
											<Play aria-hidden className="size-3.5" />
										) : (
											<Pause aria-hidden className="size-3.5" />
										)}
										{isLiveRunPaused ? "Unpause" : "Pause"}
									</Button>
								)}
								<ConfirmActionPopover
									title={`Stop run ${r.shortId}?`}
									description="Signals the active worker/process to abort this run immediately."
									confirmLabel="Stop run"
									pending={controlPending}
									disabled={
										!canSignalLiveRun || controlPending || mode === "mocks"
									}
									disabledReason={liveControlDisabledReason ?? "Stopping…"}
									error={controlError?.message ?? null}
									onConfirm={async () => {
										const ok = await act(r.id, "stop");
										if (ok) {
											run.reload();
											runControl.reload();
										}
										return ok;
									}}
								>
									<Button size="sm" variant="destructive">
										<Square aria-hidden className="size-3.5" /> Stop run
									</Button>
								</ConfirmActionPopover>
							</>
						)}
						{canEvalRecompute && (
							<Tip content="Re-run declared checks & metrics against the persisted result artifact ($0, zero LLM calls).">
								<Button
									size="sm"
									variant="outline"
									disabled={evalRecompute.pending || mode === "mocks"}
									onClick={doEvalRecompute}
								>
									{evalRecompute.pending ? (
										<LoaderCircle aria-hidden className="animate-spin" />
									) : (
										<RefreshCw aria-hidden />
									)}
									{evalRecompute.pending ? "Recomputing…" : "Recompute checks"}
								</Button>
							</Tip>
						)}
						<Button
							size="sm"
							onClick={() =>
								navigate(
									prevId
										? `/compare?a=${prevId}&b=${r.id}`
										: `/compare?a=${r.id}`,
								)
							}
						>
							<GitCompareArrows aria-hidden /> Compare previous
							{prevShort ? ` ${prevShort}` : ""}
						</Button>
						{r.matrixId && (
							<Button size="sm" variant="outline" asChild>
								<Link to={`/matrix/${encodeURIComponent(r.matrixId)}`}>
									Open stability matrix <ArrowRight aria-hidden />
								</Link>
							</Button>
						)}
						{r.pipeline && (
							<Button size="sm" variant="outline" asChild>
								<Link
									to={`/pipeline-runs/${encodeURIComponent(r.pipeline.pipelineRunId)}`}
								>
									Open pipeline run <ArrowRight aria-hidden />
								</Link>
							</Button>
						)}
					</>
				}
			/>

			{(recomputeError || evalRecompute.error) && (
				<ToneAlert tone="error" title="Recompute failed">
					{(recomputeError ?? evalRecompute.error)?.message}
				</ToneAlert>
			)}
			{isHitlSuspended && activeTab !== "hitl" && (
				<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/7 px-3.5 py-2 text-xs">
					<span className="inline-flex items-center gap-2 text-foreground">
						<Bell className="size-3.5 text-warning" aria-hidden />
						<span>
							This run is paused awaiting a human-in-the-loop decision.
						</span>
					</span>
					<Button size="xs" variant="outline" onClick={() => setTab("hitl")}>
						Open review tab
						<ArrowRight className="size-3" aria-hidden />
					</Button>
				</div>
			)}
			{controlError && (
				<ToneAlert tone="error" title="Run control refused">
					{controlError.message}
				</ToneAlert>
			)}
			{resumeLaunched && (
				<ToneAlert tone="success" title="Resume launched">
					The recovered run appears in the run list.{" "}
					<Link
						to={
							r.pipeline
								? `/pipelines/${encodeURIComponent(r.pipeline.pipelineId)}`
								: `/probes/${r.probeId}`
						}
						className="font-medium text-accent underline-offset-3 hover:underline"
					>
						{r.pipeline ? "Open pipeline" : "Open probe"}
					</Link>
				</ToneAlert>
			)}

			{r.summary && !r.headlineVerdict?.sentence.includes(r.summary) && (
				<p className="text-[13px] text-secondary-foreground">{r.summary}</p>
			)}

			<Tabs
				value={activeTab}
				onChange={setTab}
				items={[
					...(isHitlSuspended
						? [
								{
									id: "hitl" as const,
									label: "Human-in-the-loop",
									count: 1,
									content: (
										<div className="space-y-3">
											{hitl.error && (
												<ToneAlert
													tone="error"
													title="Human-in-the-loop resume failed"
												>
													{hitl.error.message}
												</ToneAlert>
											)}
											<HitlDecisionCard
												title={
													r.pipeline?.itemLabel ??
													r.pipeline?.itemKey ??
													`${r.probeId} · ${r.shortId}`
												}
												runId={r.id}
												shortRunId={r.shortId}
												suspension={
													r.suspension ?? {
														reason: "Workflow suspended awaiting decision.",
														availableActions: ["continue", "skip_item"],
														suspendedAt: r.startedAt,
													}
												}
												disabled={hitl.pending || mode === "mocks"}
												onDecide={async (action, note) => {
													await hitl.resumeSingleRun(
														r.id,
														buildSingleRunHitlResumeBody(action, note),
													);
													run.reload();
												}}
											/>
										</div>
									),
								},
							]
						: []),
					{
						id: "steps",
						label: "Steps",
						count: stepsView ? stepsView.activeRows.length : r.steps.length,
						content: (
							<StepsTab
								steps={r.steps}
								view={stepsView ?? undefined}
								replay={
									r.resume ? { runId: r.id, probeId: r.probeId } : undefined
								}
							/>
						),
					},
					{
						id: "result",
						label: "Result",
						content: (
							<div className="space-y-[var(--sp-5)]">
								{r.metrics.length > 0 && (
									<div>
										<div className="mb-2 text-[13px] font-semibold">
											Metrics
										</div>
										<MetricStructure metrics={r.metrics} />
									</div>
								)}
								<div>
									<div className="mb-2 text-[13px] font-semibold">
										Contract checks
									</div>
									<ChecksTable checks={r.checkResults} />
								</div>
								{r.resultJson != null ? (
									<ResultArtifactSection
										data={r.resultJson}
										outputSchema={probe.data?.definition.outputSchema}
										baseRef={r.datasetRef}
									/>
								) : (
									<StateBlock
										kind="no-data"
										title="Result not ready"
										hint="The run has not finished — no result artifact is saved yet."
									/>
								)}
							</div>
						),
					},
					...(!r.pipeline
						? [
								{
									id: "golden" as const,
									label: "Golden",
									content: <GoldenTab run={r} onRecompute={doRecompute} />,
								},
							]
						: []),
					{
						id: "input",
						label: "Input & files",
						content: (
							<div className="space-y-[var(--sp-4)]">
								{dsCard.ref && (
									<FieldStructure
										title="Dataset"
										rows={[
											{ key: "name", value: dsCard.name },
											{
												key: "file",
												value: (
													<Link
														to={`/datasets/${encodeURIComponent(dsCard.ref)}`}
														className="text-accent underline-offset-3 hover:underline"
													>
														{dsCard.ref}
													</Link>
												),
												mono: true,
											},
										]}
									/>
								)}
								<LazyJsonViewer
									data={r.inputJson}
									title="input.json"
									defaultOpen
								/>
								<div>
									<div className="mb-1.5 text-xs font-medium">Files</div>
									{r.files.length > 0 ? (
										<ul className="space-y-1">
											{r.files.map((f) => (
												<li
													key={f}
													className="inline-flex items-center gap-1.5 text-xs text-secondary-foreground"
												>
													<FileText aria-hidden className="size-3.5" /> {f}
												</li>
											))}
										</ul>
									) : (
										<KeyValue>No files saved for this run.</KeyValue>
									)}
								</div>
							</div>
						),
					},
					{
						id: "events",
						label: "Events & policy",
						content: (
							<div className="space-y-[var(--sp-4)]">
								<div className="space-y-2">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="text-xs font-medium">
											Notes ({r.notes.length})
										</div>
										{!noteComposerOpen && (
											<Button
												type="button"
												size="xs"
												variant="outline"
												disabled={mode === "mocks"}
												onClick={() => setNoteComposerOpen(true)}
											>
												<Plus aria-hidden className="size-3" /> Add note
											</Button>
										)}
									</div>
									{noteComposerOpen && (
										<form
											className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-2.5"
											onSubmit={(e) => {
												e.preventDefault();
												const trimmed = noteDraft.trim();
												if (!trimmed || noteWriter.pending) return;
												void noteWriter.addNote(r.id, trimmed).then((ok) => {
													if (ok) {
														setNoteDraft("");
														setNoteComposerOpen(false);
														run.reload();
													}
												});
											}}
										>
											<Input
												value={noteDraft}
												onChange={(e) => setNoteDraft(e.target.value)}
												placeholder="Record hypothesis, observation, or decision for this run…"
												aria-label="Run note text"
												className="h-8 min-w-56 flex-1 bg-muted text-xs"
											/>
											<Button
												type="submit"
												size="sm"
												disabled={
													!noteDraft.trim() ||
													noteWriter.pending ||
													mode === "mocks"
												}
											>
												{noteWriter.pending ? "Saving…" : "Save note"}
											</Button>
											<Button
												type="button"
												size="sm"
												variant="outline"
												disabled={noteWriter.pending}
												onClick={() => {
													setNoteComposerOpen(false);
													setNoteDraft("");
												}}
											>
												Cancel
											</Button>
											{noteWriter.error && (
												<span className="w-full text-xs text-error">
													{noteWriter.error.message}
												</span>
											)}
										</form>
									)}
									{r.notes.length > 0 && (
										<div className="space-y-2">
											{r.notes.map((n, i) => (
												<NoteCard
													key={`${n.at}-${i}`}
													kind={n.kind}
													text={n.text}
													meta={fmtDateTime(n.at)}
												/>
											))}
										</div>
									)}
								</div>
								<FieldStructure
									title="Resolved policy"
									rows={[
										{
											key: "concurrency",
											value: r.policy.concurrency,
											mono: true,
										},
										{
											key: "concurrencyLimit",
											value: r.policy.concurrencyLimit,
											mono: true,
										},
										{
											key: "maxRetries",
											value: r.policy.maxRetries,
											mono: true,
										},
										{ key: "retry", value: r.policy.retry, mono: true },
									]}
								/>
								<div>
									<div className="mb-1.5 text-xs font-medium">
										Events ({r.events.length}) — full log
									</div>
									<ol className="space-y-1 rounded-lg border border-border bg-card px-3 py-2">
										{r.events.map((e, i) => (
											<li
												key={`${e.at}-${i}`}
												className="flex flex-wrap gap-x-3 text-xs"
											>
												<span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
													{fmtDateTime(e.at)}
												</span>
												<span className="text-secondary-foreground">
													{e.text}
												</span>
											</li>
										))}
									</ol>
								</div>
							</div>
						),
					},
				]}
			/>

			{!r.pipeline && restartOpen && (
				<RunConfigDrawer
					probeId={r.probeId}
					kind={r.kind}
					probeModel={r.model ?? probe.data?.model ?? ""}
					open
					onOpenChange={setRestartOpen}
				/>
			)}
		</div>
	);
}
