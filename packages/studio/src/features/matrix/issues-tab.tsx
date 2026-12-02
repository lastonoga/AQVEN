import {
	type Column,
	DataTable,
	FilterChips,
	ScoreBar,
	Segmented,
	Toolbar,
	ToolbarSpacer,
} from "@/components/core";
import { TONE_BADGE_SOFT } from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PresenceStrip } from "@/components/viz";
import { itemPresenceLabels } from "@/features/shared/item-drawer";
import { cn } from "@/lib/utils";
import type { IssueItem, StabilityReport } from "@aqven/shared";
/**
 * Matrix Issues tab (§1.5): problem items with blind-spot/flaky badges,
 * k-of-n presence strip, likely mismatch field, closest-candidate ScoreBar.
 * Filter counts from data; sort Presence/Score/Name; top-N display +
 * R68 (owner @52): «Show all (N)» INLINE expand (RunOnlyTable pattern),
 * no drawer. R85: row → Fields, with exact entity id + problem field in URL.
 */
import { useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { issueFieldsQuery } from "./issues-navigation";

const PREVIEW_N = 6;

export function IssuesTable({ report }: { report: StabilityReport }) {
	const [sort, setSort] = useState("presence");
	const [expanded, setExpanded] = useState(false);
	const location = useLocation();
	const navigate = useNavigate();
	/* R87: KPI debug links are shareable URLs, not one-off local clicks. Accept
	   only kinds present in this report; unknown filters degrade to All. */
	const queryKind = new URLSearchParams(location.search).get("kind");
	const kind = report.issues.some((issue) => issue.kind === queryKind)
		? (queryKind as IssueItem["kind"])
		: null;

	const rows = useMemo(() => {
		let out = report.issues.filter((i) => !kind || i.kind === kind);
		out = [...out].sort((a, b) =>
			sort === "presence"
				? a.present - b.present || a.nearestScore - b.nearestScore
				: sort === "score"
					? a.nearestScore - b.nearestScore
					: a.text.localeCompare(b.text),
		);
		return out;
	}, [report.issues, kind, sort]);

	const labels = useMemo(() => itemPresenceLabels(report.runs), [report.runs]);
	const columns: Column<IssueItem>[] = [
		{
			key: "text",
			label: "Item",
			render: (i) => (
				<span className="text-xs font-medium text-accent">{i.text}</span>
			),
		},
		{
			key: "kind",
			label: "Type",
			render: (i) => (
				<Badge
					variant="outline"
					className={cn(
						"h-5 px-2 text-[11px]",
						TONE_BADGE_SOFT[i.kind === "blind" ? "warning" : "info"],
					)}
				>
					{i.kind === "blind" ? "blind spot" : "flaky"}
				</Badge>
			),
		},
		{
			key: "present",
			label: "In how many runs",
			termKey: "presence",
			render: (i) => (
				<div>
					<span className="text-xs tabular-nums">
						{i.present} of {i.runs}
					</span>
					<PresenceStrip className="mt-1" states={i.presence} labels={labels} />
				</div>
			),
		},
		{
			key: "problemField",
			label: "Likely mismatch",
			render: (i) => (
				<span className="text-xs capitalize">{i.problemField}</span>
			),
		},
		{
			key: "nearestScore",
			label: "Closest candidate",
			render: (i) => (
				<ScoreBar score={i.nearestScore} threshold={i.threshold} />
			),
		},
	];

	const blind = report.issues.filter((i) => i.kind === "blind").length;
	const flaky = report.issues.length - blind;
	/* no-golden honesty (owner @106): the blind side is reference-side. With no
	   reference measurement it is absent (not «0 blind spots») + a plain note. */
	const noReference = report.goldenRepeatability == null;

	return (
		<div className="space-y-[var(--sp-4)]">
			{/* R48: counts live once, in the filter chips — no duplicate summary
			    line, no stale sort hint (the Segmented shows the active sort). */}
			<h2 className="text-base font-semibold">Issues</h2>
			<Toolbar>
				<FilterChips
					groups={[
						{
							id: "kind",
							label: "Filter",
							single: true,
							items: [
								{ id: "all", label: `All (${report.issues.length})` },
								...(noReference
									? []
									: [{ id: "blind", label: `Blind spots (${blind})` }]),
								{ id: "flaky", label: `Flaky (${flaky})` },
							],
						},
					]}
					value={{ kind: kind ? [kind] : ["all"] }}
					onChange={(next) => {
						const selected = (next.kind ?? []).find((k) => k !== "all");
						const params = new URLSearchParams(location.search);
						if (selected) params.set("kind", selected);
						else params.delete("kind");
						void navigate(
							{ pathname: location.pathname, search: params.toString() },
							{ replace: true },
						);
					}}
				/>
				<ToolbarSpacer />
				<span className="text-muted-foreground">sort:</span>
				<Segmented
					items={[
						{ id: "presence", label: "Presence" },
						{ id: "score", label: "Score" },
						{ id: "name", label: "Name" },
					]}
					value={sort}
					onChange={(s) => {
						setSort(s);
					}}
					ariaLabel="Sort issues"
				/>
				{rows.length > PREVIEW_N && (
					<Button
						size="xs"
						variant="outline"
						onClick={() => setExpanded((e) => !e)}
					>
						{expanded ? "Collapse" : `Show all (${rows.length})`}
					</Button>
				)}
			</Toolbar>
			{noReference && (
				<p className="text-xs text-muted-foreground">
					No golden reference bound — blind spots (reference items never found)
					are n/a. Showing between-run flaky items only.
				</p>
			)}
			{rows.length > 0 ? (
				<DataTable
					columns={columns}
					rows={expanded ? rows : rows.slice(0, PREVIEW_N)}
					rowKey={(i, index) => `${i.id}:${i.kind}:${i.problemField}#${index}`}
					stickyFirst
					size="sm"
					onRowClick={(issue) =>
						void navigate({
							pathname: location.pathname,
							search: issueFieldsQuery(
								issue,
								location.search,
								report.golden.bound,
							),
						})
					}
					total={rows.length}
				/>
			) : (
				<p className="text-xs text-muted-foreground">
					No issues match the filter.
				</p>
			)}
		</div>
	);
}
