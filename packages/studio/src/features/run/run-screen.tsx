import {
	EntityHeader,
	FieldStructure,
	KeyValue,
	NoteCard,
	StateBlock,
	Tabs,
	Tip,
	ToneAlert,
} from "@/components/core";
import { Button } from "@/components/ui/button";
import { ChecksTable } from "@/features/shared/checks-table";
import { fmtDateTime, fmtNumber } from "@/lib/format";
import { glossaryEntry } from "@/lib/glossary";
import { LazyJsonViewer } from "@/lib/lazy-body";
import { runProgress } from "@/lib/live";
import {
	datasetCardForLabel,
	useApiMode,
	useProbeRuns,
	useRecompute,
	useRun,
	useRunAction,
} from "@/mocks";
import type { MetricValue } from "@aqven/shared";
import { ArrowRight, FileText, GitCompareArrows, RotateCw } from "lucide-react";
/**
 * Run (/runs/:id) — unified EntityHeader with golden KPIs lifted into the
 * header (R4); tabs Steps / Result / Golden / Input & files / Events &
 * policy. Steps is a TABLE (no workflow graph here, R22); «Open stability
 * matrix →» is the run→matrix entry (R31). States are data variants.
 */
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { ScreenSkeleton } from "@/components/layout/app-shell";
import { RunConfigDrawer } from "@/features/config/run-config-drawer";
import { NotFound, ScreenError, useTabParam } from "@/features/shared/screen";
import { GoldenTab } from "./golden-tab";
import { StepsTab } from "./steps-tab";

const TABS = ["steps", "result", "golden", "input", "events"] as const;

function MetricStructure({ metrics }: { metrics: MetricValue[] }) {
	return (
		<div className="space-y-2">
			{metrics.map((m) => {
				/* Data-first EN name + UI glossary term (§8.10) — no fabricated
				   display metadata. errorRate is vacuumuous for non-batch probes
				   (total=0): render «n/a», never as a quality signal (§8.4). */
				const label = glossaryEntry(m.name).label;
				if (typeof m.value === "number") {
					return (
						<FieldStructure
							key={m.name}
							title={label}
							rows={[{ key: m.name, value: fmtNumber(m.value), mono: true }]}
						/>
					);
				}
				if (m.name === "errorRate" && m.value.total === 0) {
					return (
						<FieldStructure
							key={m.name}
							title={label}
							rows={[{ key: "value", value: "n/a (no batch items)" }]}
						/>
					);
				}
				return (
					<FieldStructure
						key={m.name}
						title={label}
						rows={Object.entries(m.value).map(([key, value]) => ({
							key,
							value:
								typeof value === "number" ? fmtNumber(value) : String(value),
							mono: true,
						}))}
					/>
				);
			})}
		</div>
	);
}

