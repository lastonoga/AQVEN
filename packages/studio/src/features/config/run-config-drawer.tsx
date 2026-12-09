import { Drawer, KeyValue, Tip, ToneAlert } from "@/components/core";
import { Button } from "@/components/ui/button";
import { ScreenError } from "@/features/shared/screen";
import {
	useAcceptance,
	useApiMode,
	useDatasets,
	useLaunchRun,
	useRunConfig,
} from "@/lib/api";
import { datasetCardOf } from "@/lib/format";
import { RUN_STATUSES, type RunKind, isOneOf } from "@aqven/db/enums";
import type { RunConfigOptions, Variant } from "@aqven/shared";
import { ArrowRight, Play } from "lucide-react";
/**
 * RunConfigDrawer — CLI `aqven run` options as a form (R38).
 * Fields from RunConfigOptions; smoke gate + owner acceptance gate as data.
 * Launch stays disabled until the owner accepts the latest smoke; the mock
 * NEVER launches a run. «Stability matrix instead →» switches to the matrix
 * config drawer (same level, not nested).
 */
import { useEffect, useRef, useState } from "react";
import {
	AcceptanceGateAlert,
	CfgCheck,
	CfgInput,
	CfgRow,
	CfgSelect,
	RETRY_OPTIONS,
	SmokeGateAlert,
	shouldHydrateDrawerSession,
} from "./cfg";

export function parseVariant(text: string): {
	variant?: Variant;
	error?: string;
} {
	const trimmed = text.trim();
	if (!trimmed) return {};
	const out: Variant = {};
	for (const part of trimmed.split(",")) {
		const eq = part.indexOf("=");
		if (eq <= 0)
			return {
				error: `Invalid variant segment «${part.trim()}» — expected k=v`,
			};
		const key = part.slice(0, eq).trim();
		const raw = part.slice(eq + 1).trim();
		if (!key || !raw)
			return { error: `Empty key or value in «${part.trim()}»` };
		const num = Number(raw);
		out[key] = Number.isFinite(num) && raw !== "" ? num : raw;
	}
	return { variant: out };
}

