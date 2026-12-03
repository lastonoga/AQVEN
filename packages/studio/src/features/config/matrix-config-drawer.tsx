import { Drawer, KeyValue, Tip, ToneAlert } from "@/components/core";
import { Button } from "@/components/ui/button";
import { ScreenError } from "@/features/shared/screen";
import {
	useApiMode,
	useDatasets,
	useLaunchMatrix,
	useMatrixConfig,
} from "@/lib/api";
import { datasetCardOf } from "@/lib/format";
import type { MatrixConfigOptions } from "@aqven/shared";
import { ArrowRight, Rocket } from "lucide-react";
/**
 * MatrixConfigDrawer — CLI `aqven stabilize` options as a form (R38).
 * dataset / repeats 2..100 (default 10, ICC 8–16) / concurrency / retry /
 * model / variant overrides; matrixId auto-gen preview; owner acceptance
 * gate (Launch disabled until accepted). The mock NEVER launches.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
	AcceptanceGateAlert,
	CONCURRENCY_OPTIONS,
	CfgInput,
	CfgRow,
	CfgSelect,
	RETRY_OPTIONS,
} from "./cfg";
import { parseVariant } from "./run-config-drawer";

export function MatrixConfigDrawer({
	probeId,
	probeModel,
	existingMatrixId,
	open,
	onOpenChange,
}: {
	probeId: string;
	probeModel: string;
	existingMatrixId?: string | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const config = useMatrixConfig(probeId);
	const datasets = useDatasets({ perPage: 500 });
	const mode = useApiMode();
	const opts = config.data;

	const [datasetRef, setDatasetRef] = useState("");
	const [repeats, setRepeats] = useState("10");
	const [parallelReps, setParallelReps] = useState("1");
	const [concurrency, setConcurrency] = useState("safe");
	const [manualN, setManualN] = useState("4");
	const [retry, setRetry] = useState("standard");
	const [model, setModel] = useState("");
	const [variantText, setVariantText] = useState("");

	useEffect(() => {
		if (!opts) return;
		setDatasetRef(opts.datasetRef);
		setRepeats(String(opts.repeats));
		setParallelReps(String(opts.parallelReps ?? 1));
		setConcurrency(
			opts.concurrency.startsWith("manual:") ? "manual" : opts.concurrency,
		);
		setManualN(
			opts.concurrency.startsWith("manual:") ? opts.concurrency.slice(7) : "4",
		);
		setRetry(opts.retry);
		setModel(opts.modelOverride ?? "");
		setVariantText(
			opts.variantOverrides
				? Object.entries(opts.variantOverrides)
						.map(([k, v]) => `${k}=${v}`)
						.join(",")
				: "",
		);
	}, [opts]);

	const variant = parseVariant(variantText);
	const repsNum = Number(repeats);
	const repsValid = Number.isInteger(repsNum) && repsNum >= 2 && repsNum <= 100;
	const parallelNum = Number(parallelReps);
	const parallelValid =
		Number.isInteger(parallelNum) && parallelNum >= 1 && parallelNum <= 10;
	const manualValid =
		concurrency !== "manual" ||
		(Number.isInteger(Number(manualN)) && Number(manualN) >= 1);
	const accepted = opts?.ownerAcceptance.accepted ?? false;
	const {
		pending: launchPending,
		error: launchError,
		launchMatrix,
	} = useLaunchMatrix();
	/* Gap #14 LIVE: Launch POSTs MatrixConfigOptions; the server validates
	   (repeats 2..100) and gates smoke + owner acceptance (403 + reason) BEFORE
	   any spawn. Mock mode never launches (project rule). */
	const mockNeverLaunches = mode === "mocks";
	const launchDisabled =
		!opts ||
		!accepted ||
		!repsValid ||
		!parallelValid ||
		!manualValid ||
		!!variant.error ||
		mockNeverLaunches ||
		launchPending;
	const disabledReason = !accepted
		? "Owner acceptance pending — Launch is disabled until the owner accepts the latest smoke for this probe+dataset."
		: mockNeverLaunches
			? "Mock mode — the mock never launches a stability matrix (project rule); use the live API."
			: !repsValid
				? "Repeats must be an integer 2..100."
				: !parallelValid
					? "Parallel reps must be an integer 1..10."
					: !manualValid
						? "Manual concurrency must be a positive integer."
						: variant.error
							? variant.error
							: undefined;
	const doLaunch = () => {
		if (!opts || launchDisabled) return;
		const config: MatrixConfigOptions = {
			datasetRef,
			repeats: repsNum,
			// K=1 omits the field → the launch body stays byte-identical to
			// the sequential form (owner @101).
			...(parallelNum > 1 ? { parallelReps: parallelNum } : {}),
			concurrency: (concurrency === "manual"
				? `manual:${Number(manualN)}`
				: concurrency) as MatrixConfigOptions["concurrency"],
			retry: retry as MatrixConfigOptions["retry"],
			...(model.trim() ? { modelOverride: model.trim() } : {}),
			...(variant.variant ? { variantOverrides: variant.variant } : {}),
			matrixIdPreview: opts.matrixIdPreview,
			ownerAcceptance: opts.ownerAcceptance,
		};
		void launchMatrix(probeId, config).then((ok) => {
			if (ok) onOpenChange(false);
		});
	};

	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			title="Configure stability matrix"
			description="Stability matrix configuration options and launch gates"
			footer={
				<div className="flex flex-wrap items-center gap-2">
					{launchDisabled && disabledReason ? (
						<Tip content={disabledReason}>
							{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — a disabled button cannot receive focus itself */}
							<span tabIndex={0} className="inline-flex cursor-not-allowed">
								<Button size="sm" disabled>
									<Rocket aria-hidden />{" "}
									{launchPending ? "Launching…" : "Launch stability matrix"}
								</Button>
							</span>
						</Tip>
					) : (
						<Button size="sm" disabled={launchDisabled} onClick={doLaunch}>
							<Rocket aria-hidden /> Launch stability matrix
						</Button>
					)}
					{existingMatrixId && (
						<Button size="sm" variant="outline" asChild>
							<Link to={`/matrix/${encodeURIComponent(existingMatrixId)}`}>
								View existing matrix <ArrowRight aria-hidden />
							</Link>
						</Button>
					)}
				</div>
			}
		>
			{config.error && (
				<ScreenError error={config.error} reload={config.reload} />
			)}
			{launchError && (
				<ToneAlert tone="error" title="Launch refused">
					{launchError.message}
				</ToneAlert>
			)}
			{opts && (
				<>
					<p className="text-xs text-secondary-foreground">
						N identical full runs of one version + a cross-run report. matrixId
						auto-generated:{" "}
						<span className="font-mono text-[11px] text-foreground">
							{opts.matrixIdPreview}
						</span>
					</p>
					<div className="space-y-[var(--sp-4)]">
						<CfgRow
							label="Dataset"
							required
							hint={
								datasets.data &&
								datasets.data.total > datasets.data.items.length
									? `required (CLI --dataset) · showing ${datasets.data.items.length} of ${datasets.data.total} datasets`
									: "required (CLI --dataset)"
							}
						>
							<CfgSelect
								ariaLabel="Dataset"
								value={datasetRef}
								onChange={setDatasetRef}
								options={(() => {
									const items = datasets.data?.items ?? [];
									const mapped = items.map((d) => {
										const c = datasetCardOf(d);
										return {
											value: d.ref,
											label: c.source ? `${c.name} (${c.source})` : c.name,
										};
									});
									if (
										datasetRef &&
										!mapped.some((o) => o.value === datasetRef)
									) {
										mapped.unshift({ value: datasetRef, label: datasetRef });
									}
									return mapped;
								})()}
							/>
						</CfgRow>
						<CfgRow
							label="Repeats (N)"
							hint="CLI -n: integer 2..100, default 10; ICC convergence 8–16 for structural tasks"
						>
							<CfgInput
								type="number"
								min={2}
								max={100}
								value={repeats}
								onChange={(e) => setRepeats(e.target.value)}
								aria-label="Repeats"
								className="w-24"
							/>
						</CfgRow>
						<CfgRow
							label="Parallel reps (K)"
							hint="CLI --parallel-reps: integer 1..10, default 1 = sequential; bounded 429-aware adaptive pool in one process"
						>
							<CfgInput
								type="number"
								min={1}
								max={10}
								value={parallelReps}
								onChange={(e) => setParallelReps(e.target.value)}
								aria-label="Parallel reps"
								className="w-24"
							/>
						</CfgRow>
						<CfgRow
							label="Concurrency"
							hint="CLI --concurrency: max | safe | sequential | manual:N"
						>
							<div className="flex gap-2">
								<CfgSelect
									ariaLabel="Concurrency"
									value={concurrency}
									onChange={setConcurrency}
									options={CONCURRENCY_OPTIONS}
								/>
								{concurrency === "manual" && (
									<CfgInput
										type="number"
										min={1}
										value={manualN}
										onChange={(e) => setManualN(e.target.value)}
										aria-label="Manual concurrency N"
										className="w-20"
									/>
								)}
							</div>
						</CfgRow>
						<CfgRow
							label="Retry"
							hint="CLI --retry: standard | aggressive | none"
						>
							<CfgSelect
								ariaLabel="Retry"
								value={retry}
								onChange={setRetry}
								options={RETRY_OPTIONS}
							/>
						</CfgRow>
						<CfgRow
							label="Model override"
							hint="CLI --model: overrides the probe model"
						>
							<CfgInput
								value={model}
								onChange={(e) => setModel(e.target.value)}
								placeholder={`(probe default) ${probeModel}`}
								aria-label="Model override"
							/>
						</CfgRow>
						<CfgRow
							label="Variant overrides"
							hint={
								variant.error ??
								"per-cell variant coordinates (rep is set automatically)"
							}
						>
							<CfgInput
								value={variantText}
								onChange={(e) => setVariantText(e.target.value)}
								placeholder="k=v,k=v"
								aria-label="Variant overrides"
							/>
						</CfgRow>
						<CfgRow
							label="matrixId"
							hint="auto-generated from probe + timestamp"
						>
							<KeyValue className="font-mono text-[11px] text-foreground">
								{opts.matrixIdPreview}
							</KeyValue>
						</CfgRow>
					</div>
					<AcceptanceGateAlert
						accepted={accepted}
						what="a stability matrix"
						record={opts.ownerAcceptance.record}
						probeId={probeId}
						datasetRef={opts.datasetRef}
					/>
				</>
			)}
		</Drawer>
	);
}
