import type { ResolvedPolicy } from "@aqven/core";
import { platformStep } from "./step";

/**
 * Pattern: batch — platformStep preset over VoltAgent's andForEach.
 * Per-item error containment ("collect") is the default: a failed item is
 * recorded, the run continues (partial coverage is a valid probe outcome).
 *
 * Usage: `.andForEach(batch({ ... }, ctx.policy))`.
 */
export function batch<TData, TItem, TOut>(
	config: {
		id: string;
		purpose?: string;
		items: (data: TData) => TItem[];
		itemKey: (item: TItem, index: number) => string;
		run: (ctx: { item: TItem; index: number; data: TData }) => Promise<TOut>;
		concurrency?: Parameters<typeof platformStep>[0]["concurrency"];
	},
	policy?: ResolvedPolicy,
) {
	return platformStep<TData, TItem, TOut>(
		{
			id: config.id,
			purpose: config.purpose,
			pattern: "batch",
			foreach: config.items,
			itemKey: config.itemKey,
			containment: "collect",
			concurrency: config.concurrency,
			run: config.run,
		},
		policy,
	);
}

export type { CollectItemResult as BatchItemResult } from "./step";
