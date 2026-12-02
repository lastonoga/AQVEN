import assert from "node:assert/strict";
import { test } from "node:test";
import { contentHash, stableStringify } from "@aqven/core";
import {
	allOf,
	anyOf,
	arrayMatcher,
	by,
	customExtractor,
	customMatcher,
	embeddingMatcher,
	exactMatcher,
	factoryDescriptorBrand,
	features,
	fieldMatcherBrand,
	normalizedMatcher,
	numbersExtractor,
	objectMatcher,
	setMatcher,
	stemExtractor,
	weighted,
	withNullish,
} from "@aqven/matching";
import { probeContractSnapshot } from "./contract-snapshot";
import { stabilityFingerprintBase } from "./lifecycle";
import type { ProbeDefinition } from "./runtime";
import { type FieldComparison, stabilitySpecDiagnostics } from "./stability";

const LEGACY_FINGERPRINT_JSON =
	'{"composite":{"features":{"numbers":{"extract":"numbers","rule":"exact"},"stem":{"extract":"stem","rule":"embedding"}},"type":"features"},"embedding":"embedding","exact":"exact"}';
const LEGACY_SNAPSHOT_JSON =
	'[{"field":"exact","type":"exact","threshold":1},{"field":"embedding","type":"embedding","threshold":0.85},{"field":"composite","type":"features","threshold":0.85,"features":[{"name":"numbers","extract":"numbers","type":"exact","threshold":1},{"name":"stem","extract":"stem","type":"embedding","threshold":0.85}]}]';

function legacyFields(): Record<string, FieldComparison> {
	return {
		exact: "exact",
		embedding: "embedding",
		composite: {
			type: "features",
			features: {
				numbers: { extract: "numbers", rule: "exact" },
				stem: { extract: "stem", rule: "embedding" },
			},
		},
	};
}

function equivalentFactoryFields(): Record<string, FieldComparison> {
	return {
		exact: { matcher: exactMatcher() },
		embedding: { matcher: embeddingMatcher() },
		composite: {
			type: "features",
			features: {
				numbers: { extractor: numbersExtractor(), matcher: exactMatcher() },
				stem: { extractor: stemExtractor(), matcher: embeddingMatcher() },
			},
		},
	};
}

function probeWithFields(
	fields: Record<string, FieldComparison>,
): ProbeDefinition {
	return {
		id: "test.declaration-projection",
		version: 1,
		sourceHash: "declaration-projection-source",
		stability: { items: () => [], fields },
	};
}

function fingerprintFields(
	fields: Record<string, FieldComparison>,
): Record<string, unknown> {
	const probe = probeWithFields(fields);
	const inputs = stabilityFingerprintBase({
		definition: probe,
		probeHash: "declaration-projection-hash",
		spec: probe.stability,
		golden: { items: [], fingerprint: "none" },
	});
	return (inputs.stability as { fields: Record<string, unknown> }).fields;
}

function snapshotFields(fields: Record<string, FieldComparison>) {
	const snapshot = probeContractSnapshot(probeWithFields(fields));
	assert.ok(snapshot?.stability, "contract snapshot must not need an embedder");
	return snapshot.stability.fields;
}

test("legacy declaration fingerprints and snapshots retain their exact baseline bytes", () => {
	assert.equal(
		stableStringify(fingerprintFields(legacyFields())),
		LEGACY_FINGERPRINT_JSON,
	);
	assert.equal(
		JSON.stringify(snapshotFields(legacyFields())),
		LEGACY_SNAPSHOT_JSON,
	);
});

test("equivalent factories serialize as canonical factory declarations without an embedder", () => {
	const projected = fingerprintFields(equivalentFactoryFields());
	assert.deepEqual(projected, {
		exact: {
			type: "factory",
			matcher: {
				factory: "exact",
				options: { threshold: 1 },
				thresholdExplicit: false,
			},
		},
		embedding: {
			type: "factory",
			matcher: {
				factory: "embedding",
				options: { threshold: 0.85 },
				thresholdExplicit: false,
			},
		},
		composite: {
			type: "features",
			features: {
				numbers: {
					type: "factory",
					matcher: {
						factory: "exact",
						options: { threshold: 1 },
						thresholdExplicit: false,
					},
					extractor: {
						factory: "numbers",
						options: {},
					},
				},
				stem: {
					type: "factory",
					matcher: {
						factory: "embedding",
						options: { threshold: 0.85 },
						thresholdExplicit: false,
					},
					extractor: {
						factory: "stem",
						options: {},
					},
				},
			},
		},
	});
	const snap = snapshotFields(equivalentFactoryFields());
	assert.equal(snap.length, 3);
	assert.equal(snap[0]?.type, "exact");
	assert.equal(snap[1]?.type, "embedding");
	assert.equal(snap[2]?.type, "features");
	assert.ok(snap[0]?.declaration);
	assert.ok(snap[1]?.declaration);
});

