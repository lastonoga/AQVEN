import { stableStringify } from "@aqven/core";

export interface ComparableItem {
	key: string;
	payload: unknown;
}

export interface ComparisonRow {
	key: string;
	status: "match" | "mismatch" | "missing-in-run" | "extra-in-run";
	golden?: unknown;
	actual?: unknown;
}

export interface ComparisonSummary {
	total: number;
	matched: number;
	mismatched: number;
	missingInRun: number;
	extraInRun: number;
	matchRate: number;
}

export type EqualityFn = (golden: unknown, actual: unknown) => boolean;

export const exactEquality: EqualityFn = (golden, actual) =>
	stableStringify(golden) === stableStringify(actual);

/**
 * Pure run-vs-golden comparison. Keyed match on item key; the equality of
 * payloads is pluggable (exact by default, fuzzy per probe domain — e.g. the
 * zone-mentions name matching from docs/golden-dataset-process.md).
 */
export function compareItems(
	golden: ComparableItem[],
	actual: ComparableItem[],
	equals: EqualityFn = exactEquality,
): { rows: ComparisonRow[]; summary: ComparisonSummary } {
	const actualIndicesByKey = new Map<string, number[]>();
	actual.forEach((item, index) => {
		const list = actualIndicesByKey.get(item.key);
		if (list) list.push(index);
		else actualIndicesByKey.set(item.key, [index]);
	});
	const consumed = new Set<number>();
	const rows: ComparisonRow[] = [];

	for (const goldenItem of golden) {
		const indices = actualIndicesByKey.get(goldenItem.key);
		if (!indices || indices.length === 0) {
			rows.push({
				key: goldenItem.key,
				status: "missing-in-run",
				golden: goldenItem.payload,
			});
			continue;
		}
		const matchPos = indices.findIndex((idx) =>
			equals(goldenItem.payload, actual[idx]?.payload),
		);
		const actualIdx =
			matchPos >= 0
				? (indices.splice(matchPos, 1)[0] as number)
				: (indices.shift() as number);
		consumed.add(actualIdx);
		const actualItem = actual[actualIdx] as ComparableItem;
		rows.push(
			matchPos >= 0
				? {
						key: goldenItem.key,
						status: "match",
						golden: goldenItem.payload,
						actual: actualItem.payload,
					}
				: {
						key: goldenItem.key,
						status: "mismatch",
						golden: goldenItem.payload,
						actual: actualItem.payload,
					},
		);
	}
	actual.forEach((actualItem, index) => {
		if (!consumed.has(index)) {
			rows.push({
				key: actualItem.key,
				status: "extra-in-run",
				actual: actualItem.payload,
			});
		}
	});

	const matched = rows.filter((row) => row.status === "match").length;
	const mismatched = rows.filter((row) => row.status === "mismatch").length;
	const missingInRun = rows.filter(
		(row) => row.status === "missing-in-run",
	).length;
	const extraInRun = rows.filter((row) => row.status === "extra-in-run").length;
	const total = rows.length;
	return {
		rows,
		summary: {
			total,
			matched,
			mismatched,
			missingInRun,
			extraInRun,
			matchRate: total === 0 ? 1 : matched / total,
		},
	};
}
