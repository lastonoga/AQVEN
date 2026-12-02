import {
	Drawer,
	JsonViewer,
	KeyValue,
	StateBlock,
	ToneAlert,
	UuidCopy,
} from "@/components/core";
import { TONE_BADGE_SOFT } from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { fmtDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { type VersionDiffLine, useVersionDiff } from "@/mocks";
/**
 * VersionDiffDrawer (R39) — click a Versions table row → the definition diff
 * for that version: the SAME JSON structure, rendered as +/− added/removed
 * lines (like the DB definition diff), with the full snapshot behind a
 * JsonViewer. Diff data comes from the mock layer (versionDiff fixture).
 */
import type { ProbeVersion } from "@aqven/shared";

const LINE_CLS: Record<VersionDiffLine["kind"], string> = {
	added: "bg-success/12 text-success",
	removed: "bg-error/12 text-error",
	context: "text-secondary-foreground",
};
const GUTTER: Record<VersionDiffLine["kind"], string> = {
	added: "+",
	removed: "−",
	context: "\u00a0",
};

export function VersionDiffDrawer({
	probeId,
	version,
	open,
	onOpenChange,
}: {
	probeId: string;
	version: ProbeVersion | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const diff = useVersionDiff(probeId, open ? (version?.hash ?? null) : null);
	const d = diff.data;
	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			title={version ? `Version ${version.label}` : "Version"}
			description="Definition diff versus the previous version"
		>
			{version && (
				<>
					<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
						<div>
							<div className="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
								probe_hash
							</div>
							<div className="mt-0.5">
								<UuidCopy uuid={version.hash} />
							</div>
						</div>
						<div>
							<div className="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
								Date
							</div>
							<div className="mt-0.5 text-xs">{fmtDateTime(version.date)}</div>
						</div>
					</div>
					<KeyValue>
						Change: <b className="text-foreground">{version.changes}</b>
					</KeyValue>

					{diff.loading ? (
						<StateBlock
							kind="running"
							title="Loading diff"
							hint="Fetching the definition snapshots for this version."
						/>
					) : diff.error ? (
						<StateBlock
							kind="error"
							title="Diff unavailable"
							reason={diff.error.message}
						/>
					) : d && d.lines.length > 0 ? (
						<>
							{d.contractIncomplete && (
								<ToneAlert tone="info" title="Partial diff">
									The persisted snapshot holds graph/inferences/workflow only —
									stability fields, golden binding, checks and metrics are not
									persisted in historical definitions, so this diff is
									incomplete until the backend persists the contract.
								</ToneAlert>
							)}
							<div className="space-y-1">
								<div className="flex flex-wrap items-center gap-2">
									<Badge
										variant="outline"
										className={cn(
											"h-5 px-2 text-[11px] tabular-nums",
											TONE_BADGE_SOFT.success,
										)}
									>
										+{d.added} added
									</Badge>
									<Badge
										variant="outline"
										className={cn(
											"h-5 px-2 text-[11px] tabular-nums",
											TONE_BADGE_SOFT.error,
										)}
									>
										−{d.removed} removed
									</Badge>
								</div>
								<KeyValue>vs previous version</KeyValue>
							</div>
							{/* Diff render: same JSON structure, +/− gutter; scroll only here. */}
							<figure
								aria-label={`Definition diff: ${d.added} lines added, ${d.removed} removed`}
								className="max-h-[420px] overflow-auto rounded-lg border border-border bg-background font-mono text-[11.5px] leading-relaxed"
							>
								{d.lines.map((line, i) => (
									<div
										// biome-ignore lint/suspicious/noArrayIndexKey: static ordered series — recomputed wholesale, never reordered; index is the stable identity
										key={i}
										className={cn(
											"flex whitespace-pre px-2",
											LINE_CLS[line.kind],
										)}
									>
										<span
											aria-hidden
											className="w-4 shrink-0 select-none text-center font-semibold"
										>
											{GUTTER[line.kind]}
										</span>
										<span className="min-w-0">{line.text || "\u00a0"}</span>
									</div>
								))}
							</figure>
							{d.definition != null && (
								<JsonViewer
									data={d.definition}
									title="Full definition at this version"
								/>
							)}
						</>
					) : (
						<StateBlock
							kind="no-data"
							title="No definition snapshot"
							hint="This version predates the initial import — no saved definition to diff against."
						/>
					)}
				</>
			)}
		</Drawer>
	);
}
