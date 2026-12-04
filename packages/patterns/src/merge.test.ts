import assert from "node:assert/strict";
import { test } from "node:test";
import { withScope } from "@aqven/core";
import {
	type FieldMatcher,
	type IndexedItem,
	type MergeOutput,
	type MergeResult,
	type MergeStrategy,
	by,
	embeddingMatcher,
	exactMatcher,
	features,
	fieldMatcherBrand,
	mergeItems,
	normalizedMatcher,
} from "@aqven/matching";
import {
	AgentRegistry,
	InMemoryObservabilityAdapter,
	InMemoryStorageAdapter,
	Memory,
	createVoltAgentObservability,
	andThen as nativeAndThen,
} from "@voltagent/core";
import type { Agent } from "@voltagent/core";
import { z } from "zod";
import type { InferenceDefinition } from "./inference";
import { stepOutput } from "./inference-then-apply";
import { buildMerge, outputById } from "./merge";
import { createWorkflowChain } from "./workflow";

AgentRegistry.getInstance().setGlobalObservability(
	createVoltAgentObservability({
		storage: new InMemoryObservabilityAdapter({ cleanupIntervalMs: 0 }),
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never),
);

const POLICY = {
	concurrency: "max",
	concurrencyLimit: 8,
	retry: "none",
	maxRetries: 0,
} as const;

const candidateSchema = z.object({
	itemId: z.string(),
	canonicalName: z.string(),
});
type Candidate = z.infer<typeof candidateSchema>;

function candidateChain(id: string) {
	return createWorkflowChain({
		id,
		name: id,
		input: z.array(candidateSchema),
		result: z.any(),
	});
}

function fakeInference<I, O>(output: O): InferenceDefinition<I, O> {
	return {
		agent: {} as Agent,
		prompt: () => "unused",
		output: z.custom<O>(() => true),
		run: async () => output,
		runDetailed: async () => {
			throw new Error("runDetailed is not used by this test double");
		},
		withOverrides: () => {
			throw new Error("withOverrides is not used by this test double");
		},
	};
}

test("standalone direct-array merge authors real output only and next steps receive typed diagnostics", async () => {
	interface RealOutput {
		groups: string[][];
		unmatched: string[];
	}
	const candidates: Candidate[] = [
		{ itemId: "generated-left", canonicalName: "Aurora Spa" },
		{ itemId: "generated-right", canonicalName: "aurora spa" },
		{ itemId: "generated-other", canonicalName: "Other" },
	];
	let authorOutput: RealOutput | undefined;
	const workflow = candidateChain("merge.direct-output")
		.andMerge({
			id: "merge",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
			output: (result): RealOutput => {
				const output: RealOutput = {
					groups: result.matched.map((group) =>
						group.items.map((item) => item.itemId),
					),
					unmatched: result.unmatched.map(({ item }) => item.itemId),
				};
				authorOutput = output;
				return output;
			},
		})
		.andThen({
			id: "after",
			execute: async ({ data }) => ({
				groups: data.groups,
				inputCount: data.merge.stats.inputCount,
				comparisonCount: data.merge.stats.comparisonCount,
				hasComparisons: data.merge.comparisons !== undefined,
			}),
		})
		.toWorkflow();

	const execution = await workflow.run(candidates);
	assert.equal(execution.status, "completed");
	assert.deepEqual(execution.result, {
		groups: [["generated-left", "generated-right"]],
		inputCount: 3,
		comparisonCount: 3,
		hasComparisons: false,
	});
	assert.ok(authorOutput);
	assert.equal("merge" in authorOutput, false);
});

test("ordinary andThen and explicit divergent normalization both feed the same standalone merge", async (t) => {
	await t.test("ordinary andThen", async () => {
		const workflow = createWorkflowChain({
			id: "merge.after-then",
			name: "merge.after-then",
			input: z.object({ values: z.array(z.string()) }),
			result: z.any(),
		})
			.andThen({
				id: "normalize",
				execute: async ({ data }): Promise<readonly string[]> => data.values,
			})
			.andMerge({
				id: "merge",
				fields: { value: { matcher: normalizedMatcher<string>() } },
			})
			.toWorkflow();
		const execution = await workflow.run({ values: ["Alpha", "alpha"] });
		assert.equal(execution.status, "completed");
		const output = execution.result as MergeOutput<MergeResult<string>, string>;
		assert.deepEqual(output.matched[0]?.items, ["Alpha", "alpha"]);
		assert.equal(output.merge.stats.inputCount, 2);
	});

	await t.test("native andAll", async () => {
		const workflow = createWorkflowChain({
			id: "merge.after-and-all",
			name: "merge.after-and-all",
			input: z.string(),
			result: z.any(),
		})
			.andAll({
				id: "pair",
				steps: [
					nativeAndThen({ id: "left", execute: async () => "Alpha" }),
					nativeAndThen({ id: "right", execute: async () => "alpha" }),
				],
			})
			.andMerge({
				id: "merge",
				fields: { value: { matcher: normalizedMatcher<string>() } },
			})
			.toWorkflow();
		const execution = await workflow.run("seed");
		assert.equal(execution.status, "completed");
		const output = execution.result as MergeOutput<MergeResult<string>, string>;
		assert.deepEqual(output.matched[0]?.items, ["Alpha", "alpha"]);
		assert.equal(output.merge.stats.comparisonCount, 1);
	});

	await t.test("andDivergent plus explicit normalization", async () => {
		const alpha = fakeInference<{ prefix: string }, { values: string[] }>({
			values: ["Alpha"],
		});
		const beta = fakeInference<{ prefix: string }, { values: string[] }>({
			values: ["alpha", "Beta"],
		});
		const workflow = createWorkflowChain({
			id: "merge.after-divergent",
			name: "merge.after-divergent",
			input: z.object({ prefix: z.string() }),
			result: z.any(),
		})
			.andDivergent({
				id: "writers",
				writers: [
					{ id: "alpha", inference: alpha, input: ({ data }) => data },
					{ id: "beta", inference: beta, input: ({ data }) => data },
				],
			})
			.andThen({
				id: "normalize",
				execute: async ({ data }): Promise<readonly string[]> =>
					data.variants.flatMap((variant) => variant.output.values),
			})
			.andMerge({
				id: "merge",
				fields: { value: { matcher: normalizedMatcher<string>() } },
			})
			.toWorkflow();
		const execution = await workflow.run({ prefix: "ignored" });
		assert.equal(execution.status, "completed");
		const output = execution.result as MergeOutput<MergeResult<string>, string>;
		assert.deepEqual(
			output.matched.map((group) => group.items),
			[["Alpha", "alpha"]],
		);
		assert.deepEqual(
			output.unmatched.map(({ item }) => item),
			["Beta"],
		);
	});
});

test("empty and singleton inputs retain full default output without preparation work", async (t) => {
	for (const [label, values] of [
		["empty", []],
		["singleton", ["only"]],
	] as const) {
		await t.test(label, async () => {
			const stepStarts: string[] = [];
			const journal = {
				startStep: async ({ stepId }: { stepId: string }) => {
					stepStarts.push(stepId);
					return `row-${stepId}`;
				},
				finishStep: async () => {},
			};
			const workflow = createWorkflowChain({
				id: `merge.${label}`,
				name: label,
				input: z.array(z.string()),
				result: z.any(),
			})
				.andMerge({
					id: "merge",
					fields: { value: { matcher: exactMatcher<string>() } },
				})
				.toWorkflow();
			const execution = await withScope(
				{ runId: `run-${label}`, policy: POLICY, journal },
				() => workflow.run([...values]),
			);
			assert.equal(execution.status, "completed");
			const output = execution.result as MergeOutput<
				MergeResult<string>,
				string
			>;
			assert.equal(output.stats.inputCount, values.length);
			assert.equal(output.stats.comparisonCount, 0);
			assert.equal(output.matched.length, 0);
			assert.equal(output.unmatched.length, values.length);
			assert.equal(output.comparisons.length, 0);
			assert.equal(output.merge.comparisons, undefined);
			assert.deepEqual(stepStarts, ["merge"]);
		});
	}
});

test("outputById materializes matched components and every unmatched item, validating before diagnostics", async () => {
	const outputSchema = z.object({
		components: z.array(
			z.object({ id: z.string(), items: z.array(candidateSchema) }),
		),
	});
	type RealOutput = z.infer<typeof outputSchema>;
	const items: Candidate[] = [
		{ itemId: "left", canonicalName: "Shared" },
		{ itemId: "right", canonicalName: "shared" },
		{ itemId: "single", canonicalName: "Unique" },
	];
	const workflow = candidateChain("merge.output-by-id")
		.andMerge({
			id: "merge",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
			output: outputById<Candidate, RealOutput>({
				by: "canonicalName",
				schema: outputSchema,
			}),
		})
		.toWorkflow();
	const execution = await workflow.run(items);
	assert.equal(execution.status, "completed");
	const output = execution.result as MergeOutput<RealOutput, Candidate>;
	assert.deepEqual(output.components, [
		{ id: "Shared", items: [items[0], items[1]] },
		{ id: "Unique", items: [items[2]] },
	]);
	assert.equal(output.merge.stats.matchedGroupCount, 1);
	assert.equal(output.merge.stats.unmatchedItemCount, 1);
});

test("outputById schema sees only real output and rejects before merge diagnostics exist", async () => {
	const schemaInputs: unknown[] = [];
	const rejectingSchema = {
		parse(input: unknown): { components: [] } {
			schemaInputs.push(input);
			throw new Error("intentional materialized-output rejection");
		},
	};
	const workflow = candidateChain("merge.output-schema-error")
		.andMerge({
			id: "merge",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
			output: outputById<Candidate, { components: [] }>({
				by: (item) => item.itemId,
				schema: rejectingSchema,
			}),
		})
		.toWorkflow();
	const execution = await workflow.run([
		{ itemId: "one", canonicalName: "One" },
	]);
	assert.equal(execution.status, "error");
	assert.match(
		(execution.error as Error).message,
		/intentional materialized-output rejection/,
	);
	assert.equal(schemaInputs.length, 1);
	const input = schemaInputs[0];
	assert.ok(input && typeof input === "object");
	assert.equal("merge" in input, false);
});

test("authored merge is reserved and is never silently overwritten", async (t) => {
	for (const [label, authored] of [
		["own", { components: [], merge: "author" }],
		[
			"inherited",
			Object.assign(Object.create({ merge: "inherited" }) as object, {
				components: [],
			}),
		],
	] as const) {
		await t.test(label, async () => {
			let nextCalls = 0;
			const workflow = candidateChain(`merge.collision-${label}`)
				.andMerge({
					id: "merge",
					fields: {
						canonicalName: {
							select: (item) => item.canonicalName,
							matcher: normalizedMatcher(),
						},
					},
					output: (() => authored) as never,
				})
				.andThen({
					id: "after",
					execute: async ({ data }) => {
						nextCalls += 1;
						return data;
					},
				})
				.toWorkflow();
			const execution = await workflow.run([
				{ itemId: "one", canonicalName: "One" },
			]);
			assert.equal(execution.status, "error");
			assert.equal(execution.result, null);
			assert.match(
				(execution.error as Error).message,
				/reserved.*merge|merge.*reserved/i,
			);
			assert.equal(nextCalls, 0);
			assert.equal(
				(authored as Record<string, unknown>).merge,
				label === "own" ? "author" : "inherited",
				"the author's value must not be replaced with diagnostics",
			);
		});
	}

	await t.test("outputById schema transform", async () => {
		const schema = {
			parse(input: unknown): { components: unknown[] } {
				const transformed = {
					...(input as { components: unknown[] }),
					merge: "added-by-schema",
				};
				return transformed;
			},
		};
		const workflow = candidateChain("merge.collision-schema")
			.andMerge({
				id: "merge",
				fields: {
					canonicalName: {
						select: (item) => item.canonicalName,
						matcher: normalizedMatcher(),
					},
				},
				output: outputById<Candidate, { components: unknown[] }>({
					by: "itemId",
					schema,
				}),
			})
			.toWorkflow();
		const execution = await workflow.run([
			{ itemId: "one", canonicalName: "One" },
		]);
		assert.equal(execution.status, "error");
		assert.equal(execution.result, null);
		assert.match(
			(execution.error as Error).message,
			/reserved.*merge|merge.*reserved/i,
		);
	});
});

test("custom strategy receives deterministic diagnostic metadata and needs no preparation step", async () => {
	let received: readonly IndexedItem<string>[] | undefined;
	const strategy: MergeStrategy<string> = (items) => {
		received = items;
		return {
			items,
			comparisons: [],
			matched: [],
			unmatched: items,
			stats: {
				inputCount: items.length,
				matchedItemCount: 0,
				unmatchedItemCount: items.length,
				matchedGroupCount: 0,
				comparisonCount: 0,
				byField: {},
			},
		};
	};
	const stepStarts: string[] = [];
	const journal = {
		startStep: async ({ stepId }: { stepId: string }) => {
			stepStarts.push(stepId);
			return stepId;
		},
		finishStep: async () => {},
	};
	const workflow = createWorkflowChain({
		id: "merge.custom",
		name: "merge.custom",
		input: z.array(z.string()),
		result: z.any(),
	})
		.andMerge({ id: "merge", strategy })
		.toWorkflow();
	const execution = await withScope(
		{ runId: "run-custom", policy: POLICY, journal },
		() => workflow.run(["left", "right"]),
	);
	assert.equal(execution.status, "completed");
	assert.deepEqual(
		received?.map(({ index, writerId, item }) => ({ index, writerId, item })),
		[
			{ index: 0, writerId: "0", item: "left" },
			{ index: 1, writerId: "1", item: "right" },
		],
	);
	assert.deepEqual(stepStarts, ["merge"]);
});

test("all prepare hooks are validated before any field or provider invocation", () => {
	for (const hook of ["matcher", "extractor"] as const) {
		let providerCalls = 0;
		let selectorCalls = 0;
		let extractorCalls = 0;
		const embedder = async (texts: string[]): Promise<number[][]> => {
			providerCalls += 1;
			return texts.map(() => [1, 0]);
		};
		const validEmbedding = {
			select: (item: Candidate) => {
				selectorCalls += 1;
				return item.canonicalName;
			},
			extractor: (value: string) => {
				extractorCalls += 1;
				return value;
			},
			matcher: embeddingMatcher<string>({ embedder }),
		};
		const malformed =
			hook === "matcher"
				? {
						matcher: Object.assign(normalizedMatcher<string>(), {
							prepare: "not-a-function",
						}),
					}
				: {
						extractor: Object.assign(
							(value: string) => {
								extractorCalls += 1;
								return value;
							},
							{ prepare: "not-a-function" },
						),
						matcher: normalizedMatcher<string>(),
					};
		assert.throws(
			() =>
				candidateChain(`merge.invalid-${hook}-prepare`).andMerge({
					id: "merge",
					fields: { validEmbedding, malformed },
				} as never),
			/prepare.*function/i,
		);
		assert.deepEqual(
			{ providerCalls, selectorCalls, extractorCalls },
			{ providerCalls: 0, selectorCalls: 0, extractorCalls: 0 },
		);
	}
});

test("invalid configuration and non-durable items fail without invoking merge logic", async () => {
	const underTest = candidateChain("merge.validation");
	for (const config of [
		{ id: " ", fields: { value: { matcher: normalizedMatcher() } } },
		{ id: "missing-logic" },
		{
			id: "ambiguous",
			fields: { value: { matcher: normalizedMatcher() } },
			strategy: (() => undefined) as never,
		},
		{ id: "empty-fields", fields: {} },
	]) {
		assert.throws(() => underTest.andMerge(config as never));
	}

	let strategyCalls = 0;
	const strategy: MergeStrategy<Candidate> = (items) => {
		strategyCalls += 1;
		return {
			items,
			comparisons: [],
			matched: [],
			unmatched: items,
			stats: {
				inputCount: items.length,
				matchedItemCount: 0,
				unmatchedItemCount: items.length,
				matchedGroupCount: 0,
				comparisonCount: 0,
				byField: {},
			},
		};
	};
	const workflow = candidateChain("merge.non-durable")
		.andMerge({ id: "merge", strategy })
		.toWorkflow();
	const circular = {
		itemId: "circular",
		canonicalName: "Circular",
	} as Candidate & {
		self?: unknown;
	};
	circular.self = circular;
	const execution = await workflow.run([circular]);
	assert.equal(execution.status, "error");
	assert.match((execution.error as Error).message, /JSON-durable.*cycle/i);
	assert.equal(strategyCalls, 0);
});

test("multi-step loops use sequential data and raw steps are normalized", async (t) => {
	await t.test("sequential steps", async () => {
		const workflow = createWorkflowChain({
			id: "merge.loop-sequential",
			name: "merge.loop-sequential",
			input: z.object({ a: z.number() }),
			result: z.any(),
		})
			.andDoUntil<{ b: string }>({
				id: "loop",
				steps: [
					{
						id: "first",
						type: "func",
						execute: async ({ data }) => {
							if ("a" in data) return { b: String(data.a) };
							return data;
						},
					},
					{
						id: "second",
						type: "func",
						execute: async ({ data }) => ({ b: `second:${data.b}` }),
					},
				],
				condition: ({ data }) => data.b.includes("second"),
			})
			.toWorkflow();
		const execution = await workflow.run({ a: 7 });
		assert.equal(execution.status, "completed");
		assert.deepEqual(execution.result, { b: "second:7" });
	});

	await t.test("single-step second iteration", async () => {
		const seen: unknown[] = [];
		const workflow = createWorkflowChain({
			id: "merge.loop-two-iterations",
			name: "merge.loop-two-iterations",
			input: z.object({ a: z.number() }),
			result: z.any(),
		})
			.andDoUntil<{ b: string }>({
				id: "loop",
				step: {
					id: "iterate",
					execute: async ({ data }) => {
						seen.push(data);
						if ("a" in data) return { b: String(data.a) };
						return { b: `${data.b}!` };
					},
				},
				condition: ({ data }) => data.b.endsWith("!"),
			})
			.toWorkflow();
		const execution = await workflow.run({ a: 7 });
		assert.equal(execution.status, "completed");
		assert.deepEqual(execution.result, { b: "7!" });
		assert.deepEqual(seen, [{ a: 7 }, { b: "7" }]);
	});

	await t.test("raw step", async () => {
		const workflow = createWorkflowChain({
			id: "merge.loop-raw",
			name: "merge.loop-raw",
			input: z.number(),
			result: z.any(),
		})
			.andDoUntil({
				id: "loop",
				step: {
					id: "increment",
					execute: async ({ data }) => data + 1,
				},
				condition: ({ data }) => data >= 2,
			})
			.toWorkflow();
		const execution = await workflow.run(1);
		assert.equal(execution.status, "completed");
		assert.equal(execution.result, 2);
	});
});

test("raw native containers normalize nested function steps consistently", async (t) => {
	await t.test("andWhen", async () => {
		const workflow = createWorkflowChain({
			id: "merge.raw-when",
			name: "merge.raw-when",
			input: z.number(),
			result: z.any(),
		})
			.andWhen({
				id: "when",
				condition: async () => true,
				step: {
					id: "increment",
					execute: async ({ data }) => data + 1,
				},
			})
			.toWorkflow();
		const execution = await workflow.run(1);
		assert.equal(execution.status, "completed");
		assert.equal(execution.result, 2);
	});

	await t.test("andAll", async () => {
		const workflow = createWorkflowChain({
			id: "merge.raw-all",
			name: "merge.raw-all",
			input: z.number(),
			result: z.any(),
		})
			.andAll({
				id: "all",
				steps: [
					{ id: "one", execute: async ({ data }) => data + 1 },
					{ id: "two", execute: async ({ data }) => data + 2 },
				],
			})
			.toWorkflow();
		const execution = await workflow.run(1);
		assert.equal(execution.status, "completed");
		assert.deepEqual(execution.result, [2, 3]);
	});

	await t.test("andRace", async () => {
		const workflow = createWorkflowChain({
			id: "merge.raw-race",
			name: "merge.raw-race",
			input: z.number(),
			result: z.any(),
		})
			.andRace({
				id: "race",
				steps: [
					{ id: "fast", execute: async ({ data }) => data + 1 },
					{ id: "other", execute: async ({ data }) => data + 2 },
				],
			})
			.toWorkflow();
		const execution = await workflow.run(1);
		assert.equal(execution.status, "completed");
		assert.equal(execution.result, 2);
	});

	await t.test("andBranch", async () => {
		const workflow = createWorkflowChain({
			id: "merge.raw-branch",
			name: "merge.raw-branch",
			input: z.number(),
			result: z.any(),
		})
			.andBranch({
				id: "branch",
				branches: [
					{
						condition: async () => true,
						step: {
							id: "increment",
							execute: async ({ data }) => data + 1,
						},
					},
					{
						condition: async () => false,
						step: {
							id: "skipped",
							execute: async ({ data }) => data + 2,
						},
					},
				],
			})
			.toWorkflow();
		const execution = await workflow.run(1);
		assert.equal(execution.status, "completed");
		assert.deepEqual(execution.result, [2, undefined]);
	});

	await t.test("andMap and andTap controls", async () => {
		const workflow = createWorkflowChain({
			id: "merge.raw-map-tap",
			name: "merge.raw-map-tap",
			input: z.number(),
			result: z.any(),
		})
			.andTap({ id: "tap", execute: async () => {} })
			.andMap({
				id: "map",
				map: {
					doubled: { source: "fn", fn: async ({ data }) => data * 2 },
					copy: { source: "data" },
				},
			})
			.toWorkflow();
		const execution = await workflow.run(1);
		assert.equal(execution.status, "completed");
		assert.deepEqual(execution.result, { doubled: 2, copy: 1 });
	});
});

test("async materialization is awaited and primitive output remains rejected", async () => {
	const workflow = createWorkflowChain({
		id: "merge.async-output",
		name: "merge.async-output",
		input: z.array(z.string()),
		result: z.any(),
	})
		.andMerge({
			id: "merge",
			fields: { value: { matcher: exactMatcher<string>() } },
			output: async () => ({ ok: true as const }),
		})
		.andThen({
			id: "after",
			execute: async ({ data }) => ({
				ok: data.ok,
				count: data.merge.stats.inputCount,
			}),
		})
		.toWorkflow();
	const execution = await workflow.run(["a"]);
	assert.equal(execution.status, "completed");
	assert.deepEqual(execution.result, { ok: true, count: 1 });

	const primitive = buildMerge<string>({
		id: "primitive",
		fields: { value: { matcher: exactMatcher<string>() } },
		output: (() => "not-an-object") as never,
	});
	await assert.rejects(
		primitive.merge.execute({ data: ["a"] }),
		/non-array object/,
	);
});

test("prepared results require durable and structurally complete diagnostics", async (t) => {
	const undefinedMatcher: FieldMatcher<undefined> = {
		[fieldMatcherBrand]: true,
		prepare: () => null,
		compare: () => ({ score: 1, threshold: 1, passed: true }),
	};
	const logic = {
		fields: {
			value: {
				extractor: (_value: string) => undefined,
				matcher: undefinedMatcher,
			},
		},
	};

	await t.test("before checkpoint", async () => {
		const { prepare } = buildMerge<string>({ id: "merge", ...logic });
		assert.ok(prepare);
		await assert.rejects(
			prepare.execute({ data: ["a", "b"] }),
			/JSON-durable.*undefined|undefined.*JSON-durable/i,
		);
	});

	await t.test("after durable JSON replay", async () => {
		const { merge } = buildMerge<string>({ id: "merge", ...logic });
		const prepared = await mergeItems(["a", "b"], logic);
		const replayed = JSON.parse(JSON.stringify(prepared)) as unknown;
		assert.equal(
			Object.hasOwn(
				(replayed as MergeResult<string>).comparisons[0]?.fields.value ?? {},
				"leftExtracted",
			),
			false,
		);
		await assert.rejects(
			merge.execute({ data: replayed }),
			/leftExtracted|comparison|structure/i,
		);
	});

	await t.test(
		"public timeTravel rejects malformed prepared stats",
		async () => {
			const matcher: FieldMatcher<string> = {
				[fieldMatcherBrand]: true,
				prepare: () => null,
				compare: (left, right) => ({
					score: left === right ? 1 : 0,
					threshold: 1,
					passed: left === right,
				}),
			};
			const workflow = createWorkflowChain({
				id: "merge.malformed-replay",
				name: "merge.malformed-replay",
				input: z.array(z.string()),
				result: z.any(),
				memory: new Memory({ storage: new InMemoryStorageAdapter() }),
			})
				.andMerge({ id: "merge", fields: { value: { matcher } } })
				.toWorkflow();
			const original = await workflow.run(["a"]);
			assert.equal(original.status, "completed");
			const replay = await workflow.timeTravel({
				executionId: original.executionId,
				stepId: "merge",
				inputData: {
					items: [],
					comparisons: [],
					matched: [],
					unmatched: [],
					stats: null,
				},
			});
			assert.equal(replay.status, "error");
			assert.match((replay.error as Error).message, /stats/i);
		},
	);
});

test("prepared results enforce complete referential integrity after JSON parsing", async (t) => {
	const matcher: FieldMatcher<string> = {
		[fieldMatcherBrand]: true,
		prepare: () => null,
		compare: (left, right) => ({
			score: left === right ? 1 : 0,
			threshold: 1,
			passed: left === right,
		}),
	};
	const build = () =>
		buildMerge<string>({ id: "merge", fields: { value: { matcher } } });
	const zeroStats = {
		comparisonCount: 0,
		matchCount: 0,
		meanScore: 0,
		minScore: 0,
		maxScore: 0,
	};

	await t.test("foreign unmatched index", async () => {
		const malformed = {
			items: [{ index: 0, writerId: "0", item: "original" }],
			comparisons: [],
			matched: [],
			unmatched: [{ index: 999, writerId: "foreign", item: "foreign" }],
			stats: {
				inputCount: 1,
				matchedItemCount: 0,
				unmatchedItemCount: 1,
				matchedGroupCount: 0,
				comparisonCount: 0,
				byField: { value: zeroStats },
			},
		};
		await assert.rejects(
			build().merge.execute({ data: malformed }),
			/index|writerId|item/i,
		);
	});

	await t.test("foreign matched member", async () => {
		const malformed = {
			items: [
				{ index: 0, writerId: "0", item: "a" },
				{ index: 1, writerId: "1", item: "b" },
			],
			comparisons: [],
			matched: [
				{
					groupId: "group-0",
					items: ["a", "foreign"],
					relations: [],
				},
			],
			unmatched: [],
			stats: {
				inputCount: 2,
				matchedItemCount: 2,
				unmatchedItemCount: 0,
				matchedGroupCount: 1,
				comparisonCount: 0,
				byField: { value: zeroStats },
			},
		};
		await assert.rejects(
			build().merge.execute({ data: malformed }),
			/foreign|duplicate|matched|cover/i,
		);
	});

	await t.test("non-retained and cross-component relations", async () => {
		const prepared = await mergeItems(["a", "a", "b", "b"], {
			fields: { value: { matcher } },
		});
		const notRetained = JSON.parse(
			JSON.stringify(prepared),
		) as MergeResult<string>;
		const [firstGroup] = notRetained.matched;
		assert.ok(firstGroup);
		const retained = notRetained.comparisons.find(
			(comparison) =>
				comparison.left.index === 0 && comparison.right.index === 1,
		);
		assert.ok(retained);
		notRetained.comparisons = [];
		notRetained.stats.comparisonCount = 0;
		notRetained.stats.byField.value = { ...zeroStats };
		firstGroup.relations = [retained];
		await assert.rejects(
			build().merge.execute({ data: notRetained }),
			/retained|comparison|relation/i,
		);

		const crossComponent = JSON.parse(
			JSON.stringify(prepared),
		) as MergeResult<string>;
		const foreignRelation = crossComponent.comparisons.find(
			(comparison) =>
				comparison.left.index === 2 && comparison.right.index === 3,
		);
		assert.ok(foreignRelation);
		const target = crossComponent.matched[0];
		assert.ok(target);
		target.relations = [foreignRelation];
		await assert.rejects(
			build().merge.execute({ data: crossComponent }),
			/component|group|relation/i,
		);
	});

	await t.test("valid durable roundtrip remains accepted", async () => {
		const prepared = await mergeItems(["a", "a"], {
			fields: { value: { matcher } },
		});
		const replayed = JSON.parse(JSON.stringify(prepared)) as unknown;
		const output = (await build().merge.execute({
			data: replayed,
		})) as MergeOutput<MergeResult<string>, string>;
		assert.equal(output.items.length, 2);
		assert.equal(output.merge.stats.matchedGroupCount, 1);
	});

	await t.test("public timeTravel rejects foreign index 999", async () => {
		const workflow = createWorkflowChain({
			id: "merge.public-integrity",
			name: "merge.public-integrity",
			input: z.array(z.string()),
			result: z.any(),
			memory: new Memory({ storage: new InMemoryStorageAdapter() }),
		})
			.andMerge({ id: "merge", fields: { value: { matcher } } })
			.toWorkflow();
		const original = await workflow.run(["original"]);
		assert.equal(original.status, "completed");
		const replay = await workflow.timeTravel({
			executionId: original.executionId,
			stepId: "merge",
			inputData: {
				items: [{ index: 0, writerId: "0", item: "original" }],
				comparisons: [],
				matched: [],
				unmatched: [{ index: 999, writerId: "foreign", item: "foreign" }],
				stats: {
					inputCount: 1,
					matchedItemCount: 0,
					unmatchedItemCount: 1,
					matchedGroupCount: 0,
					comparisonCount: 0,
					byField: { value: zeroStats },
				},
			},
		});
		assert.equal(replay.status, "error");
		assert.match((replay.error as Error).message, /index|writerId|item/i);
	});
});

test("prepared diagnostics require exact comparison/stat field coverage", async () => {
	const matcher: FieldMatcher<string> = {
		[fieldMatcherBrand]: true,
		prepare: () => null,
		compare: (left, right) => ({
			score: left === right ? 1 : 0,
			threshold: 1,
			passed: left === right,
		}),
	};
	const build = () =>
		buildMerge<string>({ id: "merge", fields: { value: { matcher } } });
	const prepared = await mergeItems(["a", "a"], {
		fields: { value: { matcher } },
	});

	const comparisonOnly = JSON.parse(
		JSON.stringify(prepared),
	) as MergeResult<string>;
	const comparison = comparisonOnly.comparisons[0];
	assert.ok(comparison);
	const comparisonField = comparison.fields.value;
	assert.ok(comparisonField);
	comparison.fields.extra = { ...comparisonField };
	comparisonOnly.matched = [];
	comparisonOnly.unmatched = [...comparisonOnly.items];
	comparisonOnly.stats.matchedItemCount = 0;
	comparisonOnly.stats.unmatchedItemCount = 2;
	comparisonOnly.stats.matchedGroupCount = 0;
	await assert.rejects(
		build().merge.execute({ data: comparisonOnly }),
		/extra|declared|configured|byField/i,
		"extra comparison field omitted from stats.byField must fail",
	);

	const matchedRelation = JSON.parse(
		JSON.stringify(prepared),
	) as MergeResult<string>;
	const relation = matchedRelation.comparisons[0];
	assert.ok(relation);
	const relationField = relation.fields.value;
	assert.ok(relationField);
	relation.fields.extra = { ...relationField };
	const groupRelation = matchedRelation.matched[0]?.relations[0];
	assert.ok(groupRelation);
	const groupField = groupRelation.fields.value;
	assert.ok(groupField);
	groupRelation.fields.extra = { ...groupField };
	await assert.rejects(
		build().merge.execute({ data: matchedRelation }),
		/extra|declared|configured|byField/i,
	);

	const twoFieldBuild = buildMerge<string>({
		id: "merge-two-fields",
		fields: { value: { matcher }, other: { matcher } },
	});
	const twoFieldResult = await mergeItems(["a", "a"], {
		fields: { value: { matcher }, other: { matcher } },
	});
	const missingComparison = JSON.parse(
		JSON.stringify(twoFieldResult),
	) as MergeResult<string>;
	const missingField = missingComparison.comparisons[0];
	assert.ok(missingField);
	const { other: omittedComparison, ...comparisonFields } = missingField.fields;
	void omittedComparison;
	missingField.fields = comparisonFields;
	missingComparison.matched = [];
	missingComparison.unmatched = [...missingComparison.items];
	missingComparison.stats.matchedItemCount = 0;
	missingComparison.stats.unmatchedItemCount = 2;
	missingComparison.stats.matchedGroupCount = 0;
	missingComparison.stats.byField.other = {
		comparisonCount: 0,
		matchCount: 0,
		meanScore: 0,
		minScore: 0,
		maxScore: 0,
	};
	await assert.rejects(
		twoFieldBuild.merge.execute({ data: missingComparison }),
		/exactly|missing|other|configured/i,
	);

	const missingRelation = JSON.parse(
		JSON.stringify(twoFieldResult),
	) as MergeResult<string>;
	const comparisonWithMissing = missingRelation.comparisons[0];
	assert.ok(comparisonWithMissing);
	const { other: omittedComparisonField, ...remainingComparisonFields } =
		comparisonWithMissing.fields;
	void omittedComparisonField;
	comparisonWithMissing.fields = remainingComparisonFields;
	const relationWithMissing = missingRelation.matched[0]?.relations[0];
	assert.ok(relationWithMissing);
	const { other: omittedRelationField, ...remainingRelationFields } =
		relationWithMissing.fields;
	void omittedRelationField;
	relationWithMissing.fields = remainingRelationFields;
	await assert.rejects(
		twoFieldBuild.merge.execute({ data: missingRelation }),
		/exactly|missing|other|configured/i,
	);

	const empty = buildMerge<string>({
		id: "merge-empty-fields",
		fields: { value: { matcher }, other: { matcher } },
	});
	assert.ok(empty.prepare);
	const emptyResult = (await empty.prepare.execute({
		data: [],
	})) as MergeResult<string>;
	assert.deepEqual(emptyResult.stats.byField, {
		value: {
			comparisonCount: 0,
			matchCount: 0,
			meanScore: 0,
			minScore: 0,
			maxScore: 0,
		},
		other: {
			comparisonCount: 0,
			matchCount: 0,
			meanScore: 0,
			minScore: 0,
			maxScore: 0,
		},
	});
});

test("600 prepared items retain all 179700 comparisons without spread overflow", async () => {
	const matcher: FieldMatcher<string> = {
		[fieldMatcherBrand]: true,
		prepare: () => null,
		compare: (left, right) => ({
			score: left === right ? 1 : 0,
			threshold: 1,
			passed: left === right,
		}),
	};
	const input = Array.from({ length: 600 }, (_, index) => `item-${index}`);
	const { prepare } = buildMerge<string>({
		id: "merge-large",
		includeComparisons: true,
		fields: { value: { matcher } },
	});
	assert.ok(prepare);
	const result = (await prepare.execute({
		data: input,
	})) as MergeResult<string>;
	assert.equal(result.items.length, 600);
	assert.equal(result.comparisons.length, 179_700);
	assert.equal(result.unmatched.length, 600);
	assert.deepEqual(result.stats, {
		inputCount: 600,
		matchedItemCount: 0,
		unmatchedItemCount: 600,
		matchedGroupCount: 0,
		comparisonCount: 179_700,
		byField: {
			value: {
				comparisonCount: 179_700,
				matchCount: 0,
				meanScore: 0,
				minScore: 0,
				maxScore: 0,
			},
		},
	});

	const compact = buildMerge<string>({
		id: "merge-large-compact",
		fields: { value: { matcher } },
	});
	assert.ok(compact.prepare);
	const compactResult = (await compact.prepare.execute({
		data: input,
	})) as MergeResult<string>;
	assert.equal(compactResult.comparisons.length, 0);
	assert.deepEqual(compactResult.stats, result.stats);
});

test("embedding work is durable: replaying final merge makes no new embedder calls, replaying prepare may rerun it", async () => {
	let embedderCalls = 0;
	const embedder = async (texts: string[]): Promise<number[][]> => {
		embedderCalls += 1;
		return texts.map(() => [1, 0]);
	};
	const memory = new Memory({ storage: new InMemoryStorageAdapter() });
	const stepStarts: string[] = [];
	const journal = {
		startStep: async ({ stepId }: { stepId: string }) => {
			stepStarts.push(stepId);
			return stepId;
		},
		finishStep: async () => {},
	};
	const workflow = candidateChain("merge.replay")
		.andMerge({
			id: "merge",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: embeddingMatcher({ embedder, threshold: 0.9 }),
				},
			},
		})
		.toWorkflow();
	const original = await withScope(
		{ runId: "run-merge-replay", policy: POLICY, journal },
		() =>
			workflow.run(
				[
					{ itemId: "left", canonicalName: "Alpha" },
					{ itemId: "right", canonicalName: "Alfa" },
				],
				{ checkpointInterval: 1 },
			),
	);
	assert.equal(original.status, "completed");
	assert.equal(embedderCalls, 1);
	assert.deepEqual(stepStarts, ["merge-prepare", "merge"]);

	const finalReplay = await workflow.timeTravel({
		executionId: original.executionId,
		stepId: "merge",
	});
	assert.equal(finalReplay.status, "completed");
	assert.deepEqual(finalReplay.result, original.result);
	assert.equal(embedderCalls, 1);

	const prepareReplay = await workflow.timeTravel({
		executionId: original.executionId,
		stepId: "merge-prepare",
	});
	assert.equal(prepareReplay.status, "completed");
	assert.deepEqual(prepareReplay.result, original.result);
	assert.equal(embedderCalls, 2);
});