test("explicit factory thresholds serialize cleanly and changing one captured threshold changes only that field", () => {
	const fieldsAt = (threshold: number): Record<string, FieldComparison> => ({
		kind: { matcher: exactMatcher() },
		name: { matcher: embeddingMatcher({ threshold }) },
		evidence: { matcher: setMatcher({ threshold: 0.75 }) },
	});
	const before = fingerprintFields(fieldsAt(0.8));
	const after = fingerprintFields(fieldsAt(0.9));
	assert.deepEqual(before.kind, after.kind);
	assert.deepEqual(before.evidence, after.evidence);
	assert.notDeepEqual(before.name, after.name);
	assert.equal(
		(before.name as { matcher: { options: { threshold: number } } }).matcher
			.options.threshold,
		0.8,
	);
	assert.equal(
		(after.name as { matcher: { options: { threshold: number } } }).matcher
			.options.threshold,
		0.9,
	);

	const beforeSnapshot = snapshotFields(fieldsAt(0.8));
	const afterSnapshot = snapshotFields(fieldsAt(0.9));
	assert.deepEqual(beforeSnapshot[0], afterSnapshot[0]);
	assert.deepEqual(beforeSnapshot[2], afterSnapshot[2]);
	assert.equal(beforeSnapshot[1]?.threshold, 0.8);
	assert.equal(afterSnapshot[1]?.threshold, 0.9);
});

test("non-equivalent factories use an honest serializable factory form and nested options survive fingerprints and snapshots", () => {
	const nonLegacyExact = fingerprintFields({
		value: { matcher: exactMatcher({ nullish: "skip" }) },
	}).value;
	assert.deepEqual(nonLegacyExact, {
		type: "factory",
		matcher: {
			factory: "exact",
			options: { threshold: 1, nullish: "skip" },
			thresholdExplicit: false,
		},
	});
	assert.notEqual(nonLegacyExact, "exact");

	const customExtractorFn = function customExtractor(value: unknown): unknown {
		return String(value ?? "").trim();
	};
	const fields: Record<string, FieldComparison> = {
		value: {
			type: "features",
			features: {
				custom: {
					extractor: customExtractorFn,
					matcher: exactMatcher({ nullish: "skip", threshold: 0.9 }),
				},
			},
		},
	};
	const fingerprintJSON = stableStringify(fingerprintFields(fields));
	assert.ok(fingerprintJSON.includes('"type":"factory"'));
	assert.ok(fingerprintJSON.includes('"nullish":"skip"'));
	assert.ok(fingerprintJSON.includes('"threshold":0.9'));
	assert.ok(fingerprintJSON.includes("function customExtractor"));
	const snapshotJSON = stableStringify(snapshotFields(fields));
	assert.ok(snapshotJSON.includes('"nullish":"skip"'));
	assert.ok(snapshotJSON.includes('"threshold":0.9'));
	assert.ok(snapshotJSON.includes("function customExtractor"));
});

test("own __proto__ descriptor options remain distinct in canonical fingerprints and snapshots", () => {
	const fieldsWithProtoOption = (
		marker: string,
	): Record<string, FieldComparison> => {
		const extractor = function customProtoExtractor(value: unknown): unknown {
			return String(value ?? "");
		};
		Object.defineProperty(extractor, factoryDescriptorBrand, {
			value: {
				factory: "custom-proto",
				options: Object.fromEntries([["__proto__", marker]]),
			},
			enumerable: false,
		});
		return {
			value: {
				type: "features",
				features: {
					custom: { extractor, matcher: exactMatcher() },
				},
			},
		};
	};

	const fingerprintA = fingerprintFields(fieldsWithProtoOption("a"));
	const fingerprintB = fingerprintFields(fieldsWithProtoOption("b"));
	assert.equal(
		(fingerprintA.value as { type?: unknown }).type,
		"features",
		stableStringify(fingerprintA),
	);
	const optionsA = (
		fingerprintA.value as {
			features: Record<
				string,
				{ extractor: { options: Record<string, unknown> } }
			>;
		}
	).features.custom?.extractor.options;
	assert.ok(optionsA);
	assert.ok(Object.hasOwn(optionsA, "__proto__"));
	assert.equal(optionsA.__proto__, "a");
	assert.notDeepEqual(fingerprintA, fingerprintB);
	assert.notEqual(contentHash(fingerprintA), contentHash(fingerprintB));

	const snapshotA = snapshotFields(fieldsWithProtoOption("a"));
	const snapshotB = snapshotFields(fieldsWithProtoOption("b"));
	assert.notEqual(stableStringify(snapshotA), stableStringify(snapshotB));
	assert.ok(stableStringify(snapshotA).includes('"__proto__":"a"'));
	assert.ok(stableStringify(snapshotB).includes('"__proto__":"b"'));
});

