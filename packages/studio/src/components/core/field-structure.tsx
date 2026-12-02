import { cn } from "@/lib/utils";
/**
 * FieldStructure — structured render of an object / nested fields (§1.4),
 * NOT a JSON blob. Rows and order come from display metadata (data-first);
 * arrays of objects become nested blocks (schedule/terms subfields).
 */
import type * as React from "react";

export type FieldStructureData = {
	title?: string;
	rows: { key: string; value: React.ReactNode; mono?: boolean }[];
	nested?: FieldStructureData[];
};

export function FieldStructure({
	title,
	rows,
	nested,
	className,
}: FieldStructureData & { className?: string }) {
	return (
		<div
			className={cn(
				"rounded-md border border-border bg-background px-2.5 py-2 text-xs",
				className,
			)}
		>
			{title && (
				<div className="mb-1 text-[11px] font-semibold text-accent">
					{title}
				</div>
			)}
			<div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
				{rows.map((row) => (
					<div key={row.key} className="contents">
						<span className="text-muted-foreground">{row.key}</span>
						<span
							className={cn(
								"min-w-0 break-words text-foreground",
								row.mono && "font-mono text-[11px]",
							)}
						>
							{row.value}
						</span>
					</div>
				))}
			</div>
			{nested && nested.length > 0 && (
				<div className="mt-2 space-y-2">
					{nested.map((block, i) => (
						<FieldStructure key={block.title ?? i} {...block} />
					))}
				</div>
			)}
		</div>
	);
}