test("andMerge accepts bare FieldMatcher and binds nested deferred embeddingMatcher inside features()", async () => {
	const embedCalls: string[][] = [];
	const embedder = async (texts: string[]): Promise<number[][]> => {
		embedCalls.push([...texts]);
		return texts.map((text) =>
			text.toLowerCase().startsWith("alpha") ? [1, 0] : [0, 1],
		);
	};
	const workflow = createWorkflowChain(
		{
			id: "merge.bare-matcher",
			name: "Bare matcher",
			input: z.array(
				z.object({
					itemId: z.string(),
					canonicalName: z.string(),
					tag: z.string(),
				}),
			),
			result: z.any(),
		},
		{ embedder },
	)
		.andMerge({
			id: "converge",
			fields: {
				identity: features({
					name: by("canonicalName", embeddingMatcher({ threshold: 0.9 })),
					tag: by("tag", exactMatcher()),
				}),
			},
		})
		.toWorkflow();

	const res = await workflow.run([
		{ itemId: "1", canonicalName: "Alpha", tag: "A" },
		{ itemId: "2", canonicalName: "Alpha-two", tag: "A" },
		{ itemId: "3", canonicalName: "Beta", tag: "A" },
	]);
	assert.equal(res.status, "completed");
	assert.equal(embedCalls.length, 1);
	const out = res.result as MergeResult<{
		itemId: string;
		canonicalName: string;
		tag: string;
	}>;
	assert.equal(out.matched.length, 1);
	assert.equal(out.matched[0]?.items.length, 2);
	assert.equal(out.unmatched.length, 1);
});

