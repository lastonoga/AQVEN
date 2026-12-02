export const DATASET_REF =
	".aqven/runs/zone.extract-batched/e8e76184-c69f-49a7-b856-b479f0301c59.result.json";

const KNOWN_DATASETS: Record<string, { label: string; note: string }> = {
	[DATASET_REF]: {
		label: "Resort Catalog",
		note: "output of zone.extract-batched",
	},
	"datasets/resort-catalog/dataset.json": {
		label: "Resort Catalog",
		note: "source dataset",
	},
	"example/datasets/image-classification-full.json": {
		label: "Image classification (full)",
		note: "example dataset",
	},
	"example/datasets/service-catalog-full.json": {
		label: "Service catalog (full)",
		note: "example dataset",
	},
	"example/datasets/service-catalog-smoke.json": {
		label: "Service catalog (smoke)",
		note: "example dataset",
	},
	"results/resort-catalog/clean-dedup-smoke/input-v3.json": {
		label: "Clean-dedup smoke input v3",
		note: "Resort Catalog",
	},
};

export function datasetMeta(ref: string): { label: string; note: string } {
	if (KNOWN_DATASETS[ref]) return KNOWN_DATASETS[ref];
	const artifact = ref.match(/^\.aqven\/runs\/([^/]+)\//);
	if (artifact) {
		return {
			label:
				ref
					.split("/")
					.pop()
					?.replace(/\.result\.json$/, "") ?? ref,
			note: `output of ${artifact[1]}`,
		};
	}
	const file = ref.split("/").pop() ?? ref;
	return { label: file.replace(/\.[^.]+$/, ""), note: "source file" };
}

export const datasetLabelOf = (ref: string): string => {
	const m = datasetMeta(ref);
	return `${m.label} · ${m.note}`;
};

export const DATASET_LABEL = datasetLabelOf(DATASET_REF);

const REF_BY_LABEL = new Map<string, string>(
	Object.keys(KNOWN_DATASETS).map((ref) => [datasetLabelOf(ref), ref]),
);

/** Dataset card fields for probe/run headers (R43/R46): name + source + ref. */
export function datasetCardForLabel(label: string): {
	name: string;
	source?: string;
	ref?: string;
} {
	const ref = REF_BY_LABEL.get(label);
	if (ref) {
		const m = datasetMeta(ref);
		return { name: m.label, source: m.note, ref };
	}
	const split = label.split(" · ");
	return split.length > 1
		? { name: split[0], source: split.slice(1).join(" · ") }
		: { name: label };
}