test("custom whole-item comparison functions retain their existing source serialization", () => {
	function wholeItem(a: { id: string }, b: { id: string }): number {
		return a.id === b.id ? 1 : 0;
	}
	assert.equal(
		fingerprintFields({ value: wholeItem }).value,
		wholeItem.toString(),
	);
});

test("prebound embedding resources never enter declaration JSON and diagnostics require deferred field matchers", async () => {
	let embedderCalls = 0;
	const embedder = Object.assign(
		async (texts: string[]): Promise<number[][]> => {
			embedderCalls += 1;
			return texts.map(() => [1, 0]);
		},
		{ model: "resource-secret-model" },
	);
	const cache = {
		load: async () => {
			throw new Error("resource-secret-cache-load");
		},
		store: async () => {
			throw new Error("resource-secret-cache-store");
		},
	};
	const fields: Record<string, FieldComparison> = {
		value: { matcher: embeddingMatcher({ embedder, cache }) },
	};
	const declarationJSON = stableStringify({
		fingerprint: fingerprintFields(fields),
		snapshot: snapshotFields(fields),
	});
	assert.ok(!declarationJSON.includes("resource-secret"));
	assert.ok(!declarationJSON.includes('"embedder"'));
	assert.ok(!declarationJSON.includes('"cache"'));
	const diagnostics = stabilitySpecDiagnostics({ fields });
	assert.ok(
		diagnostics.issues.some(
			(issue) => issue.includes("deferred") && issue.includes("prebound"),
		),
		`expected a prebound-resource diagnostic, got ${diagnostics.issues.join("; ")}`,
	);
	assert.equal(embedderCalls, 0);

	assert.deepEqual(
		stabilitySpecDiagnostics({
			fields: { value: { matcher: embeddingMatcher() } },
		}).issues,
		[],
	);
});

test("diagnostics reject mixed, malformed and nonfinite declarations descriptively", () => {
	const malformedDescriptor = {
		[fieldMatcherBrand]: true,
		[factoryDescriptorBrand]: null,
		compare: () => ({ score: 1, threshold: 1, passed: true }),
	};
	const result = stabilitySpecDiagnostics({
		fields: {
			mixed: { type: "exact", matcher: exactMatcher() } as never,
			malformed: { matcher: { compare: () => ({ score: 1 }) } } as never,
			descriptor: { matcher: malformedDescriptor } as never,
			factoryNonfinite: {
				matcher: normalizedMatcher(),
				threshold: Number.POSITIVE_INFINITY,
			},
			legacyNonfinite: { type: "set", threshold: Number.NaN },
		},
		compare: { legacyNonfinite: { threshold: Number.NEGATIVE_INFINITY } },
	});
	assert.ok(result.issues.some((issue) => /mixed|must not mix/i.test(issue)));
	assert.ok(result.issues.some((issue) => /branded FieldMatcher/.test(issue)));
	assert.ok(
		result.issues.some(
			(issue) => issue.includes("descriptor") && issue.includes("malformed"),
		),
	);
	assert.ok(
		result.issues.some(
			(issue) => issue.includes("factoryNonfinite") && issue.includes("finite"),
		),
	);
	assert.ok(
		result.issues.some(
			(issue) => issue.includes("legacyNonfinite") && issue.includes("finite"),
		),
	);
	assert.ok(
		result.issues.some(
			(issue) => issue.includes("compare override") && issue.includes("finite"),
		),
	);
});

