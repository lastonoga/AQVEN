import assert from "node:assert/strict";
import { test } from "node:test";
import { applyPartition } from "./apply-partition";
import { inferenceThenApply, stepOutput } from "./inference-then-apply";

interface Item {
	id: string;
	value: string;
}

const items: Item[] = [
	{ id: "a", value: "A" },
	{ id: "b", value: "B" },
	{ id: "c", value: "C" },
	{ id: "d", value: "D" },
];

function makeConfig(decisions: {
	merges: Array<{ ids: string[]; canonical: string }>;
	keeps: Array<{ id: string; canonical: string }>;
	drops: Array<{ id: string; rationale: string }>;
	reviews: Array<{ id: string; rationale: string }>;
}) {
	return {
		items,
		idOf: (item: Item) => item.id,
		decisions,
		idsOf: (m: { ids: string[] }) => m.ids,
		idOfDecision: {
			keep: (k: { id: string }) => k.id,
			drop: (d: { id: string }) => d.id,
			review: (r: { id: string }) => r.id,
		},
		onMerge: (members: Item[], merge: { canonical: string }) => ({
			id: members[0].id,
			value: merge.canonical,
			members: members.map((m) => m.id),
		}),
		onKeep: (item: Item, keep: { canonical: string }) => ({
			id: item.id,
			value: keep.canonical,
			members: [item.id],
		}),
		onDrop: (item: Item, drop: { rationale: string }) => ({
			id: item.id,
			rationale: drop.rationale,
		}),
		onReview: (item: Item, review: { rationale: string }) => ({
			id: item.id,
			rationale: review.rationale,
		}),
	};
}

test("merge executes exactly once, at the first member in input order", () => {
	let mergeCalls = 0;
	const config = makeConfig({
		merges: [{ ids: ["b", "d"], canonical: "BD" }],
		keeps: [{ id: "a", canonical: "A!" }],
		drops: [{ id: "c", rationale: "junk" }],
		reviews: [],
	});
	const configWithCount = {
		...config,
		onMerge: (members: Item[], merge: { canonical: string }) => {
			mergeCalls += 1;
			return config.onMerge(members, merge);
		},
	};
	const result = applyPartition(configWithCount);

	assert.equal(
		mergeCalls,
		1,
		"merge must execute once even though two members are iterated",
	);
	// members arrive in input order (b before d), first member carries the entity
	assert.deepEqual(result.kept, [
		{ id: "a", value: "A!", members: ["a"] },
		{ id: "b", value: "BD", members: ["b", "d"] },
	]);
	assert.deepEqual(result.dropped, [{ id: "c", rationale: "junk" }]);
	assert.equal(result.status, "complete");
});

test("merge declared with ids in non-input order still executes at first input member", () => {
	const result = applyPartition(
		makeConfig({
			merges: [{ ids: ["d", "a"], canonical: "DA" }], // declaration order ≠ input order
			keeps: [
				{ id: "b", canonical: "B!" },
				{ id: "c", canonical: "C!" },
			],
			drops: [],
			reviews: [],
		}),
	);
	// input order is a < d: the merge lands on "a" with members [a, d]
	assert.deepEqual(result.kept[0], {
		id: "a",
		value: "DA",
		members: ["a", "d"],
	});
});

test("missing decision throws with the item id", () => {
	assert.throws(
		() =>
			applyPartition(
				makeConfig({
					merges: [],
					keeps: [{ id: "a", canonical: "A!" }],
					drops: [],
					reviews: [],
				}),
			),
		/Missing decision for: b/,
	);
});

test("review produces needsReview audit and partial status; isPartial override", () => {
	const result = applyPartition(
		makeConfig({
			merges: [],
			keeps: [
				{ id: "a", canonical: "A!" },
				{ id: "b", canonical: "B!" },
				{ id: "c", canonical: "C!" },
			],
			drops: [],
			reviews: [{ id: "d", rationale: "unsure" }],
		}),
	);
	assert.deepEqual(result.needsReview, [{ id: "d", rationale: "unsure" }]);
	assert.equal(result.status, "partial");

	const forced = applyPartition({
		...makeConfig({
			merges: [],
			keeps: [
				{ id: "a", canonical: "A!" },
				{ id: "b", canonical: "B!" },
				{ id: "c", canonical: "C!" },
			],
			drops: [],
			reviews: [{ id: "d", rationale: "unsure" }],
		}),
		isPartial: () => false,
	});
	assert.equal(forced.status, "complete");
});

test("inferenceThenApply: LLM sees the projection, apply sees the full input", async () => {
	let promptInput: unknown;
	const step = inferenceThenApply({
		id: "demo",
		inference: {
			run: async (input: { publicText: string }) => {
				promptInput = input;
				return { answer: "ok" };
			},
		} as never,
		project: (input: { secret: string; text: string }) => ({
			publicText: input.text,
		}),
		apply: (output: { answer: string }, input: { secret: string }) => ({
			...output,
			reachedFullInput: input.secret,
		}),
	});
	const result = await step.execute({
		data: { secret: "full-access", text: "shown" },
	});
	assert.deepEqual(promptInput, { publicText: "shown" });
	assert.deepEqual(result, { answer: "ok", reachedFullInput: "full-access" });
});

test("stepOutput: typed access or a throw naming the step", () => {
	const getStepData = (id: string) =>
		id === "start" ? { output: { ids: [1, 2] } } : undefined;
	assert.deepEqual(stepOutput(getStepData, "start"), { ids: [1, 2] });
	assert.throws(
		() => stepOutput(getStepData, "nope"),
		/step "nope" produced no output/,
	);
	assert.throws(() => stepOutput(undefined, "start"), /produced no output/);
});
