import assert from "node:assert/strict";
import { test } from "node:test";
import { stableStringify } from "@aqven/core";
import {
	allOf,
	anyOf,
	arrayMatcher,
	by,
	customExtractor,
	customMatcher,
	embeddingMatcher,
	exactMatcher,
	exactSetMatcher,
	features,
	normalizedMatcher,
	numbersExtractor,
	objectMatcher,
	setMatcher,
	stemExtractor,
	weighted,
	withNullish,
} from "@aqven/matching";
import { CONTENT_META_KEY } from "@aqven/shared";
import { z } from "zod";
import { check, errorRate, evaluateProbe, metric } from "./components";
import { probeContractSnapshot } from "./contract-snapshot";
import type { ProbeDefinition } from "./runtime";

function makeProbe(
	fields: NonNullable<ProbeDefinition["stability"]>["fields"],
): ProbeDefinition {
	return {
		id: "test.contract-snapshot",
		version: 1,
		sourceHash: "snapshot-source-v1",
		stability: {
			items: () => [],
			fields,
		},
	};
}

test("probeContractSnapshot projects bare matchers identically to wrapped factory rules", () => {
	const bare = probeContractSnapshot(
		makeProbe({
			kind: exactMatcher(),
			name: embeddingMatcher({ threshold: 0.9 }),
			tags: setMatcher({ threshold: 0.6 }),
		}),
	);
	const wrapped = probeContractSnapshot(
		makeProbe({
			kind: { matcher: exactMatcher() },
			name: { matcher: embeddingMatcher({ threshold: 0.9 }) },
			tags: { matcher: setMatcher({ threshold: 0.6 }) },
		}),
	);
	assert.ok(bare?.stability);
	assert.deepEqual(bare, wrapped);
	assert.deepEqual(bare.stability.fields, [
		{
			field: "kind",
			type: "exact",
			threshold: 1,
			declaration: {
				type: "factory",
				matcher: {
					factory: "exact",
					options: { threshold: 1 },
					thresholdExplicit: false,
				},
			},
		},
		{
			field: "name",
			type: "embedding",
			threshold: 0.9,
			declaration: {
				type: "factory",
				matcher: {
					factory: "embedding",
					options: { threshold: 0.9 },
					thresholdExplicit: true,
				},
			},
		},
		{
			field: "tags",
			type: "set",
			threshold: 0.6,
			declaration: {
				type: "factory",
				matcher: {
					factory: "set",
					options: { threshold: 0.6 },
					thresholdExplicit: true,
				},
			},
		},
	]);
});

test("probeContractSnapshot deterministically serializes nested combinators without synthetic source leakage", () => {
	function legacyWholeItem(a: { id: string }, b: { id: string }) {
		return a.id === b.id ? 1 : 0;
	}
	const customFn = (left: unknown, right: unknown) =>
		String(left) === String(right) ? 1 : 0;
	const probe = makeProbe({
		label: features({
			stem: by(stemExtractor(), embeddingMatcher({ threshold: 0.88 })),
			numbers: by(numbersExtractor(), exactSetMatcher()),
		}),
		allGate: allOf({
			category: exactMatcher(),
		}),
		weightedMeta: weighted(
			{
				title: { weight: 0.75, matcher: normalizedMatcher() },
				code: { weight: 0.25, matcher: exactMatcher() },
			},
			{ threshold: 0.7 },
		),
		either: anyOf([exactMatcher(), normalizedMatcher()]),
		details: objectMatcher({
			name: normalizedMatcher(),
			optionalCode: withNullish("skip", exactMatcher()),
		}),
		entries: arrayMatcher(
			objectMatcher({
				text: embeddingMatcher(),
				count: exactMatcher(),
			}),
			{ mode: "bipartite", threshold: 0.65 },
		),
		customRule: {
			extractor: customExtractor({
				name: "trim-value",
				extract: (value) => String(value ?? "").trim(),
			}),
			matcher: customMatcher({
				name: "exact-trimmed",
				threshold: 0.9,
				score: customFn,
			}),
		},
		legacyFn: legacyWholeItem,
	});

	const first = probeContractSnapshot(probe);
	const second = probeContractSnapshot(probe);
	assert.ok(first?.stability);
	assert.equal(stableStringify(first), stableStringify(second));

	const byField = new Map(
		first.stability.fields.map((entry) => [entry.field, entry]),
	);

	const label = byField.get("label");
	assert.equal(label?.type, "features");
	assert.ok(label?.declaration);
	assert.deepEqual(
		label?.features?.map((f) => [f.name, f.extract, f.type, f.threshold]),
		[
			["stem", "stem", "embedding", 0.88],
			["numbers", "numbers", "set", 1],
		],
	);
	assert.equal(
		label?.features?.some(
			(f) => f.extractSource !== undefined || "source" in f,
		),
		false,
		"synthetic display markers must not leak internal helper sources",
	);

	const weightedRule = byField.get("weightedMeta");
	assert.equal(weightedRule?.type, "features");
	assert.equal(weightedRule?.threshold, 0.7);
	assert.ok(
		stableStringify(weightedRule?.declaration).includes('"weighted":true'),
	);

	const either = byField.get("either");
	assert.equal(either?.type, "features");
	assert.ok(stableStringify(either?.declaration).includes('"factory":"anyOf"'));

	const entries = byField.get("entries");
	assert.equal(entries?.type, "features");
	assert.equal(entries?.threshold, 0.65);
	const entriesJson = stableStringify(entries?.declaration);
	assert.ok(entriesJson.includes('"factory":"array"'));
	assert.ok(entriesJson.includes('"factory":"object"'));
	assert.ok(entriesJson.includes('"factory":"embedding"'));

	const customRule = byField.get("customRule");
	assert.equal(customRule?.type, "custom");
	assert.equal(customRule?.threshold, 0.9);
	assert.equal(
		customRule?.source,
		undefined,
		"factory customMatcher uses declaration metadata rather than synthetic wrapper source",
	);

	const legacyFn = byField.get("legacyFn");
	assert.equal(legacyFn?.type, "custom");
	assert.ok(legacyFn?.source?.includes("legacyWholeItem"));
});

