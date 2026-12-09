import {
	Drawer,
	KeyValue,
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	CfgCheck,
	CfgInput,
	CfgRow,
	CfgSelect,
	shouldHydrateDrawerSession,
} from "@/features/config/cfg";
import {
	useAcceptPipelineSmoke,
	useApiMode,
	useDatasets,
	useLaunchPipeline,
	usePipelineAcceptance,
} from "@/lib/api";
import { datasetCardOf, fmtDateTime, fmtUsd } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
	PIPELINE_EXECUTION_MODES,
	type PipelineExecutionMode,
	type RunKind,
	STAGE_CHECK_POLICIES,
	type StageCheckPolicy,
} from "@aqven/db/enums";
import type {
	PipelineAcceptanceView,
	PipelineBatchLaunchMode,
	PipelineBatchReadinessReport,
	PipelineDetail,
	PipelineLaunchResult,
} from "@aqven/shared";
import {
	ArrowRight,
	ChevronDown,
	Clock,
	LoaderCircle,
	Play,
	Sparkles,
	Zap,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

export interface PipelineBatchRoiEstimate {
	smokeCostUsd: number;
	smokeItems: number;
	totalItems: number;
	estSyncCostUsd: number;
	estBatchCostUsd: number;
	estSavingsUsd: number;
	recommendation: "sync" | "batch_consideration" | "batch";
}

export function computePipelineBatchRoi(params: {
	latestSmoke: PipelineAcceptanceView["latestSmoke"];
	totalItems: number | null | undefined;
}): PipelineBatchRoiEstimate | null {
	const { latestSmoke, totalItems } = params;
	if (
		!latestSmoke ||
		latestSmoke.itemsTotal <= 0 ||
		latestSmoke.costUsd <= 0 ||
		totalItems == null ||
		!Number.isFinite(totalItems) ||
		totalItems <= 0
	) {
		return null;
	}
	const perItemUsd = latestSmoke.costUsd / latestSmoke.itemsTotal;
	const estSyncCostUsd = perItemUsd * totalItems;
	const estBatchCostUsd = estSyncCostUsd * 0.5;
	const estSavingsUsd = Math.max(0, estSyncCostUsd - estBatchCostUsd);
	const recommendation: PipelineBatchRoiEstimate["recommendation"] =
		estSyncCostUsd < 10
			? "sync"
			: estSyncCostUsd >= 15
				? "batch"
				: "batch_consideration";
	return {
		smokeCostUsd: latestSmoke.costUsd,
		smokeItems: latestSmoke.itemsTotal,
		totalItems,
		estSyncCostUsd,
		estBatchCostUsd,
		estSavingsUsd,
		recommendation,
	};
}

export function PipelineEconomicRoiCard({
	roi,
	batchMode,
}: {
	roi: PipelineBatchRoiEstimate | null;
	batchMode: PipelineBatchLaunchMode;
}) {
	if (!roi) {
		return (
			<div className="rounded-lg border border-border bg-secondary/20 px-3.5 py-2.5 text-xs text-muted-foreground">
				Complete a smoke run with recorded token cost on this dataset to preview
				extrapolated Live Sync vs ~50% Async Batch campaign ROI.
			</div>
		);
	}

	const isBatchSelected = batchMode !== "none";
	return (
		<div className="space-y-2.5 rounded-lg border border-border bg-card p-3.5 text-xs">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="font-semibold text-foreground">
					Economic ROI Extrapolation ({roi.totalItems} items)
				</span>
				<Badge
					variant="outline"
					className={cn(
						"h-5 px-2 text-[10px]",
						roi.recommendation === "sync"
							? TONE_BADGE_SOFT.info
							: TONE_BADGE_SOFT.success,
					)}
				>
					{roi.recommendation === "sync"
						? "Recommended: Live Sync (< $10)"
						: roi.recommendation === "batch"
							? `High-spend batch savings (~${fmtUsd(roi.estSavingsUsd, 2)})`
							: `Moderate batch savings (~${fmtUsd(roi.estSavingsUsd, 2)})`}
				</Badge>
			</div>

			<div className="grid grid-cols-2 gap-2.5">
				<div
					className={cn(
						"rounded-md border px-3 py-2",
						!isBatchSelected
							? "border-accent bg-accent/10"
							: "border-border bg-secondary/20",
					)}
				>
					<div className="flex items-center gap-1.5 text-[11px] font-medium text-secondary-foreground">
						<Zap aria-hidden className="size-3 text-accent" />
						Live Sync (LlmQueue)
					</div>
					<div className="mt-0.5 text-sm font-semibold tabular-nums">
						~{fmtUsd(roi.estSyncCostUsd, 2)}
					</div>
					<div className="text-[10px] text-muted-foreground">
						Immediate live execution
					</div>
				</div>

				<div
					className={cn(
						"rounded-md border px-3 py-2",
						isBatchSelected
							? "border-accent bg-accent/10"
							: "border-border bg-secondary/20",
					)}
				>
					<div className="flex items-center gap-1.5 text-[11px] font-medium text-secondary-foreground">
						<Sparkles aria-hidden className="size-3 text-tone-success" />
						Async Batch (~50% off)
					</div>
					<div className="mt-0.5 text-sm font-semibold tabular-nums">
						~{fmtUsd(roi.estBatchCostUsd, 2)}
					</div>
					<div className="text-[10px] text-muted-foreground">
						Save ~{fmtUsd(roi.estSavingsUsd, 2)} · up to 24h queue window
					</div>
				</div>
			</div>

			<div className="text-[11px] text-muted-foreground">
				Extrapolated from latest smoke ({fmtUsd(roi.smokeCostUsd, 4)} across{" "}
				{roi.smokeItems} {roi.smokeItems === 1 ? "item" : "items"}).
			</div>
		</div>
	);
}

function AcceptPipelineSmokeForm({
	pipelineId,
	datasetRef,
	smokePipelineRunId,
}: {
	pipelineId: string;
	datasetRef: string;
	smokePipelineRunId?: string;
}) {
	const [open, setOpen] = useState(false);
	const [reviewer, setReviewer] = useState("");
	const [rationale, setRationale] = useState("");
	const { pending, error, accept } = useAcceptPipelineSmoke();
	const valid = reviewer.trim().length > 0 && rationale.trim().length > 0;

	if (!open) {
		return (
			<Button
				type="button"
				size="xs"
				variant="outline"
				className="mt-2"
				onClick={() => setOpen(true)}
			>
				Accept latest smoke…
			</Button>
		);
	}

	return (
		<span className="mt-2 block space-y-2 rounded-md border border-border bg-card p-3">
			<span className="block text-xs font-semibold text-foreground">
				Record pipeline smoke acceptance
			</span>
			<span className="block space-y-1">
				<Label htmlFor="pipeline-accept-reviewer" className="text-xs">
					Reviewer
				</Label>
				<Input
					id="pipeline-accept-reviewer"
					value={reviewer}
					onChange={(e) => setReviewer(e.target.value)}
					placeholder="owner name"
					className="h-8 bg-muted text-xs"
				/>
			</span>
			<span className="block space-y-1">
				<Label htmlFor="pipeline-accept-rationale" className="text-xs">
					Rationale
				</Label>
				<Input
					id="pipeline-accept-rationale"
					value={rationale}
					onChange={(e) => setRationale(e.target.value)}
					placeholder="why this pipeline smoke is accepted"
					className="h-8 bg-muted text-xs"
				/>
			</span>
			{error && (
				<span className="block text-xs text-error">{error.message}</span>
			)}
			<span className="flex items-center gap-2">
				<Button
					type="button"
					size="xs"
					disabled={!valid || pending}
					onClick={() => {
						void accept(pipelineId, {
							dataset: datasetRef,
							...(smokePipelineRunId ? { smokePipelineRunId } : {}),
							reviewer: reviewer.trim(),
							rationale: rationale.trim(),
						}).then((ok) => {
							if (ok) setOpen(false);
						});
					}}
				>
					{pending ? "Recording…" : "Record acceptance"}
				</Button>
				<Button
					type="button"
					size="xs"
					variant="ghost"
					onClick={() => setOpen(false)}
				>
					Cancel
				</Button>
			</span>
		</span>
	);
}

export function PipelineGateSection({
	pipelineId,
	datasetRef,
	acceptance,
}: {
	pipelineId: string;
	datasetRef: string;
	acceptance: PipelineAcceptanceView | null;
}) {
	const latestSmoke = acceptance?.latestSmoke ?? null;
	const smokeSatisfied = latestSmoke?.status === "done";
	const accepted = Boolean(acceptance?.accepted);
	const record = acceptance?.record ?? null;

	return (
		<div className="space-y-3">
			{smokeSatisfied && latestSmoke ? (
				<ToneAlert tone="warning" title="Pipeline smoke gate">
					A full campaign requires a <b>done smoke</b> for the current{" "}
					<span className="font-mono text-[11px]">pipeline_hash</span>. Latest
					smoke:{" "}
					<StatusBadge
						domain="pipelineRun"
						value={latestSmoke.status}
						size="xs"
					/>{" "}
					({latestSmoke.itemsTotal}{" "}
					{latestSmoke.itemsTotal === 1 ? "item" : "items"},{" "}
					{fmtUsd(latestSmoke.costUsd, 4)}, {fmtDateTime(latestSmoke.startedAt)}
					) — gate satisfied.
				</ToneAlert>
			) : (
				<ToneAlert tone="error" title="Pipeline smoke gate not satisfied">
					{latestSmoke ? (
						<>
							Latest smoke ({latestSmoke.pipelineRunId.slice(0, 8)}) is{" "}
							<StatusBadge
								domain="pipelineRun"
								value={latestSmoke.status}
								size="xs"
							/>
							. Complete a green smoke for the current{" "}
							<span className="font-mono text-[11px]">pipeline_hash</span> and
							dataset before launching a full campaign.
						</>
					) : (
						<>
							No done smoke for the current{" "}
							<span className="font-mono text-[11px]">pipeline_hash</span> on
							this dataset. Run a synchronous smoke first.
						</>
					)}
				</ToneAlert>
			)}

			{accepted ? (
				<ToneAlert tone="success" title="Owner acceptance gate">
					Latest pipeline smoke has been personally reviewed and <b>accepted</b>
					.
					{record && (
						<span className="mt-2 grid grid-cols-[110px_1fr] gap-x-3 gap-y-1 text-xs">
							<span className="text-muted-foreground">Reviewer</span>
							<span className="font-medium text-foreground">
								{record.reviewer}
							</span>
							<span className="text-muted-foreground">Accepted at</span>
							<span className="text-foreground">
								{fmtDateTime(record.acceptedAt)}
							</span>
							<span className="text-muted-foreground">Smoke campaign</span>
							<span className="font-mono text-[11px] text-foreground">
								{record.smokePipelineRunId.slice(0, 8)}
							</span>
							<span className="text-muted-foreground">Rationale</span>
							<span className="text-foreground">{record.rationale}</span>
						</span>
					)}
				</ToneAlert>
			) : (
				<ToneAlert tone="info" title="Owner acceptance gate">
					Full pipeline campaigns require explicit owner acceptance of the
					latest done smoke. Status: <b>pending</b>.
					{smokeSatisfied && datasetRef && (
						<AcceptPipelineSmokeForm
							pipelineId={pipelineId}
							datasetRef={datasetRef}
							smokePipelineRunId={latestSmoke?.pipelineRunId}
						/>
					)}
				</ToneAlert>
			)}
		</div>
	);
}

const EXECUTION_STRATEGIES: ReadonlyArray<{
	value: PipelineBatchLaunchMode;
	label: string;
	sub: string;
}> = [
	{
		value: "none",
		label: "Live Sync",
		sub: "Immediate real-time execution via LlmBroker",
	},
	{
		value: "detach",
		label: "Async Batch (Detached)",
		sub: "~50% discount · parks in waiting_batch without holding worker",
	},
	{
		value: "attached",
		label: "Async Batch (Attached)",
		sub: "~50% discount · worker stays attached polling batch completion",
	},
];

export function PipelineRunConfigDrawer({
	pipeline,
	kind,
	open,
	onOpenChange,
	batchReadiness,
	onSwitchKind,
	onLaunched,
}: {
	pipeline: PipelineDetail;
	kind: RunKind;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	batchReadiness?: PipelineBatchReadinessReport | null;
	onSwitchKind?: (nextKind: RunKind) => void;
	onLaunched?: (result: PipelineLaunchResult) => void;
}) {
	const datasets = useDatasets({ perPage: 500 });
	const apiMode = useApiMode();
	const launcher = useLaunchPipeline();

	const defaultDataset =
		pipeline.latestRun?.datasetRef ?? datasets.data?.items[0]?.ref ?? "";

	const [datasetRef, setDatasetRef] = useState(defaultDataset);
	const [customDatasetMode, setCustomDatasetMode] = useState(false);
	const [limit, setLimit] = useState("2");
	const [batchMode, setBatchMode] = useState<PipelineBatchLaunchMode>("none");
	const [confirmBatch, setConfirmBatch] = useState(false);
	const [advancedOpen, setAdvancedOpen] = useState(false);
	const [onlyText, setOnlyText] = useState("");
	const [execMode, setExecMode] = useState<string>("__default__");
	const [checkPolicy, setCheckPolicy] = useState<string>("__default__");
	const [modelOverride, setModelOverride] = useState("");
	const [force, setForce] = useState(false);

	const hydratedKeyRef = useRef<string | null>(null);

	useEffect(() => {
		const sessionKey = `${pipeline.id}:${kind}`;
		const ready = Boolean(defaultDataset) || !datasets.loading;
		const decision = shouldHydrateDrawerSession(
			hydratedKeyRef.current,
			sessionKey,
			open,
			ready,
		);
		hydratedKeyRef.current = decision.nextHydratedKey;
		if (!decision.hydrate) return;
		setDatasetRef(defaultDataset);
		setCustomDatasetMode(
			(datasets.data?.items.length ?? 0) === 0 && !defaultDataset,
		);
		setLimit(kind === "smoke" ? "2" : "");
		setBatchMode("none");
		setConfirmBatch(false);
		setAdvancedOpen(false);
		setOnlyText("");
		setExecMode("__default__");
		setCheckPolicy("__default__");
		setModelOverride("");
		setForce(false);
		launcher.clearError();
	}, [
		open,
		pipeline.id,
		kind,
		defaultDataset,
		datasets.loading,
		datasets.data,
		launcher.clearError,
	]);

	const trimmedDataset = datasetRef.trim();
	const acceptanceState = usePipelineAcceptance(pipeline.id, {
		dataset: trimmedDataset,
		pipelineHash: pipeline.hash,
	});
	const acceptance = acceptanceState.data;

	const onlyItems = onlyText
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);

	const limitTrim = limit.trim();
	const limitNum = limitTrim === "" ? undefined : Number(limitTrim);
	const limitValid =
		kind === "smoke"
			? limitNum !== undefined && Number.isInteger(limitNum) && limitNum >= 1
			: limitNum === undefined || (Number.isInteger(limitNum) && limitNum >= 1);

	const effectiveTotalItems =
		onlyItems.length > 0
			? onlyItems.length
			: limitNum !== undefined && Number.isInteger(limitNum) && limitNum > 0
				? acceptance?.datasetItemsTotal != null
					? Math.min(limitNum, acceptance.datasetItemsTotal)
					: limitNum
				: (acceptance?.datasetItemsTotal ?? null);

	const roi = computePipelineBatchRoi({
		latestSmoke: acceptance?.latestSmoke ?? null,
		totalItems: effectiveTotalItems,
	});

	const effectiveBatchMode: PipelineBatchLaunchMode =
		kind === "smoke" ? "none" : batchMode;
	const isAsyncBatch =
		effectiveBatchMode === "detach" || effectiveBatchMode === "attached";
	const batchNotReady = Boolean(
		isAsyncBatch && batchReadiness && !batchReadiness.ready,
	);

	const smokeOk =
		kind !== "full" || acceptance?.latestSmoke?.status === "done" || force;
	const acceptedOk = kind !== "full" || Boolean(acceptance?.accepted) || force;
	const mockNeverLaunches = apiMode === "mocks";

	const launchDisabled =
		!trimmedDataset ||
		!limitValid ||
		!smokeOk ||
		!acceptedOk ||
		batchNotReady ||
		(isAsyncBatch && !confirmBatch) ||
		mockNeverLaunches ||
		launcher.pending;

	const disabledReason = mockNeverLaunches
		? "Mock mode — the mock never launches pipeline campaigns (project rule); use the live API."
		: !trimmedDataset
			? "Select or enter a dataset path."
			: !limitValid
				? "Item limit must be a positive integer."
				: !smokeOk
					? "Pipeline smoke gate not satisfied — run a done smoke for this pipeline_hash + dataset first."
					: !acceptedOk
						? "Owner acceptance pending — accept the latest done smoke before launching a full campaign."
						: batchNotReady
							? "Pipeline failed batch readiness pre-flight checks — inspect Batch readiness tab or use Live Sync."
							: isAsyncBatch && !confirmBatch
								? "Confirm asynchronous provider batch latency & token discount before launching."
								: undefined;

	const handleLaunch = async () => {
		if (launchDisabled) return;
		const res = await launcher.launchPipeline(pipeline.id, {
			dataset: trimmedDataset,
			kind,
			...(limitNum !== undefined ? { limit: limitNum } : {}),
			...(onlyItems.length > 0 ? { only: onlyItems } : {}),
			batchMode: effectiveBatchMode,
			...(isAsyncBatch ? { confirmBatch } : {}),
			...(execMode !== "__default__"
				? { mode: execMode as PipelineExecutionMode }
				: {}),
			...(checkPolicy !== "__default__"
				? { onCheckFail: checkPolicy as StageCheckPolicy }
				: {}),
			...(modelOverride.trim() ? { modelOverride: modelOverride.trim() } : {}),
			...(force ? { force: true } : {}),
		});
		if (res) {
			onOpenChange(false);
			onLaunched?.(res);
		}
	};

	const datasetOptions = (() => {
		const items = datasets.data?.items ?? [];
		const mapped = items.map((d) => {
			const c = datasetCardOf(d);
			return {
				value: d.ref,
				label: c.source ? `${c.name} (${c.source})` : c.name,
			};
		});
		if (trimmedDataset && !mapped.some((o) => o.value === trimmedDataset)) {
			mapped.unshift({ value: trimmedDataset, label: trimmedDataset });
		}
		return mapped;
	})();

	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			title={
				kind === "smoke"
					? `Run pipeline smoke · ${pipeline.id}`
					: `Launch full campaign · ${pipeline.id}`
			}
			description={
				kind === "smoke"
					? "Synchronous pre-flight smoke verification across all pipeline stages"
					: "Production multi-stage campaign configuration, gates, and Sync vs Async Batch ROI"
			}
			className="sm:max-w-xl"
			footer={
				<div className="flex flex-wrap items-center gap-2">
					{launchDisabled && disabledReason ? (
						<Tip content={disabledReason}>
							{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor for disabled button */}
							<span tabIndex={0} className="inline-flex cursor-not-allowed">
								<Button size="sm" disabled>
									{launcher.pending ? (
										<LoaderCircle
											aria-hidden
											className="size-3.5 animate-spin"
										/>
									) : (
										<Play aria-hidden className="size-3.5" />
									)}
									{launcher.pending
										? "Submitting…"
										: kind === "smoke"
											? "Run smoke"
											: isAsyncBatch
												? "Launch batch campaign"
												: "Launch campaign"}
								</Button>
							</span>
						</Tip>
					) : (
						<Button
							size="sm"
							disabled={launchDisabled}
							onClick={() => void handleLaunch()}
						>
							{launcher.pending ? (
								<LoaderCircle aria-hidden className="size-3.5 animate-spin" />
							) : (
								<Play aria-hidden className="size-3.5" />
							)}
							{launcher.pending
								? "Submitting…"
								: kind === "smoke"
									? "Run smoke"
									: isAsyncBatch
										? "Launch batch campaign"
										: "Launch campaign"}
						</Button>
					)}
					{onSwitchKind && (
						<Button
							type="button"
							size="sm"
							variant="outline"
							onClick={() => onSwitchKind(kind === "smoke" ? "full" : "smoke")}
						>
							{kind === "smoke" ? "Switch to full…" : "Run smoke instead"}{" "}
							<ArrowRight aria-hidden />
						</Button>
					)}
					<KeyValue>POST /api/pipelines/:id/run</KeyValue>
				</div>
			}
		>
			<div className="space-y-4">
				{launcher.error && (
					<ToneAlert tone="error" title="Pipeline launch refused">
						{launcher.error.message}
					</ToneAlert>
				)}

				{kind === "full" && (
					<PipelineGateSection
						pipelineId={pipeline.id}
						datasetRef={trimmedDataset}
						acceptance={acceptance}
					/>
				)}

				<div className="space-y-[var(--sp-4)]">
					<CfgRow
						label="Dataset"
						required
						hint={
							<span className="inline-flex items-center gap-2">
								<span>
									CLI --dataset
									{acceptance?.datasetItemsTotal != null
										? ` · ${acceptance.datasetItemsTotal} total items`
										: ""}
								</span>
								{datasetOptions.length > 0 && (
									<button
										type="button"
										onClick={() => setCustomDatasetMode((prev) => !prev)}
										className="font-medium text-accent underline-offset-2 hover:underline"
									>
										{customDatasetMode ? "Choose existing" : "Custom path"}
									</button>
								)}
							</span>
						}
					>
						{customDatasetMode || datasetOptions.length === 0 ? (
							<CfgInput
								value={datasetRef}
								onChange={(e) => setDatasetRef(e.target.value)}
								placeholder="datasets/items.json"
								aria-label="Dataset path"
							/>
						) : (
							<CfgSelect
								ariaLabel="Dataset"
								value={datasetRef}
								onChange={setDatasetRef}
								options={datasetOptions}
							/>
						)}
					</CfgRow>

					{kind === "smoke" ? (
						<>
							<CfgRow
								label="Smoke items (N)"
								required
								hint="CLI --smoke N: synchronous verification items"
							>
								<CfgInput
									type="number"
									min={1}
									value={limit}
									onChange={(e) => setLimit(e.target.value)}
									aria-label="Smoke item limit"
									className="w-28"
								/>
							</CfgRow>
							<CfgRow
								label="Execution"
								hint="Smoke runs never use async batch queues"
							>
								<KeyValue className="inline-flex items-center gap-1.5 text-foreground">
									<Zap aria-hidden className="size-3.5 text-accent" />
									Live Sync (immediate)
								</KeyValue>
							</CfgRow>
						</>
					) : (
						<>
							<CfgRow
								label="Execution strategy"
								hint="Compare immediate LlmBroker throughput against ~50% async batch discount"
							>
								<div className="space-y-1.5">
									{EXECUTION_STRATEGIES.map((st) => {
										const selected = batchMode === st.value;
										const strategyDisabled =
											st.value !== "none" &&
											Boolean(batchReadiness && !batchReadiness.ready);
										return (
											<button
												key={st.value}
												type="button"
												disabled={strategyDisabled}
												onClick={() => {
													setBatchMode(st.value);
													if (st.value === "none") setConfirmBatch(false);
												}}
												className={cn(
													"flex w-full items-start justify-between gap-2 rounded-md border px-3 py-2 text-left text-xs transition-colors",
													selected
														? "border-accent bg-accent/10"
														: "border-border bg-muted/40 hover:border-border/80",
													strategyDisabled && "cursor-not-allowed opacity-55",
												)}
											>
												<div>
													<div className="font-semibold text-foreground">
														{st.label}
													</div>
													<div className="text-[11px] text-muted-foreground">
														{st.sub}
													</div>
												</div>
												{st.value !== "none" && (
													<Badge
														variant="outline"
														className={cn(
															"h-4 shrink-0 px-1.5 text-[10px]",
															strategyDisabled
																? TONE_BADGE_SOFT.error
																: TONE_BADGE_SOFT.success,
														)}
													>
														{strategyDisabled ? "not ready" : "~50% off"}
													</Badge>
												)}
											</button>
										);
									})}
								</div>
							</CfgRow>

							<PipelineEconomicRoiCard
								roi={roi}
								batchMode={effectiveBatchMode}
							/>

							{batchNotReady && batchReadiness && (
								<ToneAlert tone="error" title="Pipeline is not batch-ready">
									{batchReadiness.issues.find((i) => i.severity === "error")
										?.message ??
										"Configure batch.transports in aqven.config.ts or inspect the Batch readiness tab."}
								</ToneAlert>
							)}

							{isAsyncBatch && (
								<div className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs">
									<div className="mb-2 flex items-center gap-1.5 font-semibold text-foreground">
										<Clock aria-hidden className="size-3.5 text-warning" />
										Async Batch Confirmation Gate
									</div>
									<CfgCheck
										id="pipeline-confirm-batch"
										checked={confirmBatch}
										onChange={setConfirmBatch}
										label="I confirm asynchronous provider batch execution (up to 24h queue window vs immediate Live Sync)"
									/>
								</div>
							)}
						</>
					)}

					<Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
						<CollapsibleTrigger asChild>
							<button
								type="button"
								className="flex w-full items-center justify-between rounded-md border border-border bg-secondary/20 px-3 py-2 text-xs font-medium text-secondary-foreground transition-colors hover:text-foreground"
							>
								<span>Advanced overrides</span>
								<ChevronDown
									aria-hidden
									className={cn(
										"size-3.5 transition-transform",
										advancedOpen && "rotate-180",
									)}
								/>
							</button>
						</CollapsibleTrigger>
						<CollapsibleContent className="mt-3 space-y-3 rounded-md border border-border bg-card/50 p-3">
							{kind === "full" && (
								<CfgRow
									label="Item cap"
									hint="Optional --limit N subset cap on full run"
								>
									<CfgInput
										type="number"
										min={1}
										value={limit}
										onChange={(e) => setLimit(e.target.value)}
										placeholder="(all dataset items)"
										aria-label="Full item cap"
										className="w-36"
									/>
								</CfgRow>
							)}

							<CfgRow
								label="Only item keys"
								hint="CLI --only: comma-separated item keys"
							>
								<CfgInput
									value={onlyText}
									onChange={(e) => setOnlyText(e.target.value)}
									placeholder="item-1, item-2 (optional)"
									aria-label="Only item keys"
								/>
							</CfgRow>

							<CfgRow
								label="Execution mode"
								hint={`Pipeline default: ${pipeline.mode}`}
							>
								<CfgSelect
									ariaLabel="Execution mode"
									value={execMode}
									onChange={setExecMode}
									options={[
										{
											value: "__default__",
											label: `(pipeline default) ${pipeline.mode}`,
										},
										...PIPELINE_EXECUTION_MODES.map((m) => ({
											value: m,
											label: m,
										})),
									]}
								/>
							</CfgRow>

							<CfgRow
								label="Stage check gate"
								hint={`Pipeline default: ${pipeline.onCheckFail}`}
							>
								<CfgSelect
									ariaLabel="Stage check policy"
									value={checkPolicy}
									onChange={setCheckPolicy}
									options={[
										{
											value: "__default__",
											label: `(pipeline default) ${pipeline.onCheckFail}`,
										},
										...STAGE_CHECK_POLICIES.map((pol) => ({
											value: pol,
											label: pol,
										})),
									]}
								/>
							</CfgRow>

							<CfgRow
								label="Model override"
								hint="CLI --model: overrides stage models for this launch"
							>
								<CfgInput
									value={modelOverride}
									onChange={(e) => setModelOverride(e.target.value)}
									placeholder="(stage defaults)"
									aria-label="Model override"
								/>
							</CfgRow>

							{kind === "full" && (
								<CfgRow
									label="Force"
									hint="Bypasses smoke & acceptance gate (owner approval required)"
								>
									<CfgCheck
										id="pipeline-cfg-force"
										checked={force}
										onChange={setForce}
										label="bypass smoke & acceptance gates (--force)"
									/>
								</CfgRow>
							)}
						</CollapsibleContent>
					</Collapsible>
				</div>
			</div>
		</Drawer>
	);
}
