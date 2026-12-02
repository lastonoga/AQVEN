import { CopyButton, StatusBadge, Tip } from "@/components/core";
import { fmtDateTime } from "@/lib/format";
import type { StabilityReport } from "@aqven/shared";

/** The matrix's single source for golden-reference provenance (R86). */
export function ReferenceInfraCard({
	golden,
}: Pick<StabilityReport, "golden">) {
	const target = golden.target ?? "reference";
	return (
		<div
			data-slot="matrix-reference-kpi"
			className="col-span-3 min-w-0 rounded-md border border-border bg-card px-2.5 py-2 md:col-span-2 xl:col-span-3"
		>
			<div className="text-[10px] font-medium text-secondary-foreground">
				Reference
			</div>
			{golden.bound ? (
				<>
					<div className="mt-0.5 flex min-w-0 items-center gap-1.5">
						<Tip content={<span className="break-all">{target}</span>}>
							<span
								// biome-ignore lint/a11y/noNoninteractiveTabindex: focus exposes the full path when truncation hides it
								tabIndex={0}
								data-slot="matrix-reference-path"
								className="min-w-0 flex-1 cursor-help truncate rounded-sm font-mono text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
							>
								{target}
							</span>
						</Tip>
						<Tip content="Copy full reference path">
							<CopyButton
								value={target}
								className="h-6 shrink-0 px-1.5 text-[10px]"
							/>
						</Tip>
					</div>
					<div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-secondary-foreground">
						{golden.status && (
							<StatusBadge domain="goldenSet" value={golden.status} size="xs" />
						)}
						{golden.asOf && <span>as of {fmtDateTime(golden.asOf)}</span>}
						{golden.itemsCount != null && (
							<span className="whitespace-nowrap tabular-nums">
								{golden.itemsCount} items
							</span>
						)}
						{golden.fileAvailable === false && (
							<span className="font-medium text-error">
								file missing (ENOENT)
							</span>
						)}
					</div>
				</>
			) : (
				<div className="mt-1 text-xs font-medium text-secondary-foreground">
					No reference bound
				</div>
			)}
		</div>
	);
}
