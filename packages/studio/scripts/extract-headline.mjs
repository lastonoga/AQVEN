/** Generic flat key-value headline extraction for the read-only fixture
 * generator. Nested objects/arrays are unsupported; no probe registry. */

const humanizeKey = (key) => {
	const words = key
		.replace(/([A-Z])/g, " $1")
		.toLowerCase()
		.trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
};

const metricSegment = (key) => key.replace(/\\/g, "\\\\").replace(/\./g, "\\.");
const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function deriveExtractedHeadline(metrics) {
	const leaves = [];
	const consider = (value, source, key) => {
		if (typeof value !== "number" || !Number.isFinite(value)) return;
		leaves.push({ value, source, key });
	};
	const considerMetric = (value, source, key) => {
		if (typeof value === "number") {
			consider(value, source, key);
			return;
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) return;
		for (const [childKey, child] of Object.entries(value))
			consider(child, `${source}.${metricSegment(childKey)}`, childKey);
	};
	for (const [name, value] of Object.entries(metrics ?? {})) {
		if (name === "errorRate") {
			if (typeof value?.total === "number" && value.total > 0)
				consider(value.value, "errorRate.value", "errorRate");
			continue;
		}
		considerMetric(value, metricSegment(name), name);
	}
	leaves.sort((a, b) => ordinal(a.source, b.source) || b.value - a.value);
	let best = null;
	for (const leaf of leaves) if (!best || leaf.value > best.value) best = leaf;
	return best
		? {
				label: humanizeKey(best.key),
				value: best.value,
				source: best.source,
			}
		: null;
}