export default function RunScreen() {
	const { id = "" } = useParams();
	const navigate = useNavigate();
	const run = useRun(id);
	const siblings = useProbeRuns(run.data?.probeId ?? "", {
		page: 1,
		perPage: 50,
	});
	const [tab, setTab] = useTabParam(TABS, "steps");
	const {
		pending: recomputePending,
		error: recomputeError,
		recompute,
	} = useRecompute();
	/* R76: Resume from the failed step — the SAME control the matrix uses
	   (useRunAction); refusals are data (409 disabledReason), never a fake
	   success. Availability comes from the run DTO (the server guard). */
	const { pending: controlPending, error: controlError, act } = useRunAction();
	const mode = useApiMode();
	const [resumeLaunched, setResumeLaunched] = useState(false);
	const [restartOpen, setRestartOpen] = useState(false);

	const r = run.data;
	const prev = r
		? ((siblings.data?.items ?? []).find(
				(x) =>
					x.id !== r.id && Date.parse(x.startedAt) < Date.parse(r.startedAt),
			) ?? null)
		: null;

	if (run.loading) return <ScreenSkeleton />;
	if (run.error) return <ScreenError error={run.error} reload={run.reload} />;
	if (!r) return <NotFound what="Run" />;

	const live = r.status === "running" || r.status === "evaluating";
	const dsCard = datasetCardForLabel(r.datasetLabel);
	/* §A.5: determinate progress from steps done/total + heartbeat; the
	   backend progress field (gap #16) wins when present. Updates arrive
	   by polling — no page reload (Phase D). */
	const prog = runProgress(r);
	/* R49: immediate action, no drawer. Failure surfaces as data (gap #13). */
	const doRecompute = () => {
		void recompute("run_golden", r.id).then((ok) => {
			if (ok) run.reload();
		});
	};
	/* Owner @564: the hardcoded extract/evaluate/checks phase strip was a
	   fabricated abstraction — the Steps table already shows the REAL steps
	   (running/success). Running state = determinate progress + heartbeat only. */
	const stateBlock = live ? (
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
	) : r.status === "error" || r.status === "aborted" ? (
		<StateBlock
			kind="error"
			reason={r.headlineVerdict?.sentence}
			actions={
				<>
					{/* R76: Resume from the failed step (control resume) — the
					    DTO carries the server guard's availability/reason;
					    absent field (old API / healthy run) → no button. */}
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
					<Button
						size="xs"
						variant="outline"
						onClick={() => setRestartOpen(true)}
					>
						Restart as new run
					</Button>
				</>
			}
		/>
	) : r.freshness?.state === "not_computed" ? (
		<StateBlock
			kind="not_computed"
			actions={
				<Button size="xs" variant="outline" onClick={doRecompute}>
					Recompute
				</Button>
			}
		/>
	) : !r.golden.bound ? (
		<StateBlock
			kind="no-reference"
			actions={
				<Button size="xs" variant="outline" asChild>
					<Link to={`/golden/${r.probeId}`}>Bind golden</Link>
				</Button>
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

	return (
		<div className="space-y-[var(--sp-5)]">
			<EntityHeader
				breadcrumb={[
					{ label: "Overview", to: "/" },
					{ label: r.probeId, to: `/probes/${r.probeId}` },
					{ label: `Run ${r.shortId}` },
				]}
				title={`Run ${r.shortId}`}
				uuid={r.id}
				meta={[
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
						value: <span className="font-mono text-[11px]">{r.probeHash}</span>,
					},
					{ label: "Started", value: fmtDateTime(r.startedAt) },
					...(r.rep != null
						? [{ label: "Repeat", value: `rep ${r.rep}` }]
						: []),
				]}
				dataset={{ name: dsCard.name, source: dsCard.source, ref: dsCard.ref }}
				status={r.status}
				kind={r.kind}
				freshness={r.freshness}
				onRecompute={doRecompute}
				recomputePending={recomputePending}
				golden={r.golden}
				headline={r.headlineVerdict}
				kpis={r.qualityKpis}
				secondary={r.processKpis}
				onDrawer={onDrawer}
				stateBlock={stateBlock}
				live={run}
				primaryAction={
					<>
						<Button
							size="sm"
							onClick={() =>
								navigate(
									prev
										? `/compare?a=${prev.id}&b=${r.id}`
										: `/compare?a=${r.id}`,
								)
							}
						>
							<GitCompareArrows aria-hidden /> Compare previous
							{prev ? ` ${prev.shortId}` : ""}
						</Button>
						{r.matrixId && (
							<Button size="sm" variant="outline" asChild>
								<Link to={`/matrix/${encodeURIComponent(r.matrixId)}`}>
									Open stability matrix <ArrowRight aria-hidden />
								</Link>
							</Button>
						)}
					</>
				}
			/>

			{/* Recompute failure is data (gap #13 endpoint live: gated/conflict errors). */}
			{recomputeError && (
				<ToneAlert tone="error" title="Recompute failed">
					{recomputeError.message}
				</ToneAlert>
			)}
			{/* R76: run-control refusal is data (gap #15: durable-state guards). */}
			{controlError && (
				<ToneAlert tone="error" title="Run control refused">
					{controlError.message}
				</ToneAlert>
			)}
			{resumeLaunched && (
				<ToneAlert tone="success" title="Resume launched">
					The recovered run appears in the probe's run list.{" "}
					<Link
						to={`/probes/${r.probeId}`}
						className="font-medium text-accent underline-offset-3 hover:underline"
					>
						Open probe
					</Link>
				</ToneAlert>
			)}

			{/* R48/R50: never repeat the verdict sentence verbatim below the header. */}
			{r.summary && !r.headlineVerdict?.sentence.includes(r.summary) && (
				<p className="text-[13px] text-secondary-foreground">{r.summary}</p>
			)}

			<Tabs
				value={tab}
				onChange={setTab}
				items={[
					{
						id: "steps",
						label: "Steps",
						count: r.steps.length,
						content: (
							<StepsTab
								steps={r.steps}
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
									<LazyJsonViewer
										data={r.resultJson}
										title="result.json"
										defaultOpen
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
					{
						id: "golden",
						label: "Golden",
						content: <GoldenTab run={r} onRecompute={doRecompute} />,
					},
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
								{r.notes.length > 0 && (
									<div className="space-y-2">
										{r.notes.map((n) => (
											<NoteCard
												key={n.at}
												kind={n.kind}
												text={n.text}
												meta={fmtDateTime(n.at)}
											/>
										))}
									</div>
								)}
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

			<RunConfigDrawer
				probeId={r.probeId}
				kind="full"
				probeModel={r.probeHash}
				open={restartOpen}
				onOpenChange={setRestartOpen}
			/>
		</div>
	);
}