test("andMerge supports items selector on non-array input and clustering complete / bounded policies", async () => {
	const embedder = async (texts: string[]): Promise<number[][]> =>
		texts.map((text) => {
			if (text === "A") return [1, 0];
			if (text === "B") return [0.9, 0.43589]; // cos(A, B) = 0.9
			return [0.64, 0.76837]; // cos(B, C) ≈ 0.91, cos(A, C) = 0.64
		});

	// Complete linkage prevents A~B, B~C from chaining into {A, B, C}
	const completeWorkflow = createWorkflowChain(
		{
			id: "merge.items-complete",
			name: "Items complete",
			input: z.object({
				entries: z.array(z.object({ id: z.string(), label: z.string() })),
			}),
			result: z.any(),
		},
		{ embedder },
	)
		.andMerge({
			id: "converge",
			items: ({ data }) => data.entries,
			clustering: "complete",
			fields: {
				label: by("label", embeddingMatcher({ threshold: 0.85 })),
			},
			output: (result) => ({
				groups: result.matched.map((g) => g.items.map((i) => i.id)),
				singles: result.unmatched.map((u) => u.item.id),
			}),
		})
		.toWorkflow();

	const completeRes = await completeWorkflow.run({
		entries: [
			{ id: "1", label: "A" },
			{ id: "2", label: "B" },
			{ id: "3", label: "C" },
		],
	});
	assert.equal(completeRes.status, "completed");
	const completeOut = completeRes.result as {
		groups: string[][];
		singles: string[];
	};
	assert.equal(completeOut.groups.length, 1);
	assert.equal(completeOut.groups[0]?.length, 2);
	assert.equal(completeOut.singles.length, 1);

	// Bounded clustering caps group size at maxSize: 2
	const boundedWorkflow = createWorkflowChain({
		id: "merge.bounded",
		name: "Bounded",
		input: z.object({
			entries: z.array(z.object({ id: z.string(), label: z.string() })),
		}),
		result: z.any(),
	})
		.andMerge({
			id: "converge",
			items: ({ data }) => data.entries,
			clustering: { mode: "bounded", maxSize: 2 },
			fields: {
				label: by("label", exactMatcher()),
			},
		})
		.toWorkflow();
	const boundedRes = await boundedWorkflow.run({
		entries: [
			{ id: "1", label: "same" },
			{ id: "2", label: "same" },
			{ id: "3", label: "same" },
		],
	});
	assert.equal(boundedRes.status, "completed");
	const boundedOut = boundedRes.result as MergeResult<{
		id: string;
		label: string;
	}>;
	assert.equal(boundedOut.matched.length, 1);
	assert.equal(boundedOut.matched[0]?.items.length, 2);
	assert.equal(boundedOut.unmatched.length, 1);
});

