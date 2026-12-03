import { readFile } from "node:fs/promises";
import { z } from "zod";

/**
 * Dataset reference: what the CLI/runner knows BEFORE any domain knowledge —
 * a file path plus the smoke subset size. The probe's prepareInput turns this
 * into pure workflow input.
 */
export interface DatasetRef {
	datasetPath: string;
	limit?: number;
	/** Subset mode (aqven resume): process ONLY these item keys — the
	 * prepareInput filters its items to this list. Used by
	 * `aqven resume <run-id>` to re-run just the failed items of a
	 * previous run instead of paying for the whole dataset again. */
	only?: string[];
}

/**
 * @deprecated Legacy probe input convention: the runner passes
 * { datasetPath, limit? } and the workflow loads the file itself. New probes
 * declare prepareInput instead — workflows receive pure data and never do I/O,
 * which is what makes them composable (output of one → input of the next).
 */
export const probeInputSchema = z.object({
	datasetPath: z.string(),
	limit: z.number().int().positive().optional(),
});

export type ProbeInput = z.infer<typeof probeInputSchema>;

function defaultItemKey(item: unknown, index: number): string {
	if (typeof item === "string" || typeof item === "number") {
		return String(item);
	}
	if (item && typeof item === "object" && !Array.isArray(item)) {
		const record = item as Record<string, unknown>;
		for (const key of ["id", "key", "itemId", "slug", "uuid"]) {
			const val = record[key];
			if (
				(typeof val === "string" && val.length > 0) ||
				typeof val === "number"
			) {
				return String(val);
			}
		}
		for (const [key, val] of Object.entries(record)) {
			if (
				/(?:Id|_id|-id|Key|_key|-key)$/.test(key) &&
				((typeof val === "string" && val.length > 0) || typeof val === "number")
			) {
				return String(val);
			}
		}
	}
	return String(index);
}

/**
 * prepareInput for plain-JSON datasets: reads ref.datasetPath, selects the
 * item array, filters by ref.only when supplied, and applies the smoke limit.
 * Returns pure workflow input.
 */
export function prepareJsonItems<
	TDataset = Record<string, unknown>,
	TItem = unknown,
>(config: {
	select: (dataset: TDataset) => TItem[];
	keyOf?: (item: TItem, index: number) => string;
}): (ref: DatasetRef) => Promise<{ items: TItem[] }> {
	return async (ref) => {
		const dataset = JSON.parse(
			await readFile(ref.datasetPath, "utf8"),
		) as TDataset;
		const rawSelected = config.select(dataset);
		const onlySet = ref.only !== undefined ? new Set(ref.only) : undefined;
		const selected = onlySet
			? rawSelected.filter((item, index) => {
					const key =
						config.keyOf?.(item, index) ?? defaultItemKey(item, index);
					return onlySet.has(key);
				})
			: rawSelected;
		return {
			items: ref.limit === undefined ? selected : selected.slice(0, ref.limit),
		};
	};
}

/**
 * @deprecated Legacy load STEP (file I/O inside the workflow). New probes
 * declare prepareInput (see prepareJsonItems) and keep workflows I/O-free.
 */
export function loadJsonItems<T>(config: {
	id?: string;
	select: (dataset: unknown) => T[];
}) {
	return {
		id: config.id ?? "load-dataset",
		pattern: "source",
		execute: async ({ data }: { data: ProbeInput }) => {
			const dataset = JSON.parse(await readFile(data.datasetPath, "utf8"));
			const selected = config.select(dataset);
			const items =
				data.limit === undefined ? selected : selected.slice(0, data.limit);
			return { ...data, items };
		},
	};
}
