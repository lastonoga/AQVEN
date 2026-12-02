import { type Column, DataTable, UuidCopy } from "@/components/core";
import { Button } from "@/components/ui/button";
import { fmtDateTime } from "@/lib/format";
import type { ProbeVersion } from "@aqven/shared";
/**
 * VersionsTable — probe definition versions with human-readable labels
 * (date/number, not UUID); «showing 3 of 25» + full access (expand).
 * R39: clicking a row opens the VersionDiffDrawer — the definition diff
 * (+/− added/removed) for that version.
 */
import { useState } from "react";
import { VersionDiffDrawer } from "./version-diff-drawer";

export function VersionsTable({
	versions,
	probeId,
}: { versions: ProbeVersion[]; probeId: string }) {
	const [expanded, setExpanded] = useState(false);
	const [selected, setSelected] = useState<ProbeVersion | null>(null);
	const rows = expanded ? versions : versions.slice(0, 3);
	const columns: Column<ProbeVersion>[] = [
		{
			key: "label",
			label: "Version",
			render: (v) => (
				<span className="text-xs font-semibold text-accent underline-offset-3 group-hover/row:underline">
					{v.label}
				</span>
			),
		},
		{
			key: "hash",
			label: "probe_hash",
			/* copy must not trigger the row's diff drawer (mouse or keyboard) */
			render: (v) => (
				<span
					onClick={(e) => e.stopPropagation()}
					onKeyDown={(e) => e.stopPropagation()}
				>
					<UuidCopy uuid={v.hash} />
				</span>
			),
		},
		{
			key: "date",
			label: "Date",
			render: (v) => (
				<span className="text-xs text-secondary-foreground">
					{fmtDateTime(v.date)}
				</span>
			),
		},
		{
			key: "changes",
			label: "Changes",
			render: (v) => <span className="text-xs">{v.changes}</span>,
		},
	];
	return (
		<>
			<DataTable
				columns={columns}
				rows={rows}
				rowKey={(v) => v.hash}
				total={versions.length}
				onRowClick={setSelected}
				footer={
					versions.length > 3 ? (
						<Button
							size="xs"
							variant="outline"
							onClick={() => setExpanded((e) => !e)}
						>
							{expanded ? "Collapse" : `Show all (${versions.length})`}
						</Button>
					) : (
						<span>full history — click a row for its diff</span>
					)
				}
			/>
			<VersionDiffDrawer
				probeId={probeId}
				version={selected}
				open={selected != null}
				onOpenChange={(o) => !o && setSelected(null)}
			/>
		</>
	);
}