test("andMerge streams compact prepare output by default and supports includeComparisons opt-in", async () => {
	const embedder = async (texts: string[]): Promise<number[][]> =>
		texts.map((text) => (text === "Alpha" ? [1, 0] : [0.99, 0.14]));

	const defaultWorkflow = createWorkflowChain(
		{
			id: "merge.prepare-omits-comparisons-by-default",
			name: "Prepare omits comparisons by default",
			input: z.array(z.object({ id: z.string(), name: z.string() })),
			result: z.any(),
		},
		{ embedder },
	)
		.andMerge({
			id: "converge",
			fields: {
				name: by("name", embeddingMatcher({ threshold: 0.9 })),
			},
			output: (result) => ({
				groups: result.matched.map((group) => group.items.map((i) => i.id)),
			}),
		})
		.andThen({
			id: "after",
			execute: async ({ data, getStepData }) => {
				const prepared = stepOutput<MergeResult<{ id: string; name: string }>>(
					getStepData,
					"converge-prepare",
				);
				return {
					groups: data.groups,
					downstreamHasComparisons: "comparisons" in data.merge,
					preparedComparisonCount: prepared.comparisons.length,
					preparedMatchedRelationCount:
						prepared.matched[0]?.relations.length ?? 0,
					statsComparisonCount: data.merge.stats.comparisonCount,
				};
			},
		})
		.toWorkflow();

	const defaultRes = await defaultWorkflow.run([
		{ id: "1", name: "Alpha" },
		{ id: "2", name: "Alpha-2" },
	]);
	assert.equal(defaultRes.status, "completed");
	assert.deepEqual(defaultRes.result, {
		groups: [["1", "2"]],
		downstreamHasComparisons: false,
		preparedComparisonCount: 0,
		preparedMatchedRelationCount: 1,
		statsComparisonCount: 1,
	});

	const optInWorkflow = createWorkflowChain(
		{
			id: "merge.opt-in-comparisons",
			name: "Opt-in comparisons",
			input: z.array(z.object({ id: z.string(), name: z.string() })),
			result: z.any(),
		},
		{ embedder },
	)
		.andMerge({
			id: "converge",
			includeComparisons: true,
			fields: {
				name: by("name", embeddingMatcher({ threshold: 0.9 })),
			},
			output: (result) => ({
				count: result.matched.length,
				authorComparisons: result.comparisons.length,
			}),
		})
		.toWorkflow();

	const optInRes = await optInWorkflow.run([
		{ id: "1", name: "Alpha" },
		{ id: "2", name: "Alpha-2" },
	]);
	assert.equal(optInRes.status, "completed");
	const optInOut = optInRes.result as MergeOutput<
		{ count: number; authorComparisons: number },
		{ id: string; name: string }
	>;
	assert.equal(optInOut.authorComparisons, 1);
	assert.equal(optInOut.merge.comparisons?.length, 1);

	assert.throws(
		() =>
			createWorkflowChain({
				id: "merge.invalid-include-comparisons",
				name: "Invalid includeComparisons",
				input: z.array(z.string()),
				result: z.any(),
			}).andMerge({
				id: "converge",
				includeComparisons: "yes" as never,
				fields: { value: { matcher: exactMatcher<string>() } },
			}),
		/includeComparisons must be a boolean/,
	);
});

