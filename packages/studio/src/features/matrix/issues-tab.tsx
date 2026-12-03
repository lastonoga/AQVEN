import {
	type Column,
	DataTable,
	FilterChips,
	ScoreBar,
	Segmented,
	StatusBadge,
	Toolbar,
	ToolbarSpacer,
} from "@/components/core";
import { Button } from "@/components/ui/button";
import { PresenceStrip } from "@/components/viz";
import { itemPresenceLabels } from "@/features/shared/item-drawer";
import { statusMeta } from "@/lib/tones";
import { ISSUE_KINDS, isOneOf } from "@aqven/db/enums";
import type { IssueItem, StabilityReport, Tone } from "@aqven/shared";
/**
 * Matrix Issues tab (§1.5): problem items with blind-spot/flaky badges (with
 * neutral raw fallback for unknown issue kinds), k-of-n presence strip, likely
 * mismatch field, closest-candidate ScoreBar, and deep link to Fields.
 */
import { useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { issueFieldsQuery } from "./issues-navigation";

const PREVIEW_N = 6;

export function issueKindMeta(kind: string): { tone: Tone; label: string } {
	const { tone, label } = statusMeta("issueKind", kind);
	return { tone, label };
}

export function IssuesTable({ report }: { report: StabilityReport }) {
	const [sort, setSort] = useState("presence");
	const [expanded, setExpanded] = useState(false);
	const location = useLocation();
	const navigate = useNavigate();
	const queryKind = new URLSearchParams(location.search).get("kind");
	const kind =
		queryKind && report.issues.some((issue) => String(issue.kind) === queryKind)
			? queryKind
			: null;

	const rows = useMemo(() => {
		let out = report.issues.filter((i) => !kind || String(i.kind) === kind);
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
				<StatusBadge domain="issueKind" value={String(i.kind)} size="xs" soft />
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

	const noReference = report.goldenRepeatability == null;
	const knownKindChips = ISSUE_KINDS.flatMap((k) => {
		if (noReference && k === ISSUE_KINDS[0]) return [];
		const count = report.issues.filter((i) => String(i.kind) === k).length;
		const rawLabel = statusMeta("issueKind", k).label;
		const label = `${rawLabel.charAt(0).toUpperCase()}${rawLabel.slice(1)}`;
		return [{ id: k, label: `${label} (${count})` }];
	});
	const extraKinds = [
		...new Set(
			report.issues
				.map((i) => String(i.kind))
				.filter((k) => !isOneOf(ISSUE_KINDS, k)),
		),
	];

	return (
		<div className="space-y-[var(--sp-4)]">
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
								...knownKindChips,
								...extraKinds.map((ek) => ({
									id: ek,
									label: `${ek} (${report.issues.filter((i) => String(i.kind) === ek).length})`,
								})),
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
