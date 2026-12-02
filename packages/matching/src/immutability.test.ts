import assert from "node:assert/strict";
import { test } from "node:test";
import {
	bindEmbeddingMatcher,
	bindMatcher,
	embeddingMatcher,
	exactMatcher,
	factoryDescriptorBrand,
	features,
	hasDeferredMatcher,
	normalizedMatcher,
	numbersExtractor,
	setMatcher,
} from "./index";

const embedder = async (texts: string[]): Promise<number[][]> =>
	texts.map(() => [1, 0]);

test("matchers remain extensible for helper/test overrides while descriptors stay frozen", () => {
	for (const matcher of [
		exactMatcher(),
		normalizedMatcher(),
		setMatcher(),
		embeddingMatcher({ embedder }),
	]) {
		assert.equal(Object.isFrozen(matcher), false);
		assert.equal(Object.isFrozen(matcher[factoryDescriptorBrand]), true);
		assert.equal(
			Object.isFrozen(matcher[factoryDescriptorBrand]?.options),
			true,
		);
		const assigned = Object.assign(normalizedMatcher<string>(), {
			prepare: "bad",
		});
		assert.equal((assigned as { prepare: unknown }).prepare, "bad");
	}
});

test("deferred embedding matcher remains honestly unbound and unaffected by binding", async () => {
	const matcher = embeddingMatcher();
	assert.equal(Object.isFrozen(matcher), false);
	await assert.rejects(
		async () => matcher.prepare?.(["same"]),
		/bound|deferred/i,
	);
	assert.throws(
		() =>
			matcher.compare("same", "same", {
				prepared: { texts: [], vectors: new Map() },
				values: ["same"],
			}),
		/bound|deferred/i,
	);

	const bound = bindEmbeddingMatcher(matcher, { embedder });
	assert.notEqual(bound, matcher);
	const prepared = await bound.prepare?.(["same"]);
	assert.ok(prepared);
	assert.deepEqual(
		bound.compare("same", "same", { prepared, values: ["same"] }),
		{ score: 1, threshold: 0.85, passed: true },
	);
	await assert.rejects(
		async () => matcher.prepare?.(["still-unbound"]),
		/bound|deferred/i,
	);
});

test("composite bindMatcher returns a fresh matcher without mutating the declaration", async () => {
	const deferredComposite = features({
		text: embeddingMatcher(),
		exact: exactMatcher(),
	});
	assert.equal(hasDeferredMatcher(deferredComposite), true);
	const boundComposite = bindMatcher(deferredComposite, { embedder });
	assert.notEqual(boundComposite, deferredComposite);
	assert.equal(hasDeferredMatcher(deferredComposite), true);
	assert.equal(hasDeferredMatcher(boundComposite), false);
});

test("built-in extractor functions remain callable when preparation is attached", async () => {
	const extractor = numbersExtractor();
	const prepare = async (values: readonly unknown[]) => values.length;
	assert.equal(Reflect.set(extractor, "prepare", prepare), true);
	assert.equal(extractor.prepare, prepare);
	assert.deepEqual(extractor("Block 42"), ["42"]);
	assert.equal(await extractor.prepare?.(["42"]), 1);
});