test("compact prepared results validate relation fields, pair counts, and stat bounds", async () => {
	const matcher: FieldMatcher<string> = {
		[fieldMatcherBrand]: true,
		prepare: () => null,
		compare: (left, right) => ({
			score: left === right ? 1 : 0.2,
			threshold: 0.8,
			passed: left === right,
		}),
	};
	const built = buildMerge<string>({
		id: "compact-integrity",
		fields: { value: { matcher } },
	});
	assert.ok(built.prepare);
	const prepared = (await built.prepare.execute({
		data: ["same", "same", "other"],
	})) as MergeResult<string>;
	assert.equal(prepared.comparisons.length, 0);
	assert.equal(prepared.stats.comparisonCount, 3);

	const validOut = (await built.merge.execute({
		data: JSON.parse(JSON.stringify(prepared)),
	})) as MergeOutput<MergeResult<string>, string>;
	assert.equal(validOut.matched.length, 1);

	// Tampered stats.comparisonCount
	const badPairCount = JSON.parse(
		JSON.stringify(prepared),
	) as MergeResult<string>;
	badPairCount.stats.comparisonCount = 2;
	await assert.rejects(
		built.merge.execute({ data: badPairCount }),
		/stats\.comparisonCount/,
	);

	// Tampered stats.byField score bounds (minScore > meanScore)
	const badBounds = JSON.parse(JSON.stringify(prepared)) as MergeResult<string>;
	badBounds.stats.byField.value = {
		comparisonCount: 3,
		matchCount: 1,
		meanScore: 0.1,
		minScore: 0.5,
		maxScore: 1,
	};
	await assert.rejects(
		built.merge.execute({ data: badBounds }),
		/score bounds/i,
	);

	// Tampered relation field passed/score consistency
	const badRelation = JSON.parse(
		JSON.stringify(prepared),
	) as MergeResult<string>;
	const relField = badRelation.matched[0]?.relations[0]?.fields.value;
	assert.ok(relField);
	relField.score = 0.1;
	await assert.rejects(
		built.merge.execute({ data: badRelation }),
		/passed is inconsistent/i,
	);

	// Lazy path formatting in assertJsonDurable reports exact nested path
	await assert.rejects(
		built.prepare.execute({
			data: ["ok", { bad: Number.POSITIVE_INFINITY }] as unknown as string[],
		}),
		/non-finite number at compact-integrity input\[1\]\.bad/,
	);
});
