import {
	AttentionStrip,
	type Column,
	DataTable,
	LiveIndicator,
	type PageSizeOption,
	Pagination,
	Section,
	resolveQueryPerPage,
} from "@/components/core";
import { ScreenSkeleton } from "@/components/layout/app-shell";
import { Button } from "@/components/ui/button";
import { ProbeTable } from "@/features/shared/probe-table";
import { RunCardList } from "@/features/shared/run-card";
import { ScreenError } from "@/features/shared/screen";
import { useOverview } from "@/lib/api";
import { datasetCardOf, fmtDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { type DatasetSummary, StudioApiError } from "@aqven/shared";
import { ArrowRight, RefreshCw } from "lucide-react";
/**
 * Overview (/) — attention summary, probes table (quality first, cost
 * secondary, local-scale sparklines), runs with pagination (full access),
 * datasets top-N with the full catalog link. R53: no manual Compare A/B
 * form — comparison starts from run/probe Compare buttons.
 * All counts/rows come from the overview DTO.
 */
import { useState } from "react";
import { Link } from "react-router-dom";

/* R53: no manual A/B form here — comparison starts from the Compare
   previous/latest buttons on a run/probe (the /compare picker stays). */
export default function OverviewScreen() {
	const [page, setPage] = useState(1);
	const [pageSize, setPageSize] = useState<PageSizeOption>(6);
	const overview = useOverview({
		page,
		perPage: resolveQueryPerPage(pageSize),
	});

	if (overview.loading) return <ScreenSkeleton />;
	if (overview.error)
		return <ScreenError error={overview.error} reload={overview.reload} />;
	const data = overview.data;
	if (!data)
		return (
			<ScreenError
				error={new StudioApiError(503, "Overview data unavailable")}
			/>
		);

	const datasetColumns: Column<DatasetSummary>[] = [
		{
			key: "label",
			label: "Dataset",
			render: (d) => {
				const card = datasetCardOf(d);
				return (
					<div className="min-w-40">
						<Link
							to={`/datasets/${encodeURIComponent(d.ref)}`}
							className="text-xs font-medium text-accent underline-offset-3 hover:underline"
						>
							{card.name}
						</Link>
						{card.source && (
							<div className="text-[11px] text-secondary-foreground">
								{card.source}
							</div>
						)}
					</div>
				);
			},
		},
		{
			key: "type",
			label: "Type",
			render: (d) => (
				<span className="text-xs text-secondary-foreground">{d.type}</span>
			),
		},
		{ key: "runs", label: "Runs", num: true },
		{
			key: "lastUsed",
			label: "Last used",
			render: (d) => (
				<span className="text-xs text-secondary-foreground">
					{fmtDateTime(d.lastUsed)}
				</span>
			),
		},
	];

	return (
		<div className="space-y-[var(--sp-6)]">
			<LiveIndicator state={overview} variant="notice" />
			<AttentionStrip
				items={[
					{
						label: "probe with coverage regression",
						count: data.attention.regressions,
						to: "/probes?attention=regressions",
					},
					{
						label: "stale report",
						count: data.attention.staleReports,
						to: "/probes?attention=stale",
					},
					{
						label: "probe with error",
						count: data.attention.errorProbes,
						to: "/probes?attention=error",
					},
				]}
			/>

			<Section
				title="Probes"
				actions={
					<Button
						size="sm"
						variant="outline"
						disabled={overview.refreshing}
						onClick={overview.reload}
						aria-label="Refresh overview"
					>
						<RefreshCw
							aria-hidden
							className={cn(overview.refreshing && "animate-spin")}
						/>
						Refresh
					</Button>
				}
			>
				<ProbeTable probes={data.probes} />
			</Section>

			<Section title="Runs" actions={<LiveIndicator state={overview} />}>
				<RunCardList runs={data.runs.items} />
				<Pagination
					className="mt-3"
					page={data.runs.page}
					perPage={data.runs.perPage}
					pageSize={pageSize}
					onPageSizeChange={setPageSize}
					total={data.runs.total}
					onPage={setPage}
				/>
			</Section>

			<Section
				title="Datasets"
				actions={
					<Button size="xs" variant="outline" asChild>
						<Link to="/datasets">
							Open catalog <ArrowRight aria-hidden />
						</Link>
					</Button>
				}
			>
				<DataTable
					columns={datasetColumns}
					rows={data.datasets.items.slice(0, 5)}
					rowKey={(d) => d.ref}
					total={data.datasets.total}
				/>
			</Section>
		</div>
	);
}
