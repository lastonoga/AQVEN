import {
	AriMeter,
	Card,
	ConfirmActionPopover,
	Drawer,
	EntityHeader,
	GlossaryTerm,
	Grid3,
	KeyValue,
	Meter,
	NaBadge,
	PanelHeading,
	StateBlock,
	Tabs,
	Tip,
	ToneAlert,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldRulesList } from "@/features/shared/partition-section";
import {
	useApiMode,
	useMatrix,
	useRecompute,
	useRunAction,
	useRunControl,
} from "@/lib/api";
import { fmtPct, fmtUsd } from "@/lib/format";
import { matrixProgress } from "@/lib/live";
import { ratioTone, statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type { KpiDescriptor, StabilityReport } from "@aqven/shared";
import { ArrowRight, RotateCw, Square } from "lucide-react";
/**
 * Matrix (/matrix/:id) — R51 section order: header (+freshness/stale strip)
 * → StateBlock status bar directly under it → STATIC infra cards (R32/R34)
 * → decision metrics KPIs (NO Weakest field card, R25) → matching-rules note
 * → Per-field stability with Diagnosis line (R6/R19/R28) → FULL-WIDTH tabs
 * Issues / Fields / Partition / Runs (R20 — step heatmap lives in Runs).
 */
import { useState } from "react";
import { Link, useParams } from "react-router-dom";

import { ScreenSkeleton } from "@/components/layout/app-shell";
import { NotFound, ScreenError, useTabParam } from "@/features/shared/screen";
import { type DecisionKpiDescriptor, decisionKpis } from "./decision-kpis";
import { FieldStabilityCard } from "./field-stability-card";
import { FieldsTab } from "./fields-tab";
import { IssuesTable } from "./issues-tab";
import { PartitionTab } from "./partition-tab";
import { ReferenceInfraCard } from "./reference-card";
import { RunsTab } from "./runs-tab";

const TABS = ["issues", "fields", "partition", "runs"] as const;

function DecisionKpiCard({ kpi }: { kpi: DecisionKpiDescriptor }) {
	const valueText = String(kpi.value);
	return (
		<Card className="h-full min-w-0 gap-0 px-4 py-3.5">
			<div className="text-xs leading-snug font-medium break-words text-secondary-foreground">
				{kpi.termKey ? (
					<GlossaryTerm termKey={kpi.termKey}>{kpi.label}</GlossaryTerm>
				) : (
					kpi.label
				)}
			</div>
			{valueText === "n/a" ? (
				<div className="mt-1.5">
					<NaBadge reason={kpi.secondary ?? "not applicable"} />
				</div>
			) : (
				<div className="mt-1 text-xl leading-tight font-semibold tracking-tight break-words tabular-nums">
					{valueText}
					{kpi.unit && (
						<span className="ml-1 text-[13px] font-normal tracking-normal text-secondary-foreground">
							{kpi.unit}
						</span>
					)}
				</div>
			)}
			{kpi.meter?.kind === "ari" ? (
				<AriMeter value={kpi.meter.value} />
			) : kpi.meter ? (
				<Meter
					value={kpi.meter.value}
					threshold={kpi.meter.threshold}
					tone={
						kpi.meter.value == null
							? "neutral"
							: ratioTone(kpi.meter.value, kpi.meter.threshold)
					}
					label={`${kpi.label}: ${valueText}`}
				/>
			) : null}
			<p className="mt-2 text-[11px] leading-snug break-words text-card-foreground">
				{kpi.explanation}
			</p>
			<div className="mt-1 text-[11px] leading-normal break-words text-secondary-foreground">
				{kpi.secondary}
			</div>
			{kpi.link?.to && (
				<Link
					to={kpi.link.to}
					className="mt-auto inline-flex min-h-6 items-center self-start rounded-sm pt-2 text-left text-[11px] font-medium break-words text-accent underline-offset-3 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
				>
					{kpi.link.label}
				</Link>
			)}
		</Card>
	);
}

function DecisionKpiStrip({ r }: { r: StabilityReport }) {
	return (
		<div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
			{decisionKpis(r).map((kpi) => (
				<DecisionKpiCard key={kpi.termKey} kpi={kpi} />
			))}
		</div>
	);
}

function infraKpis(r: StabilityReport): KpiDescriptor[] {
	return [
		{ label: "Model", value: r.infra.model, text: true, secondary: "LLM" },
		{ label: "Dataset", value: r.infra.datasetLabel, text: true },
		{
			label: "Duration",
			termKey: "duration",
			value: `${Math.round(r.infra.durationMs.total / 1000)}s`,
			secondary: `total, avg ${Math.round(r.infra.durationMs.avg / 1000)}s, min ${Math.round(r.infra.durationMs.min / 1000)}s, max ${Math.round(r.infra.durationMs.max / 1000)}s`,
		},
		{
			label: "Cost",
			termKey: "cost",
			value: fmtUsd(r.infra.costUsd, 4),
			secondary: "sum of attempts",
		},
		{ label: "Retries", value: r.infra.retries, secondary: "llm_retry" },
		{
			label: "Model errors",
			termKey: "attempts",
			value: r.infra.errorAttempts,
			secondary: "failed attempts",
		},
		{
			label: "Cut-offs",
			value: r.infra.runawayAttempts,
			secondary: "finish_reason=length",
		},
		{
			label: "Identical pairs",
			termKey: "exactPairs",
			value: `${r.identicalPairs}/${r.totalPairs}`,
			secondary: "exact item match",
		},
	];
}

export function PerFieldStabilitySection({
	report,
	onInspect,
	onRules,
}: { report: StabilityReport; onInspect: () => void; onRules: () => void }) {
	const fields = report.fieldStability;
	if (fields.length === 0) return null;
	const weakest = fields.reduce((a, b) => (b.mean < a.mean ? b : a));
	const strongest = fields.reduce((a, b) => (b.mean > a.mean ? b : a));
	const allTied = Math.abs(weakest.mean - strongest.mean) < 1e-6;
	const gateThresholds = new Map(
		report.matchingRules.gates.map((g) => [g.field, g.threshold]),
	);
	const mr = report.matchingRules;
	const identityText = mr.identitySource ?? mr.identity;

	return (
		<section className="space-y-[var(--sp-3)]">
			<PanelHeading
				title="Per-field stability"
				subtitle={
					<span>
						Matched 1-to-1 by{" "}
						<span className="font-mono text-foreground">{identityText}</span>
						{mr.gates.length > 0 && (
							<>
								{" "}
								across{" "}
								{mr.gates.map((g, idx) => {
									const tipDetails = [
										g.rule ? `Rule: ${g.rule}` : null,
										g.method && g.method !== g.rule
											? `Method: ${g.method}`
											: null,
									]
										.filter(Boolean)
										.join(" · ");
									const fieldNode = (
										<span className="font-mono text-foreground">
											{g.field}
											{g.threshold < 1 ? ` ≥ ${g.threshold}` : ""}
										</span>
									);
									return (
										<span key={g.field}>
											{idx > 0 ? ", " : ""}
											{tipDetails ? (
												<Tip content={tipDetails}>
													<span
														// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor
														tabIndex={0}
														className="cursor-help underline decoration-dotted decoration-current/45 underline-offset-2"
													>
														{fieldNode}
													</span>
												</Tip>
											) : (
												fieldNode
											)}
										</span>
									);
								})}
							</>
						)}
						{mr.partition && (
							<>
								{" "}
								· grouped by{" "}
								<span className="font-mono text-foreground">
									{mr.partition.clusterBy}
								</span>
							</>
						)}
						{" · average match among present pairs"}
					</span>
				}
				actions={
					<span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-secondary-foreground">
						{allTied ? (
							<span>
								All {fields.length} {fields.length === 1 ? "field" : "fields"}{" "}
								at{" "}
								<b className="text-foreground tabular-nums">
									{fmtPct(weakest.mean, 1)}
								</b>
							</span>
						) : (
							<>
								<span>
									Weakest{" "}
									<b className="font-mono text-accent">{weakest.field}</b>{" "}
									<b className="tabular-nums">{fmtPct(weakest.mean, 1)}</b>
								</span>
								<span>
									Strongest <b className="font-mono">{strongest.field}</b>{" "}
									<b className="tabular-nums">{fmtPct(strongest.mean, 1)}</b>
								</span>
							</>
						)}
						<Button
							data-inline-action=""
							size="xs"
							variant="ghost"
							className="h-5 px-1.5 text-[11px]"
							onClick={onRules}
						>
							Matching rules <ArrowRight aria-hidden />
						</Button>
					</span>
				}
			/>
			{/* @304: two axes per field as separate blocks inside each card.
			    2 columns from md so the axis pair never gets squeezed; 3 on xl. */}
			<Grid3 className="md:grid-cols-2 xl:grid-cols-3">
				{fields.map((f) => (
					<FieldStabilityCard
						key={f.field}
						f={f}
						goldenBound={report.golden.bound}
						isWeakest={
							!allTied && f.field === weakest.field && fields.length > 1
						}
						gateThresholds={gateThresholds}
					/>
				))}
			</Grid3>
			<button
				type="button"
				onClick={onInspect}
				className="cursor-pointer text-[11px] font-medium text-accent underline-offset-3 hover:underline"
			>
				Inspect fields →
			</button>
		</section>
	);
}

export default function MatrixScreen() {
	const { id = "" } = useParams();
	const matrix = useMatrix(id);
	const [tab, setTab] = useTabParam(TABS, "issues");
	const [rulesOpen, setRulesOpen] = useState(false);
	const {
		pending: recomputePending,
		error: recomputeError,
		recompute,
	} = useRecompute();
	const control = useRunControl();
	const mode = useApiMode();
	const { pending: controlPending, error: controlError, act } = useRunAction();

	const r = matrix.data;
	if (matrix.loading) return <ScreenSkeleton />;
	if (matrix.error)
		return <ScreenError error={matrix.error} reload={matrix.reload} />;
	if (!r) return <NotFound what="Matrix" />;

	const status =
		r.rollup.running > 0
			? "running"
			: r.rollup.error > 0
				? "error"
				: r.rollup.runs === 0
					? undefined
					: "done";
	/* R49: immediate action, no drawer. Failure surfaces as data (gap #13). */
	const doRecompute = () => {
		void recompute("matrix", r.id).then((ok) => {
			if (ok) matrix.reload();
		});
	};
	/* §A.5: determinate progress over the matrix repeats (done/total). */
	const prog = matrixProgress(r);
	/* R63: FreshnessStrip already displays the stale badge, stale reasons, and
	   Recompute button — never render a duplicate StateBlock kind="stale". */
	const stateBlock =
		r.rollup.runs === 0 ? (
			<StateBlock
				kind="no-runs"
				hint="Need ≥2 runs on the same dataset — launch a stability matrix from the probe."
				actions={
					<Button size="xs" variant="outline" asChild>
						<Link to={`/probes/${r.probeId}`}>Open probe</Link>
					</Button>
				}
			/>
		) : r.freshness.state === "not_computed" ? (
			<StateBlock
				kind="not_computed"
				actions={
					<Button size="xs" variant="outline" onClick={doRecompute}>
						Recompute
					</Button>
				}
			/>
		) : r.rollup.running > 0 ? (
			<StateBlock
				kind="running"
				pct={prog.pct}
				partial={`${prog.heartbeat} — verdict over finished runs is preliminary`}
			/>
		) : null;

	const onDrawer = (drawerId: string) => {
		if (drawerId === "issues") setTab("issues");
		else if (drawerId === "fields") setTab("fields");
		else if (drawerId === "partition") setTab("partition");
		else if (drawerId === "recompute") doRecompute();
	};

	/* Gap #15 LIVE: real ownership/alive evidence drives the controls. Only
	   UI-owned, alive, non-orphaned running rows can be stopped; failed rows
	   resume through the server (which re-checks durable state per run).
	   External/orphaned rows keep an honest disabled reason — never a fake. */
	const matrixControl = (control.data ?? []).filter((c) => c.matrixId === r.id);
	const stoppable = matrixControl.filter(
		(c) => c.ownership === "ui" && c.alive && !c.orphan,
	);
	const orphaned = matrixControl.filter((c) => c.orphan);
	const external = matrixControl.filter(
		(c) => c.ownership === "external" && !c.orphan,
	);
	const failedRuns = r.runs.filter(
		(row) =>
			statusMeta("run", row.status).tone === "error" &&
			row.supersededBy === undefined,
	);
	const stopDisabled =
		r.rollup.running === 0 ||
		stoppable.length === 0 ||
		controlPending ||
		mode === "mocks";
	const stopTip =
		r.rollup.running === 0
			? "No running runs in this matrix — nothing to stop."
			: mode === "mocks"
				? "Mock mode — run control requires the live API (no process is signalled in mocks)."
				: stoppable.length === 0
					? orphaned.length > 0
						? `${orphaned.length} running row(s) are orphaned — owner process dead, nothing alive to stop.`
						: external.length > 0
							? "Running rows were started outside the UI — no live UI-owned process to stop."
							: "No live UI-owned process for the running rows."
					: undefined;
	const resumeDisabled =
		failedRuns.length === 0 || controlPending || mode === "mocks";
	const resumeTip =
		failedRuns.length === 0
			? "No failed runs to resume."
			: mode === "mocks"
				? "Mock mode — resume requires the live API (no run is relaunched in mocks)."
				: undefined;
	const doStopAll = async () => {
		for (const c of stoppable) {
			const ok = await act(c.runId, "stop");
			if (!ok) return false;
		}
		matrix.reload();
		control.reload();
		return true;
	};
	const doResumeFailed = () => {
		void (async () => {
			for (const row of failedRuns) {
				const ok = await act(row.runId, "resume");
				if (!ok) break;
			}
		})();
	};

	return (
		<div className="space-y-[var(--sp-5)]">
			<EntityHeader
				breadcrumb={[
					{ label: r.probeId, to: `/probes/${r.probeId}` },
					{ label: "stability" },
				]}
				title={r.title}
				uuid={r.id}
				meta={[
					{
						label: "Runs",
						value: <span className="tabular-nums">{r.rollup.runs}</span>,
					},
					{
						label: "Done",
						value: <span className="tabular-nums">{r.rollup.done}</span>,
					},
					...(r.rollup.running > 0
						? [
								{
									label: "Running",
									value: (
										<span className="tabular-nums">{r.rollup.running}</span>
									),
								},
							]
						: []),
					...(r.rollup.error > 0
						? [
								{
									label: "Error",
									value: <span className="tabular-nums">{r.rollup.error}</span>,
								},
							]
						: []),
					/* R72 (owner @101): parallel-reps load profile — honest showcase
					   comparison. K=1 / old reports carry no field → badge hidden. */
					...(r.parallelReps !== undefined && r.parallelReps > 1
						? [
								{
									label: "Load profile",
									value: (
										<Tip content="Parallel load profile: the 429/retry profile differs from sequential — compare matrices launched with the same parallel reps K.">
											{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — the badge itself is not interactive */}
											<span tabIndex={0} className="inline-flex cursor-help">
												<Badge
													variant="outline"
													className="h-4 px-1.5 text-[10px]"
												>
													parallel reps {r.parallelReps}
												</Badge>
											</span>
										</Tip>
									),
								},
							]
						: []),
				]}
				status={status}
				freshness={r.freshness}
				onRecompute={doRecompute}
				recomputePending={recomputePending}
				golden={r.golden}
				headline={r.freshness.state === "stale" ? undefined : r.headline}
				onDrawer={onDrawer}
				stateBlock={stateBlock}
				stateBlockAfterFreshness
				live={matrix}
				primaryAction={
					<>
						<ConfirmActionPopover
							title="Stop all running repeats?"
							description={`Signals ${stoppable.length} live controller/UI-owned repeat(s) in matrix ${r.id} to abort immediately.`}
							confirmLabel={`Stop ${stoppable.length} running`}
							pending={controlPending}
							disabled={stopDisabled}
							disabledReason={stopTip ?? "Stopping…"}
							error={controlError?.message ?? null}
							onConfirm={doStopAll}
						>
							<Button size="sm" variant="outline">
								<Square aria-hidden /> Stop all running
							</Button>
						</ConfirmActionPopover>
						{resumeDisabled ? (
							<Tip content={resumeTip ?? "Resuming…"}>
								{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — a disabled button cannot receive focus itself */}
								<span tabIndex={0} className="inline-flex cursor-not-allowed">
									<Button size="sm" variant="outline" disabled>
										<RotateCw aria-hidden /> Resume failed
									</Button>
								</span>
							</Tip>
						) : (
							<Button size="sm" variant="outline" onClick={doResumeFailed}>
								<RotateCw aria-hidden /> Resume failed
							</Button>
						)}
						<Button size="sm" variant="outline" asChild>
							<Link to={`/probes/${r.probeId}`}>
								Open probe <ArrowRight aria-hidden />
							</Link>
						</Button>
					</>
				}
			/>

			{/* Recompute failure is data (gap #13 endpoint live: gated/conflict errors). */}
			{recomputeError && (
				<ToneAlert tone="error" title="Recompute failed">
					{recomputeError.message}
				</ToneAlert>
			)}
			{/* Run-control refusal is data (gap #15: ownership/alive/durable-state). */}
			{controlError && (
				<ToneAlert tone="error" title="Run control refused">
					{controlError.message}
				</ToneAlert>
			)}

			{/* R58/R86: one compact desktop row; Reference gets a wider slot and carries
			    the complete binding metadata instead of duplicating it in freshness. */}
			<div className="grid grid-cols-3 gap-2 md:grid-cols-5 xl:grid-cols-11">
				<ReferenceInfraCard golden={r.golden} />
				{infraKpis(r).map((kpi) => (
					<Tip
						key={kpi.label}
						content={`${kpi.label}: ${kpi.value}${kpi.secondary ? ` — ${kpi.secondary}` : ""}`}
					>
						<div className="min-w-0 cursor-help rounded-md border border-border bg-card px-2.5 py-2">
							<div className="text-[10px] font-medium text-secondary-foreground">
								{kpi.label}
							</div>
							<div
								className={cn(
									"truncate text-sm font-semibold",
									!kpi.text && "tabular-nums",
								)}
							>
								{kpi.value}
							</div>
						</div>
					</Tip>
				))}
			</div>

			{/* R51: STATIC infra ABOVE the decision metrics KPIs. */}
			<DecisionKpiStrip r={r} />

			<PerFieldStabilitySection
				report={r}
				onInspect={() => setTab("fields")}
				onRules={() => setRulesOpen(true)}
			/>

			<Tabs
				value={tab}
				onChange={setTab}
				items={[
					{
						id: "issues",
						label: "Issues",
						count: r.issues.length,
						content: <IssuesTable report={r} />,
					},
					{
						id: "fields",
						label: "Fields",
						count: r.fieldsData.byItem.length,
						content: <FieldsTab report={r} />,
					},
					{
						id: "partition",
						label: "Partition",
						content: <PartitionTab report={r} />,
					},
					{
						id: "runs",
						label: "Runs",
						count: r.runs.length,
						content: <RunsTab report={r} />,
					},
				]}
			/>

			<Drawer
				open={rulesOpen}
				onOpenChange={setRulesOpen}
				title="Matching rules"
				description="Identity, comparison and field gates"
			>
				<FieldRulesList
					fields={r.matchingRules.gates}
					title="Field gates (AND)"
				/>
				<KeyValue>Identity: {r.matchingRules.identity}</KeyValue>
				{r.matchingRules.identitySource && (
					<KeyValue>Identity source: {r.matchingRules.identitySource}</KeyValue>
				)}
				<KeyValue>Comparison: {r.matchingRules.comparison}</KeyValue>
			</Drawer>
		</div>
	);
}
