import {
	Card,
	type Column,
	DataTable,
	GoldenIndicator,
	StateBlock,
	StatusBadge,
	ToneAlert,
} from "@/components/core";
import { Button } from "@/components/ui/button";
import { fmtDateTime, fmtRatio } from "@/lib/format";
import type { StabilityReportState } from "@aqven/db/enums";
import type { GoldenBinding } from "@aqven/shared";
/**
 * BindingCard — file-first golden binding surface (§1.5, PR Review + GD).
 * Variants from DATA: file approved / file draft / set / no-binding /
 * file absent (ENOENT) / empty items. Optional «Latest run_golden reports»
 * table (Review) instead of a dead «No review data» block.
 */
import type * as React from "react";
import { Link } from "react-router-dom";

export type GoldenReportRow = {
	runId: string;
	shortId: string;
	state: StabilityReportState;
	coverage: { matched: number; total: number } | null;
	computedAt?: string;
};

export function BindingCard({
	binding,
	reports,
	onOpenFile,
	onOpenReview,
	children,
}: {
	binding: GoldenBinding;
	/** Latest run_golden reports (PR Review) — data, not a dead block. */
	reports?: GoldenReportRow[];
	onOpenFile?: () => void;
	onOpenReview?: () => void;
	children?: React.ReactNode;
}) {
	if (!binding.bound) {
		return (
			<StateBlock
				kind="no-reference"
				hint="This probe has no golden binding. Stability measures run-to-run repeatability only; bind a reference to measure coverage."
				actions={
					<Button
						size="xs"
						variant="outline"
						disabled
						title="Binding is declared in the probe definition; the binding API is pending (component-architecture §6.17)"
					>
						Bind golden
					</Button>
				}
			/>
		);
	}
	if (binding.fileAvailable === false) {
		return (
			<StateBlock
				kind="error"
				title="Reference file missing"
				reason={`${binding.target ?? "file"} — ENOENT. Coverage cannot be computed until the file is restored.`}
			/>
		);
	}
	if (
		binding.itemsCount === 0 ||
		(binding.items && binding.items.length === 0)
	) {
		return (
			<StateBlock
				kind="empty"
				title="Reference is empty"
				hint="The bound reference holds 0 items — nothing to match against."
			/>
		);
	}

	const reportColumns: Column<GoldenReportRow>[] = [
		{
			key: "run",
			label: "Run",
			render: (r) => (
				<Link
					to={`/runs/${r.runId}?tab=golden`}
					className="font-mono text-xs text-accent underline-offset-3 hover:underline"
				>
					{r.shortId}
				</Link>
			),
		},
		{
			key: "state",
			label: "Report",
			render: (r) => <StatusBadge domain="report" value={r.state} size="xs" />,
		},
		{
			key: "coverage",
			label: "Coverage",
			termKey: "coverage",
			render: (r) => (
				<span className="tabular-nums">{fmtRatio(r.coverage)}</span>
			),
		},
		{
			key: "computedAt",
			label: "Computed",
			render: (r) => (r.computedAt ? fmtDateTime(r.computedAt) : "—"),
		},
	];

	return (
		<div className="space-y-[var(--sp-4)]">
			<Card className="gap-2">
				<GoldenIndicator binding={binding} />
				{binding.status === "draft" && (
					<ToneAlert tone="warning" title="Draft reference">
						This golden {binding.kind === "set" ? "set" : "file"} is a draft —
						approve it before full runs.
					</ToneAlert>
				)}
				<div className="flex flex-wrap gap-2">
					{onOpenFile && (
						<Button size="xs" variant="outline" onClick={onOpenFile}>
							Open golden file →
						</Button>
					)}
					{onOpenReview && (
						<Button size="xs" variant="outline" onClick={onOpenReview}>
							Probe Review
						</Button>
					)}
				</div>
			</Card>
			{reports && reports.length > 0 && (
				<div>
					<div className="mb-2 text-[13px] font-semibold">
						Latest run_golden reports
					</div>
					<DataTable
						columns={reportColumns}
						rows={reports}
						rowKey={(r) => r.runId}
						size="sm"
					/>
				</div>
			)}
			{children}
		</div>
	);
}
