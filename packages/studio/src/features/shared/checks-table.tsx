import { type Column, DataTable, StatusBadge } from "@/components/core";
/**
 * ChecksTable — checks WITH their content, no code (R3): description /
 * rule / threshold from the probe declaration (CheckContract); Details =
 * the REAL per-run details_json when present (violation lists / counts),
 * otherwise the contract's details shape. desc/rule/threshold are not
 * persisted per run (gap #7) — they come from the declaration.
 */
import type { CheckContract, CheckResult } from "@aqven/shared";

export type CheckRow = {
	name: string;
	status?: CheckResult["status"];
	info: CheckContract;
	details?: unknown;
};

/** Real details_json → structured count lines (arrays → lengths). */
function detailLines(
	details: unknown,
): { key: string; value: string }[] | null {
	if (details == null || typeof details !== "object") return null;
	return Object.entries(details as Record<string, unknown>).map(([key, v]) => ({
		key,
		value: Array.isArray(v)
			? String(v.length)
			: typeof v === "object" && v !== null
				? JSON.stringify(v)
				: String(v),
	}));
}

export function ChecksTable({ checks }: { checks: CheckRow[] }) {
	const columns: Column<CheckRow>[] = [
		{
			key: "name",
			label: "Check",
			render: (c) => (
				<span className="font-mono text-xs font-semibold">{c.name}</span>
			),
		},
		{
			key: "status",
			label: "Status",
			render: (c) =>
				c.status ? (
					<StatusBadge domain="check" value={c.status} size="xs" />
				) : (
					<span className="text-xs text-muted-foreground">contract</span>
				),
		},
		{
			key: "desc",
			label: "Description",
			render: (c) => <span className="text-xs">{c.info.desc}</span>,
		},
		{
			key: "rule",
			label: "Rule",
			render: (c) => (
				<span className="font-mono text-[11px] text-secondary-foreground">
					{c.info.rule}
				</span>
			),
		},
		{
			key: "threshold",
			label: "Threshold",
			render: (c) => (
				<span className="text-xs tabular-nums">{c.info.threshold}</span>
			),
		},
		{
			key: "details",
			label: "Details",
			render: (c) => {
				const lines = detailLines(c.details);
				if (!lines)
					return (
						<span className="text-xs text-secondary-foreground">
							{c.info.details}
						</span>
					);
				return (
					<span className="flex flex-col gap-0.5">
						{lines.map((l) => (
							<span
								key={l.key}
								className="text-[11px] text-secondary-foreground"
							>
								<span className="font-mono text-muted-foreground">
									{l.key}:
								</span>{" "}
								<span className="tabular-nums">{l.value}</span>
							</span>
						))}
					</span>
				);
			},
		},
	];
	return (
		<DataTable
			columns={columns}
			rows={checks}
			rowKey={(c) => c.name}
			stickyFirst
			size="sm"
		/>
	);
}
