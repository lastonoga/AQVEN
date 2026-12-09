import {
	type Column,
	DataTable,
	FilterChips,
	type PageSizeOption,
	Pagination,
	PanelHeading,
	SearchInput,
	StateBlock,
	Toolbar,
	ToolbarSpacer,
	resolveQueryPerPage,
} from "@/components/core";
import { TONE_BADGE_SOFT } from "@/components/core";
import { ScreenSkeleton } from "@/components/layout/app-shell";
import { Badge } from "@/components/ui/badge";
import { ScreenError } from "@/features/shared/screen";
import { useDatasets } from "@/lib/api";
import { datasetCardOf, fmtDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { DatasetSummary } from "@aqven/shared";
/**
 * Datasets (/datasets) — catalog: search + type filter + pagination,
 * human-readable label first, ref secondary (DISTINCT dataset_ref).
 */
import { useState } from "react";
import { Link } from "react-router-dom";

export default function DatasetsScreen() {
	const [q, setQ] = useState("");
	const [type, setType] = useState<string>("all");
	const [page, setPage] = useState(1);
	const [pageSize, setPageSize] = useState<PageSizeOption>(10);
	const datasets = useDatasets({
		page,
		perPage: resolveQueryPerPage(pageSize),
		q: q || undefined,
		type: type === "all" ? undefined : (type as DatasetSummary["type"]),
	});

	const columns: Column<DatasetSummary>[] = [
		{
			key: "label",
			label: "Dataset",
			render: (d) => {
				/* R46: name and source are separate lines, not «name · source». */
				const card = datasetCardOf(d);
				return (
					<div className="min-w-48">
						<Link
							to={`/datasets/${encodeURIComponent(d.ref)}`}
							className="text-xs font-semibold text-accent underline-offset-3 hover:underline"
						>
							{card.name}
						</Link>
						{card.source && (
							<div className="text-[11px] text-secondary-foreground">
								{card.source}
							</div>
						)}
						<div
							className="max-w-72 truncate font-mono text-[10px] text-muted-foreground"
							title={d.ref}
						>
							{d.ref}
						</div>
					</div>
				);
			},
		},
		{
			key: "type",
			label: "Type",
			render: (d) => (
				<Badge
					variant="outline"
					className={cn(
						"h-5 px-2 text-[11px]",
						TONE_BADGE_SOFT[d.type === "dataset" ? "info" : "neutral"],
					)}
				>
					{d.type}
				</Badge>
			),
		},
		{ key: "runs", label: "Runs", num: true },
		{ key: "probes", label: "Probes", num: true },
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
		<div className="space-y-[var(--sp-5)]">
			<PanelHeading
				title="Datasets"
				subtitle="Dataset files and probe output artifacts used as run input"
			/>
			<Toolbar>
				<SearchInput
					value={q}
					onChange={(v) => {
						setQ(v);
						setPage(1);
					}}
					placeholder="Search label or ref…"
					ariaLabel="Search datasets"
				/>
				<FilterChips
					groups={[
						{
							id: "type",
							label: "Type",
							single: true,
							items: [
								{ id: "all", label: "All" },
								{ id: "dataset", label: "dataset" },
								{ id: "run result", label: "run result" },
							],
						},
					]}
					value={{ type: [type] }}
					onChange={(next) => {
						setType(next.type?.[0] ?? "all");
						setPage(1);
					}}
				/>
				<ToolbarSpacer />
			</Toolbar>
			{datasets.loading ? (
				<ScreenSkeleton />
			) : datasets.error ? (
				<ScreenError error={datasets.error} reload={datasets.reload} />
			) : datasets.data && datasets.data.items.length > 0 ? (
				<>
					<DataTable
						columns={columns}
						rows={datasets.data.items}
						rowKey={(d) => d.ref}
						stickyFirst
						total={datasets.data.total}
					/>
					<Pagination
						page={datasets.data.page}
						perPage={datasets.data.perPage}
						pageSize={pageSize}
						onPageSizeChange={setPageSize}
						total={datasets.data.total}
						onPage={setPage}
					/>
				</>
			) : (
				<StateBlock kind="no-results" />
			)}
		</div>
	);
}