test("probeContractSnapshot keeps __proto__ feature and field names safe as own data", () => {
	const protoFeatures = Object.fromEntries([
		["__proto__", exactMatcher()],
		["label", normalizedMatcher()],
	]) as Record<string, ReturnType<typeof exactMatcher>>;
	const fields = Object.fromEntries([
		["__proto__", features(protoFeatures)],
		[
			"nested",
			objectMatcher(
				Object.fromEntries([["__proto__", exactMatcher({ nullish: "skip" })]]),
			),
		],
	]);
	const snapshot = probeContractSnapshot(makeProbe(fields));
	assert.ok(snapshot?.stability);
	assert.equal(snapshot.stability.fields.length, 2);
	const json = stableStringify(snapshot);
	assert.ok(json.includes('"field":"__proto__"'));
	assert.ok(json.includes('"__proto__"'));
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("probeContractSnapshot persists golden.adapt (C6), goldenTargets, inputSchema, MetricContract metadata, and inherited ContentDescriptors", () => {
	const inputSchema = z.object({
		clipPath: z.string().meta({
			contentMediaType: "video/mp4",
			format: "uri-reference",
			[CONTENT_META_KEY]: { timeFragment: true },
		}),
	});
	const resultSchema = z.object({
		items: z.array(
			z.object({
				imagePath: z.string().meta({
					contentMediaType: "image/jpeg",
					format: "uri-reference",
				}),
				markdownNote: z.string().meta({
					contentMediaType: "text/markdown",
				}),
			}),
		),
	});
	const stabilitySchema = z.object({
		imagePath: z.string().meta({
			contentMediaType: "image/webp",
			format: "uri",
		}),
		pdfDoc: z.string().meta({
			contentMediaType: "application/pdf",
			format: "uri-reference",
		}),
	});

	const probe: ProbeDefinition = {
		id: "test.multimodal-contract",
		version: 1,
		workflow: {
			id: "test.multimodal-contract",
			name: "Multimodal",
			input: inputSchema,
			result: resultSchema,
			inferences: {},
			build: (() => {}) as never,
		},
		stability: {
			schema: stabilitySchema,
			items: () => [],
			fields: {
				imagePath: exactMatcher(),
			},
			partition: {
				clusterBy: "imagePath",
			} as never,
		},
		golden: {
			file: "golden.json",
			adapt: (raw: { img?: string }) => ({ imagePath: raw.img ?? "" }),
			targets: { recall: 0.98, precision: 0.95, f1: 0.96, ari: 0.9 },
		},
		evaluate: evaluateProbe({
			checks: [
				check.cardinality({
					name: "nonempty",
					items: () => [1],
					min: 1,
				}),
			],
			metrics: [
				errorRate(),
				metric.scalar({
					name: "foundCount",
					unit: "count",
					polarity: "higher",
					target: { min: 10 },
					primary: true,
					value: () => 12,
				}),
			],
		}),
	};

	const snap = probeContractSnapshot(probe);
	assert.ok(snap);
	assert.ok(snap.golden?.adapterSource?.includes("raw.img"));
	assert.deepEqual(snap.goldenTargets, {
		recall: 0.98,
		precision: 0.95,
		f1: 0.96,
		ari: 0.9,
	});
	assert.deepEqual(snap.golden?.targets, snap.goldenTargets);
	assert.deepEqual(snap.stability?.partition, { clusterBy: "imagePath" });
	assert.ok(snap.inputSchema && typeof snap.inputSchema === "object");
	assert.ok(snap.outputSchema && typeof snap.outputSchema === "object");

	// stability.schema overrides workflow.result for imagePath, while workflow.result & workflow.input fill remaining fields
	assert.deepEqual(snap.stability?.fields[0]?.content, {
		kind: "image",
		mediaType: "image/webp",
		source: "uri",
	});
	assert.deepEqual(snap.itemContent?.imagePath, {
		kind: "image",
		mediaType: "image/webp",
		source: "uri",
	});
	assert.deepEqual(snap.itemContent?.pdfDoc, {
		kind: "pdf",
		mediaType: "application/pdf",
		source: "path",
	});
	assert.deepEqual(snap.itemContent?.markdownNote, {
		kind: "markdown",
		mediaType: "text/markdown",
		source: "inline",
	});
	assert.deepEqual(snap.itemContent?.clipPath, {
		kind: "video",
		mediaType: "video/mp4",
		source: "path",
		timeFragment: true,
	});

	assert.deepEqual(snap.checks, [
		{
			name: "nonempty",
			desc: "Collection count stays within bounds",
			rule: "|[1]| satisfies count >= 1",
			threshold: "count >= 1",
		},
	]);
	assert.deepEqual(snap.metrics, [
		{
			name: "errorRate",
			desc: "Failed batch items over total evaluated batch items",
			formula: "failedItems / totalItems",
			kind: "ratio",
			unit: "ratio",
			polarity: "lower",
			target: { max: 0 },
		},
		{
			name: "foundCount",
			formula: "12",
			kind: "scalar",
			unit: "count",
			polarity: "higher",
			target: { min: 10 },
			primary: true,
		},
	]);
});
