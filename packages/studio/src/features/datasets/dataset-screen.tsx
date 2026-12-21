import {
	type Column,
	DataTable,
	EntityHeader,
	FieldStructure,
	JsonViewer,
	Section,
	Segmented,
	StateBlock,
	StatusBadge,
	StructuredContentView,
	containsMediaBlobRef,
	extractTabularMediaPreview,
	hasSchemaMedia,
} from "@/components/core";
import { ScreenSkeleton } from "@/components/layout/app-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { resolveRunBadgeTarget } from "@/features/shared/hitl-workbench";
import { NotFound, ScreenError } from "@/features/shared/screen";
import { useDataset } from "@/lib/api";
import { datasetCardOf, fmtDateTime } from "@/lib/format";
/**
 * Dataset detail (/datasets/:ref) — file content preview IMMEDIATELY (R13:
 * pretty JSON open + structure; Table preview | Pretty JSON when inputSchema
 * or preview items carry media descriptors), runs-using with INLINE full
 * access (R68). States: present / run-result / absent (ENOENT) / no-runs.
 */
import { ArrowRight, Eye } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";

export default function DatasetScreen() {
	const params = useParams();
	const ref = params["*"] ?? "";
	const dataset = useDataset(ref);
	const [runsExpanded, setRunsExpanded] = useState(false);
	const [previewMode, setPreviewMode] = useState<"table" | "json">("table");

	const d = dataset.data;
	const hasMediaPreview = useMemo(() => {
		if (!d?.preview.exists) return false;
		if (hasSchemaMedia(d.inputSchema)) return true;
		if (containsMediaBlobRef(d.preview.json)) return true;
		const tab = extractTabularMediaPreview(d.preview.json, d.inputSchema);
		return Boolean(tab && tab.columnDescriptors.size > 0);
	}, [d]);

	if (dataset.loading) return <ScreenSkeleton />;
	if (dataset.error)
		return <ScreenError error={dataset.error} reload={dataset.reload} />;
	if (!d)
		return (
			<NotFound what="Dataset" to="/datasets" toLabel="Back to Datasets" />
		);

	const runColumns: Column<(typeof d.runsUsing)[number]>[] = [
		{
			key: "runId",
			label: "Run",
			render: (r) => (
				<Link
					to={`/runs/${r.runId}`}
					className="font-mono text-xs text-accent underline-offset-3 hover:underline"
				>
					{r.runId.slice(0, 8)}
				</Link>
			),
		},
		{
			key: "probeId",
			label: "Probe / Pipeline",
			render: (r) => {
				const pipelineId = r.pipelineId ?? (r.pipelineRunId ? r.probeId : null);
				return (
					<div className="flex flex-wrap items-center gap-1.5">
						<Link
							to={
								pipelineId
									? `/pipelines/${encodeURIComponent(pipelineId)}`
									: `/probes/${encodeURIComponent(r.probeId)}`
							}
							className="font-mono text-[11px] text-secondary-foreground underline-offset-3 hover:underline"
						>
							{pipelineId ?? r.probeId}
						</Link>
						{r.pipelineRunId && (
							<Link
								to={`/pipeline-runs/${encodeURIComponent(r.pipelineRunId)}`}
								className="font-mono text-[10px] text-accent underline-offset-3 hover:underline"
							>
								({r.pipelineRunId.slice(0, 8)})
							</Link>
						)}
						{r.itemKey && (
							<span className="font-mono text-[10px] text-muted-foreground">
								· {r.itemKey}
							</span>
						)}
					</div>
				);
			},
		},
		{
			key: "status",
			label: "Status",
			render: (r) => {
				const badge = resolveRunBadgeTarget(r);
				return (
					<StatusBadge domain={badge.domain} value={badge.value} size="xs" />
				);
			},
		},
	];

	const scrollTo = (id: string) =>
		document
			.getElementById(id)
			?.scrollIntoView({ behavior: "smooth", block: "start" });
	const card = datasetCardOf(d);

	return (
		<div className="space-y-[var(--sp-5)]">
			<EntityHeader
				breadcrumb={[
					{ label: "Overview", to: "/" },
					{ label: "Datasets", to: "/datasets" },
					{ label: card.name },
				]}
				title={card.name}
				uuid={d.ref}
				live={dataset}
				meta={[
					...(card.source ? [{ label: "Source", value: card.source }] : []),
					{ label: "Type", value: d.type },
					{ label: "Last used", value: fmtDateTime(d.lastUsed) },
					...(d.sourceProbeId
						? [
								{
									label: "Source probe",
									value: (
										<Link
											to={`/probes/${d.sourceProbeId}`}
											className="font-mono text-[11px] text-accent underline-offset-3 hover:underline"
										>
											{d.sourceProbeId}
										</Link>
									),
								},
							]
						: []),
				]}
				headline={
					d.preview.exists
						? {
								tone: "success",
								sentence: `Dataset available: ${card.name}, used by ${d.runs} runs across ${d.probes} probes, last ${fmtDateTime(d.lastUsed)}.`,
							}
						: {
								tone: "error",
								sentence: `Dataset file not found: ${d.ref} (ENOENT). Runs referencing it cannot be re-read.`,
							}
				}
				kpis={[
					{
						label: "Runs on dataset",
						value: d.runs,
						meter: { kind: "ratio", value: d.runs > 0 ? 1 : null },
						secondary: `${d.probes} probes use it`,
					},
					{
						label: "Type",
						value: d.type === "run result" ? "probe output" : "source dataset",
						text: true,
						secondary: d.sourceProbeId
							? `artifact of ${d.sourceProbeId}`
							: "input file",
					},
				]}
				primaryAction={
					<>
						<Button size="sm" onClick={() => scrollTo("dataset-preview")}>
							<Eye aria-hidden /> Open structure
						</Button>
						<Button
							size="sm"
							variant="outline"
							onClick={() => scrollTo("dataset-runs")}
						>
							Runs using <ArrowRight aria-hidden />
						</Button>
					</>
				}
			/>

			<div id="dataset-preview" className="scroll-mt-20 space-y-[var(--sp-4)]">
				<Section
					title="File content preview"
					actions={
						d.preview.exists && hasMediaPreview ? (
							<Segmented
								items={[
									{ id: "table", label: "Table preview" },
									{ id: "json", label: "Pretty JSON" },
								]}
								value={previewMode}
								onChange={(m) => setPreviewMode(m as "table" | "json")}
								ariaLabel="Dataset preview mode"
							/>
						) : undefined
					}
				>
					{d.preview.exists ? (
						<>
							{d.preview.structure && (
								<FieldStructure
									title="structure"
									rows={[
										{
											key: "items",
											value: d.preview.structure.items,
											mono: true,
										},
										{
											key: "fields",
											value: d.preview.structure.fields.join(", "),
											mono: true,
										},
										{
											key: "source",
											value: d.preview.structure.source,
											mono: true,
										},
									]}
								/>
							)}
							{hasMediaPreview && previewMode === "table" ? (
								<StructuredContentView
									data={d.preview.json}
									schema={d.inputSchema}
									baseRef={d.ref}
								/>
							) : (
								<JsonViewer
									data={d.preview.json}
									title="dataset content (pretty)"
									defaultOpen
								/>
							)}
						</>
					) : (
						<StateBlock
							kind="error"
							title="File not found"
							reason={`${d.ref} — ENOENT. The catalog entry exists but the file is missing.`}
						/>
					)}
				</Section>
			</div>

			<div id="dataset-runs" className="scroll-mt-20">
				<Section
					title={
						<>
							Runs using{" "}
							<Badge
								variant="outline"
								className="ml-1 h-5 px-2 text-[11px] tabular-nums"
							>
								{d.runsUsing.length}
							</Badge>
						</>
					}
					actions={
						d.runsUsing.length > 10 ? (
							<Button
								size="xs"
								variant="outline"
								onClick={() => setRunsExpanded((e) => !e)}
							>
								{runsExpanded ? "Collapse" : `Show all (${d.runsUsing.length})`}
							</Button>
						) : undefined
					}
				>
					{d.runsUsing.length > 0 ? (
						<DataTable
							columns={runColumns}
							rows={runsExpanded ? d.runsUsing : d.runsUsing.slice(0, 10)}
							rowKey={(r) => r.runId}
							size="sm"
							total={d.runsUsing.length}
						/>
					) : (
						<StateBlock
							kind="no-runs"
							hint="No runs reference this dataset yet."
						/>
					)}
				</Section>
			</div>
		</div>
	);
}