test("bare FieldMatcher entries project equivalently to wrapped matcher rules and support all combinators", () => {
	assert.deepEqual(
		fingerprintFields({
			exact: exactMatcher(),
			embedding: embeddingMatcher(),
			set: setMatcher(),
		}),
		fingerprintFields({
			exact: { matcher: exactMatcher() },
			embedding: { matcher: embeddingMatcher() },
			set: { matcher: setMatcher() },
		}),
	);

	const combinatorFields: Record<string, FieldComparison> = {
		composite: features({
			stem: by(stemExtractor(), embeddingMatcher({ threshold: 0.9 })),
			numbers: by(numbersExtractor(), setMatcher({ threshold: 1 })),
		}),
		allGate: allOf({
			tag: exactMatcher(),
		}),
		weightedRule: weighted(
			{
				label: { weight: 0.7, matcher: normalizedMatcher() },
				code: { weight: 0.3, matcher: exactMatcher() },
			},
			{ threshold: 0.65 },
		),
		either: anyOf([exactMatcher(), normalizedMatcher()]),
		nestedObj: objectMatcher({
			name: normalizedMatcher(),
			count: exactMatcher({ nullish: "skip" }),
		}),
		nestedArr: arrayMatcher(
			objectMatcher({
				text: embeddingMatcher(),
				code: exactMatcher(),
			}),
			{ mode: "bipartite", threshold: 0.6 },
		),
		optional: withNullish("skip", exactMatcher()),
		customRule: {
			extractor: customExtractor({
				name: "trim-lower",
				extract: (v) =>
					String(v ?? "")
						.trim()
						.toLowerCase(),
			}),
			matcher: customMatcher({
				name: "prefix-match",
				threshold: 0.8,
				score: (a, b) => (a === b ? 1 : 0),
			}),
		},
	};

	assert.deepEqual(
		stabilitySpecDiagnostics({ fields: combinatorFields }).issues,
		[],
	);
	const fp = fingerprintFields(combinatorFields);
	const fpJson = stableStringify(fp);
	assert.ok(fpJson.includes('"factory":"features"'));
	assert.ok(fpJson.includes('"factory":"by"'));
	assert.ok(fpJson.includes('"factory":"anyOf"'));
	assert.ok(fpJson.includes('"factory":"object"'));
	assert.ok(fpJson.includes('"factory":"array"'));
	assert.ok(fpJson.includes('"factory":"withNullish"'));
	assert.ok(fpJson.includes('"name":"prefix-match"'));
	assert.ok(fpJson.includes('"name":"trim-lower"'));

	const snap = snapshotFields(combinatorFields);
	assert.equal(snap.length, Object.keys(combinatorFields).length);
});

test("nested prebound embedding inside combinators is rejected by stabilitySpecDiagnostics", () => {
	const embedder = async (texts: string[]) => texts.map(() => [1, 0]);
	const preboundNested: Record<string, FieldComparison> = {
		name: features({
			stem: by(stemExtractor(), embeddingMatcher({ embedder })),
			numbers: by(numbersExtractor(), exactMatcher()),
		}),
		items: arrayMatcher(embeddingMatcher({ embedder })),
	};
	const diagnostics = stabilitySpecDiagnostics({ fields: preboundNested });
	assert.equal(diagnostics.issues.length, 2);
	assert.ok(diagnostics.issues.every((i) => i.includes("genuinely deferred")));
});

test("combinator __proto__ feature keys remain own properties in projections and snapshots", () => {
	const protoFields: Record<string, FieldComparison> = {
		obj: features(
			Object.fromEntries([["__proto__", exactMatcher()]]) as Record<
				string,
				ReturnType<typeof exactMatcher>
			>,
		),
	};
	const fp = fingerprintFields(protoFields) as {
		obj: { matcher: { entries: Array<{ key?: string }> } };
	};
	assert.equal(fp.obj.matcher.entries[0]?.key, "__proto__");
	const snap = snapshotFields(protoFields);
	assert.equal(snap[0]?.features?.[0]?.name, "__proto__");

	const customWithProtoChildren = {
		[fieldMatcherBrand]: true as const,
		[factoryDescriptorBrand]: {
			factory: "features",
			options: {},
			children: Object.fromEntries([
				["__proto__", exactMatcher()[factoryDescriptorBrand]],
			]),
		},
		compare: () => ({ score: 1, threshold: 1, passed: true }),
	};
	const customFp = fingerprintFields({
		obj: customWithProtoChildren as never,
	}) as { obj: { matcher: { children: Record<string, unknown> } } };
	assert.ok(Object.hasOwn(customFp.obj.matcher.children, "__proto__"));
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("by() validates and projects extractor entries (stem, customExtractor, plain accessor) and customMatcher source cleanly", () => {
	const fields: Record<string, FieldComparison> = {
		byStem: by(stemExtractor(), embeddingMatcher({ threshold: 0.88 })),
		byCustom: by(
			customExtractor({
				name: "first-word",
				extract: (value) => String(value ?? "").split(" ")[0] ?? "",
			}),
			customMatcher({
				name: "same-word",
				threshold: 0.9,
				score: (a, b) => (a === b ? 1 : 0),
			}),
		),
		byAccessor: by(
			(value: unknown) => String(value ?? "").trim(),
			normalizedMatcher(),
		),
	};
	assert.deepEqual(stabilitySpecDiagnostics({ fields }).issues, []);
	const fp = fingerprintFields(fields);
	const fpJson = stableStringify(fp);
	assert.ok(fpJson.includes('"factory":"stem"'));
	assert.ok(fpJson.includes('"name":"first-word"'));
	assert.ok(fpJson.includes('"name":"same-word"'));
	assert.ok(fpJson.includes('"source":'));
	const snap = snapshotFields(fields);
	assert.equal(snap.length, 3);
	assert.equal(snap[0]?.type, "embedding");
	assert.equal(snap[0]?.threshold, 0.88);
	assert.equal(snap[1]?.type, "custom");
	assert.equal(snap[1]?.threshold, 0.9);
	assert.equal(snap[2]?.type, "normalized");
});
