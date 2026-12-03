import { type Column, DataTable, StatusBadge, Tip } from "@/components/core";
/**
 * ChecksTable — checks WITH their content, no code truncation traps (R3):
 * - mode="definition": omits useless Status ("contract") and Details
 *   ("details_json: (none)") columns; cleanly wraps or expands long rules.
 * - mode="run": omits redundant "ok: true" when passed, renders "—" instead of
 *   "details_json: (none)", and keeps long rules collapsible/hoverable.
 */
import type { CheckContract, CheckResult } from "@aqven/shared";
import { useState } from "react";

export type CheckRow = {
	name: string;
	status?: CheckResult["status"];
	info: CheckContract;
	details?: unknown;
};

/** Real details_json → structured count lines (arrays → lengths), omitting passed ok:true noise. */
function detailLines(
	details: unknown,
	status?: CheckResult["status"],
): { key: string; value: string }[] | null {
	if (details == null || typeof details !== "object") return null;
	const entries = Object.entries(details as Record<string, unknown>).filter(
		([key, v]) => !(status === "passed" && key === "ok" && v === true),
	);
	return entries.map(([key, v]) => ({
		key,
		value: Array.isArray(v)
			? String(v.length)
			: typeof v === "object" && v !== null
				? JSON.stringify(v)
				: String(v),
	}));
}

function truncateCleanly(text: string, maxLen: number): string {
	if (text.length <= maxLen) return text;
	const cut = text.slice(0, maxLen);
	const lastSpace = cut.lastIndexOf(" ");
	return `${lastSpace > maxLen * 0.55 ? cut.slice(0, lastSpace) : cut}…`;
}

function ExpandableRuleCell({
	rule,
	maxInlineChars,
}: {
	rule?: string;
	maxInlineChars: number;
}) {
	const [expanded, setExpanded] = useState(false);
	if (!rule) {
		return <span className="text-xs text-muted-foreground">—</span>;
	}
	if (rule.length <= maxInlineChars) {
		return (
			<code className="block font-mono text-[11px] leading-relaxed break-words text-secondary-foreground">
				{rule}
			</code>
		);
	}
	return (
		<div className="space-y-1">
			<Tip content={<code className="font-mono text-[11px]">{rule}</code>}>
				<code className="block cursor-help font-mono text-[11px] leading-relaxed break-words text-secondary-foreground">
					{expanded ? rule : truncateCleanly(rule, maxInlineChars)}
				</code>
			</Tip>
			<button
				type="button"
				aria-expanded={expanded}
				onClick={(e) => {
					e.stopPropagation();
					setExpanded((prev) => !prev);
				}}
				className="cursor-pointer text-[10px] font-medium text-accent underline-offset-2 hover:underline"
			>
				{expanded ? "Collapse rule" : "Show full rule"}
			</button>
		</div>
	);
}

export function ChecksTable({
	checks,
	mode,
}: {
	checks: CheckRow[];
	mode?: "run" | "definition";
}) {
	const effectiveMode =
		mode ??
		(checks.length > 0 && checks.every((c) => !c.status)
			? "definition"
			: "run");
	const isDefinition = effectiveMode === "definition";

	const columns: Column<CheckRow>[] = [
		{
			key: "name",
			label: "Check",
			render: (c) => (
				<span className="font-mono text-xs font-semibold">{c.name}</span>
			),
		},
		...(!isDefinition
			? ([
					{
						key: "status",
						label: "Status",
						render: (c: CheckRow) =>
							c.status ? (
								<StatusBadge domain="check" value={c.status} size="xs" />
							) : (
								<span className="text-xs text-muted-foreground">—</span>
							),
					},
				] as Column<CheckRow>[])
			: []),
		{
			key: "desc",
			label: "Description",
			render: (c) => <span className="text-xs">{c.info.desc || "—"}</span>,
		},
		{
			key: "rule",
			label: "Rule",
			render: (c) => (
				<ExpandableRuleCell
					rule={c.info.rule}
					maxInlineChars={isDefinition ? 90 : 72}
				/>
			),
		},
		{
			key: "threshold",
			label: "Threshold",
			render: (c) => (
				<span className="font-mono text-xs tabular-nums">
					{c.info.threshold || "—"}
				</span>
			),
		},
		...(!isDefinition
			? ([
					{
						key: "details",
						label: "Details",
						render: (c: CheckRow) => {
							const lines = detailLines(c.details, c.status);
							if (!lines || lines.length === 0) {
								const fallback = c.info.details;
								if (!fallback || fallback.includes("(none)")) {
									return (
										<span className="text-xs text-muted-foreground">—</span>
									);
								}
								return (
									<span className="text-xs text-secondary-foreground">
										{fallback}
									</span>
								);
							}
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
				] as Column<CheckRow>[])
			: []),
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