export function RunConfigDrawer({
	probeId,
	kind,
	probeModel,
	open,
	onOpenChange,
	onSwitchToMatrix,
}: {
	probeId: string;
	kind: RunKind;
	probeModel: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onSwitchToMatrix?: () => void;
}) {
	const config = useRunConfig(probeId, kind);
	const datasets = useDatasets({ perPage: 500 });
	const mode = useApiMode();
	const opts = config.data;

	const [datasetRef, setDatasetRef] = useState("");
	const [limit, setLimit] = useState("10");
	const [model, setModel] = useState("");
	const [retry, setRetry] = useState("standard");
	const [matrixId, setMatrixId] = useState("");
	const [variantText, setVariantText] = useState("");
	const [force, setForce] = useState(false);
	const hydratedKeyRef = useRef<string | null>(null);

	useEffect(() => {
		const sessionKey = `${probeId}:${kind}`;
		const decision = shouldHydrateDrawerSession(
			hydratedKeyRef.current,
			sessionKey,
			open,
			Boolean(opts),
		);
		hydratedKeyRef.current = decision.nextHydratedKey;
		if (!decision.hydrate || !opts) return;
		setDatasetRef(opts.datasetRef);
		setLimit(String(opts.smokeLimit ?? 10));
		setModel(opts.modelOverride ?? "");
		setRetry(opts.retry);
		setMatrixId(opts.matrixId ?? "");
		setVariantText(
			opts.variant
				? Object.entries(opts.variant)
						.map(([k, v]) => `${k}=${v}`)
						.join(",")
				: "",
		);
		setForce(opts.force ?? false);
	}, [open, probeId, kind, opts]);

	const activeDatasetRef = datasetRef || opts?.datasetRef || "";
	const acceptanceQuery = useAcceptance(probeId, {
		dataset: activeDatasetRef,
	});
	const liveAcceptance = acceptanceQuery.data;

	const effectiveSmokeGate: RunConfigOptions["smokeGate"] = liveAcceptance
		? liveAcceptance.latestSmoke &&
			isOneOf(RUN_STATUSES, liveAcceptance.latestSmoke.status)
			? {
					satisfied: liveAcceptance.latestSmoke.status === "done",
					latestSmoke: {
						status: liveAcceptance.latestSmoke.status,
						probeHash: liveAcceptance.probeHash,
						at: liveAcceptance.latestSmoke.startedAt,
					},
				}
			: { satisfied: false }
		: (opts?.smokeGate ?? { satisfied: false });

	const effectiveOwnerAcceptance: RunConfigOptions["ownerAcceptance"] =
		liveAcceptance
			? {
					accepted: liveAcceptance.accepted,
					record: liveAcceptance.record,
				}
			: (opts?.ownerAcceptance ?? { accepted: false, record: null });

	const variant = parseVariant(variantText);
	const limitNum = Number(limit);
	const limitValid =
		kind !== "smoke" || (Number.isInteger(limitNum) && limitNum >= 1);
	const smokeOk = kind !== "full" || effectiveSmokeGate.satisfied || force;
	/* §8.5: acceptance gates FULL launches only — a smoke is the review entry
	   point and is never acceptance-gated (server agrees: kind smoke ungated). */
	const accepted = kind !== "full" || effectiveOwnerAcceptance.accepted;
	const {
		pending: launchPending,
		error: launchError,
		launchRun,
	} = useLaunchRun();
	/* Gap #14 LIVE: Launch POSTs RunConfigOptions; the server validates (400)
	   and gates smoke + owner acceptance (403 + reason) BEFORE any spawn. Mock
	   mode never launches (project rule) — disabled with an honest reason. */
	const mockNeverLaunches = mode === "mocks";
	const launchDisabled =
		!opts ||
		!accepted ||
		!smokeOk ||
		!limitValid ||
		!!variant.error ||
		mockNeverLaunches ||
		launchPending;
	const disabledReason = !accepted
		? "Owner acceptance pending — Launch is disabled until the owner accepts the latest smoke (project rule)."
		: mockNeverLaunches
			? "Mock mode — the mock never launches runs (project rule); use the live API."
			: !smokeOk
				? "Smoke gate not satisfied — run a done smoke of this probe_hash first."
				: !limitValid
					? "Smoke limit must be a positive integer."
					: variant.error
						? variant.error
						: undefined;
	const doLaunch = () => {
		if (!opts || launchDisabled) return;
		const config: RunConfigOptions = {
			datasetRef,
			kind,
			...(kind === "smoke" ? { smokeLimit: limitNum } : {}),
			...(model.trim() ? { modelOverride: model.trim() } : {}),
			retry: retry as RunConfigOptions["retry"],
			...(matrixId.trim() ? { matrixId: matrixId.trim() } : {}),
			...(variant.variant ? { variant: variant.variant } : {}),
			force,
			smokeGate: effectiveSmokeGate,
			ownerAcceptance: effectiveOwnerAcceptance,
		};
		void launchRun(probeId, config).then((ok) => {
			if (ok) onOpenChange(false);
		});
	};

	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			title={kind === "smoke" ? "Configure smoke run" : "Configure full run"}
			description="Run configuration options and launch gates"
			footer={
				<div className="flex flex-wrap items-center gap-2">
					{launchDisabled && disabledReason ? (
						<Tip content={disabledReason}>
							{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — a disabled button cannot receive focus itself */}
							<span tabIndex={0} className="inline-flex cursor-not-allowed">
								<Button size="sm" disabled>
									<Play aria-hidden />{" "}
									{launchPending ? "Launching…" : "Launch run"}
								</Button>
							</span>
						</Tip>
					) : (
						<Button size="sm" disabled={launchDisabled} onClick={doLaunch}>
							<Play aria-hidden /> Launch run
						</Button>
					)}
					{onSwitchToMatrix && (
						<Button size="sm" variant="outline" onClick={onSwitchToMatrix}>
							Stability matrix instead <ArrowRight aria-hidden />
						</Button>
					)}
					<KeyValue>
						{mode === "mocks"
							? "configuration preview"
							: "POST /api/probes/:id/run"}
					</KeyValue>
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
					<SmokeGateAlert gate={effectiveSmokeGate} kind={kind} />
					<div className="space-y-[var(--sp-4)]">
						<CfgRow
							label="Dataset"
							required
							hint={
								datasets.data &&
								datasets.data.total > datasets.data.items.length
									? `required · showing ${datasets.data.items.length} of ${datasets.data.total} datasets`
									: "required"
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
							label="Kind"
							hint={
								kind === "smoke"
									? "small verification run before full"
									: "full run of the dataset"
							}
						>
							<KeyValue className="font-mono text-foreground">{kind}</KeyValue>
						</CfgRow>
						{kind === "smoke" && (
							<CfgRow label="Limit N" hint="number of items for the smoke run">
								<CfgInput
									type="number"
									min={1}
									value={limit}
									onChange={(e) => setLimit(e.target.value)}
									aria-label="Smoke limit"
									className="w-24"
								/>
							</CfgRow>
						)}
						<CfgRow
							label="Model override"
							hint="CLI --model: overrides the probe model for this run"
						>
							<CfgInput
								value={model}
								onChange={(e) => setModel(e.target.value)}
								placeholder={`(probe default) ${probeModel}`}
								aria-label="Model override"
							/>
						</CfgRow>
						<CfgRow
							label="Concurrency"
							hint="providers, defaultLimit, and workflows.maxInFlight"
						>
							<KeyValue className="text-muted-foreground">
								Governed by aqven.config.ts
							</KeyValue>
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
							label="Matrix group"
							hint="CLI --matrix: group id (compare columns in UI)"
						>
							<CfgInput
								value={matrixId}
								onChange={(e) => setMatrixId(e.target.value)}
								placeholder="stab-… (optional)"
								aria-label="Matrix group id"
							/>
						</CfgRow>
						<CfgRow
							label="Variant"
							hint={
								variant.error ??
								"CLI --variant: coordinates of this matrix cell (k=v,k=v)"
							}
						>
							<CfgInput
								value={variantText}
								onChange={(e) => setVariantText(e.target.value)}
								placeholder="k=v,k=v"
								aria-label="Variant coordinates"
							/>
						</CfgRow>
						<CfgRow
							label="Force"
							hint="recorded in the run; use only with owner approval"
						>
							<CfgCheck
								id="cfg-force"
								checked={force}
								onChange={setForce}
								label="bypass smoke gate (--force)"
							/>
						</CfgRow>
					</div>
					{kind === "full" && (
						<AcceptanceGateAlert
							accepted={accepted}
							what="a full dataset run"
							record={effectiveOwnerAcceptance.record}
							probeId={probeId}
							datasetRef={activeDatasetRef}
						/>
					)}
				</>
			)}
		</Drawer>
	);
}
