import {
	type Column,
	DataTable,
	SearchInput,
	Segmented,
	StatusBadge,
	Toolbar,
	ToolbarSpacer,
} from "@/components/core";
import { TONE_BADGE_SOFT } from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Sparkline } from "@/components/viz";
import { datasetCardOf, fmtRatio, fmtUsd } from "@/lib/format";
import { ariWord, ratioTone, statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type { ProbeSummary } from "@aqven/shared";
/**
 * ProbeTable — Overview/Probes probe rows (ProbeRow composition, §1.5):
 * id+desc · datasets(+N) · latest badge+ok/runs · quality (coverage badge +
 * ARI word) · Sparkline (LOCAL scale per row, R37) · cost. Search + sort
 * «regressions first» / by name; counts and markers come from data.
 */
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";

export function ProbeTable({
	probes,
	attention,
	coverageThresholds,
}: {
	probes: ProbeSummary[];
	attention?: string | null;
	coverageThresholds?: ReadonlyMap<string, number> | Record<string, number>;
}) {
	const thresholdOf = (probeId: string): number | undefined => {
		if (!coverageThresholds) return undefined;
		if (
			"get" in coverageThresholds &&
			typeof coverageThresholds.get === "function"
		) {
			return coverageThresholds.get(probeId);
		}
		return (coverageThresholds as Record<string, number>)[probeId];
	};
	const [search, setSearch] = useState("");
	const [sort, setSort] = useState("regressions");

	const rows = useMemo(() => {
		let out = probes;
		if (attention === "regressions") out = out.filter((p) => p.regression);
		if (attention === "stale") out = out.filter((p) => p.stale);
		if (attention === "error")
			out = out.filter(
				(p) =>
					p.latestRun != null &&
					statusMeta("run", p.latestRun.status).tone === "error",
			);
		if (search) {
			const q = search.toLowerCase();
			out = out.filter(
				(p) =>
					p.id.toLowerCase().includes(q) ||
					p.description.toLowerCase().includes(q),
			);
		}
		return [...out].sort((a, b) =>
			sort === "regressions"
				? Number(b.regression) - Number(a.regression) ||
					Number(b.stale) - Number(a.stale) ||
					a.id.localeCompare(b.id)
				: a.id.localeCompare(b.id),
		);
	}, [probes, search, sort, attention]);

	const columns: Column<ProbeSummary>[] = [
		{
			key: "id",
			label: "Probe",
			render: (p) => (
				<div className="min-w-40">
					<Link
						to={`/probes/${p.id}`}
						className="font-mono text-xs font-semibold text-accent underline-offset-3 hover:underline"
					>
						{p.id}
					</Link>
					<div className="text-[11px] text-secondary-foreground">
						{p.description}
					</div>
					{(p.regression || p.stale) && (
						<div className="mt-0.5 flex gap-1">
							{p.regression && (
								<Badge
									variant="outline"
									className={cn(
										"h-4 px-1.5 text-[10px]",
										TONE_BADGE_SOFT.error,
									)}
								>
									regression
								</Badge>
							)}
							{p.stale && (
								<Badge
									variant="outline"
									className={cn(
										"h-4 px-1.5 text-[10px]",
										TONE_BADGE_SOFT.warning,
									)}
								>
									stale
								</Badge>
							)}
						</div>
					)}
				</div>
			),
		},
		{
			key: "datasets",
			label: "Dataset(s)",
			render: (p) => {
				const card = p.datasets[0] ? datasetCardOf(p.datasets[0]) : null;
				return (
					<span className="text-xs">
						{card?.ref ? (
							<Link
								to={`/datasets/${encodeURIComponent(card.ref)}`}
								className="text-accent underline-offset-3 hover:underline"
							>
								{card.name}
							</Link>
						) : (
							(card?.name ?? "—")
						)}
						{card?.source && (
							<span className="block text-[10px] text-muted-foreground">
								{card.source}
							</span>
						)}
						{p.datasets.length > 1 && (
							<span
								className="ml-1 text-muted-foreground"
								title={p.datasets.map((d) => datasetCardOf(d).name).join(", ")}
							>
								+{p.datasets.length - 1}
							</span>
						)}
					</span>
				);
			},
		},
		{
			key: "latest",
			label: "Latest run",
			render: (p) =>
				p.latestRun ? (
					<div>
						<StatusBadge domain="run" value={p.latestRun.status} size="xs" />
						<div className="mt-0.5 text-[11px] text-secondary-foreground tabular-nums">
							{p.runsOk}/{p.runsTotal} successful
						</div>
					</div>
				) : (
					<span className="text-xs text-muted-foreground">no runs</span>
				),
		},
		{
			key: "quality",
			label: "Quality",
			termKey: "coverage",
			render: (p) =>
				p.coverage ? (
					<div>
						{p.coverage.total > 0 ? (
							<Badge
								variant="outline"
								className={cn(
									"h-5 px-2 text-xs tabular-nums",
									TONE_BADGE_SOFT[
										ratioTone(
											p.coverage.matched / p.coverage.total,
											thresholdOf(p.id),
										)
									],
								)}
							>
								{fmtRatio(p.coverage)}
							</Badge>
						) : (
							<Badge
								variant="outline"
								className={cn(
									"h-5 px-2 text-xs tabular-nums",
									TONE_BADGE_SOFT.neutral,
								)}
							>
								n/a
							</Badge>
						)}
						<div className="mt-0.5 text-[11px] text-secondary-foreground">
							{p.ari != null ? `${p.ari.toFixed(3)} ${ariWord(p.ari)}` : "—"}
						</div>
					</div>
				) : (
					<span className="text-xs text-muted-foreground">— no reference</span>
				),
		},
		{
			key: "trend",
			label: "Coverage trend (local scale)",
			tip: "Each row uses its own min/max (local scale) so the trend shape is visible; latest value at right. Gaps not joined.",
			render: (p) => <Sparkline values={p.trend} shared={null} />,
		},
		{
			key: "costUsd",
			label: "Cost",
			termKey: "cost",
			num: true,
			render: (p) => fmtUsd(p.costUsd),
		},
	];

	return (
		<div>
			<Toolbar>
				<SearchInput
					value={search}
					onChange={setSearch}
					placeholder="Search probe name…"
					ariaLabel="Search probes"
				/>
				<ToolbarSpacer />
				<span className="text-muted-foreground">Sort</span>
				<Segmented
					items={[
						{ id: "regressions", label: "Regressions first" },
						{ id: "name", label: "By name" },
					]}
					value={sort}
					onChange={setSort}
					ariaLabel="Sort probes"
				/>
			</Toolbar>
			<DataTable
				columns={columns}
				rows={rows}
				rowKey={(p) => p.id}
				stickyFirst
				total={probes.length}
			/>
		</div>
	);
}
