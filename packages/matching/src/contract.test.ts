import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createWorkflowChain, outputById } from "@aqven/patterns";
import {
	AgentRegistry,
	InMemoryObservabilityAdapter,
	createVoltAgentObservability,
} from "@voltagent/core";
import { z } from "zod";
import {
	type IndexedItem,
	type MergeDiagnostics,
	type MergeOutput,
	type MergeResult,
	type MergeStrategy,
	normalizedMatcher,
} from "./index";

/** Managed in-memory observability lets native workflows settle without a
 * project server or external telemetry. No contract assertions depend on it. */
AgentRegistry.getInstance().setGlobalObservability(
	createVoltAgentObservability({
		storage: new InMemoryObservabilityAdapter({ cleanupIntervalMs: 0 }),
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never),
);

const candidateSchema = z.object({
	modelId: z.string(),
	canonicalName: z.string(),
});

type Candidate = z.infer<typeof candidateSchema>;

const byIdOutputSchema = z.object({
	components: z.array(
		z.object({ id: z.string(), items: z.array(candidateSchema) }),
	),
});
type ByIdOutput = z.infer<typeof byIdOutputSchema>;

function candidateChain(id: string) {
	return createWorkflowChain({
		id,
		name: id,
		input: z.array(candidateSchema),
		result: z.any(),
	});
}

describe("andMerge runtime contract", () => {
	test("canonicalName, not model-generated IDs, drives the complete merge", async () => {
		const inputSchema = z.object({ candidates: z.array(candidateSchema) });
		interface RealOutput {
			groups: readonly (readonly string[])[];
			unmatched: readonly string[];
		}
		let authorOutput: RealOutput | undefined;
		let authorResult: MergeResult<Candidate> | undefined;
		const candidates: Candidate[] = [
			{ modelId: "model-a-generated-17", canonicalName: "Aurora Spa" },
			{ modelId: "model-b-generated-93", canonicalName: "aurora spa" },
			{ modelId: "model-b-generated-04", canonicalName: "Other Sanctuary" },
		];

		const workflow = createWorkflowChain({
			id: "contract.matching.canonical-name",
			name: "Canonical-name merge contract",
			input: inputSchema,
			result: z.any(),
		})
			.andThen({
				id: "normalize",
				execute: async ({ data }): Promise<readonly Candidate[]> =>
					data.candidates,
			})
			.andMerge({
				id: "merge",
				fields: {
					canonicalName: {
						select: (item: Candidate) => item.canonicalName,
						matcher: normalizedMatcher(),
					},
				},
				output: (result): RealOutput => {
					authorResult = result;
					const output: RealOutput = {
						groups: result.matched.map((group) =>
							group.items.map((item) => item.canonicalName),
						),
						unmatched: result.unmatched.map(({ item }) => item.canonicalName),
					};
					authorOutput = output;
					return output;
				},
			})
			.toWorkflow();

		const execution = await workflow.run({ candidates });
		if (execution.status !== "completed") {
			throw new Error(`workflow did not complete: ${execution.status}`);
		}

		const output: MergeOutput<RealOutput, Candidate> = execution.result;
		const diagnostics: MergeDiagnostics<Candidate> = output.merge;
		assert.ok(authorResult);
		assert.ok(authorOutput);
		assert.equal("merge" in authorOutput, false);

		const [left, right, unmatched] = candidates;
		assert.ok(left && right && unmatched);
		assert.notEqual(left.modelId, right.modelId);
		assert.deepEqual(output.groups, [
			[left.canonicalName, right.canonicalName],
		]);
		assert.deepEqual(output.unmatched, [unmatched.canonicalName]);

		assert.deepEqual(
			authorResult.items.map(({ index, item }) => ({ index, item })),
			[
				{ index: 0, item: left },
				{ index: 1, item: right },
				{ index: 2, item: unmatched },
			],
		);
		for (const { writerId } of authorResult.items) {
			assert.equal(typeof writerId, "string");
		}
		assert.deepEqual(authorResult.matched.length, 1);
		assert.deepEqual(
			authorResult.matched[0]?.items.map((item) => item.canonicalName),
			[left.canonicalName, right.canonicalName],
		);
		assert.equal(authorResult.matched[0]?.relations.length, 1);
		assert.deepEqual(
			authorResult.unmatched.map(({ index, item }) => ({ index, item })),
			[{ index: 2, item: unmatched }],
		);

		const pair = (index: number) => {
			const item = candidates[index];
			assert.ok(item);
			return item;
		};
		const expectedPairs = [
			{ leftIndex: 0, rightIndex: 1, match: true, score: 1, passed: true },
			{ leftIndex: 0, rightIndex: 2, match: false, score: 0, passed: false },
			{ leftIndex: 1, rightIndex: 2, match: false, score: 0, passed: false },
		];
		const authorItems = authorResult.items;
		assert.deepEqual(
			authorResult.comparisons.map((comparison) => {
				assert.deepEqual(Object.keys(comparison.fields), ["canonicalName"]);
				const field = comparison.fields.canonicalName;
				assert.ok(field);
				assert.equal("item" in comparison.left, false);
				assert.equal("item" in comparison.right, false);
				return {
					leftIndex: comparison.left.index,
					rightIndex: comparison.right.index,
					leftItem: authorItems[comparison.left.index]?.item,
					rightItem: authorItems[comparison.right.index]?.item,
					match: comparison.match,
					score: comparison.score,
					field: {
						leftValue: field.leftValue,
						rightValue: field.rightValue,
						leftExtracted: field.leftExtracted,
						rightExtracted: field.rightExtracted,
						score: field.score,
						threshold: field.threshold,
						passed: field.passed,
					},
				};
			}),
			expectedPairs.map(({ leftIndex, rightIndex, match, score, passed }) => ({
				leftIndex,
				rightIndex,
				leftItem: pair(leftIndex),
				rightItem: pair(rightIndex),
				match,
				score,
				field: {
					leftValue: pair(leftIndex).canonicalName,
					rightValue: pair(rightIndex).canonicalName,
					leftExtracted: pair(leftIndex).canonicalName,
					rightExtracted: pair(rightIndex).canonicalName,
					score,
					threshold: 1,
					passed,
				},
			})),
		);

		assert.deepEqual(authorResult.stats, {
			inputCount: 3,
			matchedItemCount: 2,
			unmatchedItemCount: 1,
			matchedGroupCount: 1,
			comparisonCount: 3,
			byField: {
				canonicalName: {
					comparisonCount: 3,
					matchCount: 1,
					meanScore: 1 / 3,
					minScore: 0,
					maxScore: 1,
				},
			},
		});
		assert.deepEqual(diagnostics.stats, authorResult.stats);
		assert.equal(diagnostics.comparisons, undefined);
		assert.equal("comparisons" in diagnostics, false);
	});

	test("custom strategy receives indexed items and its full result is preserved", async () => {
		const candidates: Candidate[] = [
			{ modelId: "generated-0", canonicalName: "Left" },
			{ modelId: "generated-1", canonicalName: "Unmatched" },
			{ modelId: "generated-2", canonicalName: "Right" },
		];
		let calls = 0;
		let received: readonly IndexedItem<Candidate>[] | undefined;
		let returnedResult: MergeResult<Candidate> | undefined;
		let outputResult: MergeResult<Candidate> | undefined;

		const strategy: MergeStrategy<Candidate> = (items) => {
			calls += 1;
			received = items;
			const left = items[0];
			const unmatched = items[1];
			const right = items[2];
			assert.ok(left && unmatched && right);
			const comparison: MergeResult<Candidate>["comparisons"][number] = {
				left,
				right,
				match: true,
				score: 0.25,
				fields: {
					custom: {
						leftValue: left.item.canonicalName,
						rightValue: right.item.canonicalName,
						leftExtracted: `extracted:${left.item.canonicalName}`,
						rightExtracted: `extracted:${right.item.canonicalName}`,
						score: 0.25,
						threshold: 0.2,
						passed: true,
					},
				},
			};
			const result: MergeResult<Candidate> = {
				items,
				comparisons: [comparison],
				matched: [
					{
						groupId: "custom-group",
						items: [right.item, left.item],
						relations: [comparison],
					},
				],
				unmatched: [unmatched],
				stats: {
					inputCount: 3,
					matchedItemCount: 2,
					unmatchedItemCount: 1,
					matchedGroupCount: 1,
					comparisonCount: 1,
					byField: {
						custom: {
							comparisonCount: 1,
							matchCount: 1,
							meanScore: 0.25,
							minScore: 0.25,
							maxScore: 0.25,
						},
					},
				},
			};
			returnedResult = result;
			return result;
		};

		const workflow = candidateChain("contract.matching.custom-strategy")
			.andMerge({
				id: "custom",
				strategy,
				output: (result) => {
					outputResult = result;
					return {
						groupIds: result.matched.map((group) => group.groupId),
						groupedNames: result.matched.map((group) =>
							group.items.map((item) => item.canonicalName),
						),
						unmatchedNames: result.unmatched.map(
							({ item }) => item.canonicalName,
						),
					};
				},
			})
			.toWorkflow();
		const execution = await workflow.run(candidates);
		if (execution.status !== "completed") {
			throw new Error(`workflow did not complete: ${execution.status}`);
		}

		assert.equal(calls, 1);
		assert.ok(received);
		assert.deepEqual(
			received.map(({ index, item }) => ({ index, item })),
			candidates.map((item, index) => ({ index, item })),
		);
		assert.ok(returnedResult);
		assert.ok(outputResult);
		assert.deepEqual(outputResult, returnedResult);
		assert.deepEqual(execution.result, {
			groupIds: ["custom-group"],
			groupedNames: [["Right", "Left"]],
			unmatchedNames: ["Unmatched"],
			merge: {
				stats: returnedResult.stats,
			},
		});
	});

	test("outputById returns real IDs/groups and attaches merge diagnostics", async () => {
		const candidates: Candidate[] = [
			{ modelId: "generated-left", canonicalName: "Shared Name" },
			{ modelId: "generated-right", canonicalName: "Shared Name" },
		];
		const workflow = candidateChain("contract.matching.output-by-id")
			.andMerge({
				id: "merge",
				fields: {
					canonicalName: {
						select: (item) => item.canonicalName,
						matcher: normalizedMatcher(),
					},
				},
				output: outputById<Candidate, ByIdOutput>({
					by: "canonicalName",
					schema: byIdOutputSchema,
				}),
			})
			.toWorkflow();
		const execution = await workflow.run(candidates);
		if (execution.status !== "completed") {
			throw new Error(`workflow did not complete: ${execution.status}`);
		}

		const output: MergeOutput<ByIdOutput, Candidate> = execution.result;
		assert.deepEqual(output.components, [
			{ id: "Shared Name", items: candidates },
		]);
		assert.deepEqual(output.merge.stats, {
			inputCount: 2,
			matchedItemCount: 2,
			unmatchedItemCount: 0,
			matchedGroupCount: 1,
			comparisonCount: 1,
			byField: {
				canonicalName: {
					comparisonCount: 1,
					matchCount: 1,
					meanScore: 1,
					minScore: 1,
					maxScore: 1,
				},
			},
		});
		assert.equal(output.merge.comparisons, undefined);
	});

	test("outputById rejects invalid real output before diagnostics are attached", async () => {
		const schemaInputs: unknown[] = [];
		const rejectingSchema = {
			parse(input: unknown): ByIdOutput {
				schemaInputs.push(input);
				throw new Error("intentional output schema rejection");
			},
		};
		const workflow = candidateChain("contract.matching.output-schema-error")
			.andMerge({
				id: "merge",
				fields: {
					canonicalName: {
						select: (item) => item.canonicalName,
						matcher: normalizedMatcher(),
					},
				},
				output: outputById<Candidate, ByIdOutput>({
					by: "canonicalName",
					schema: rejectingSchema,
				}),
			})
			.toWorkflow();
		const execution = await workflow.run([
			{ modelId: "generated", canonicalName: "Invalid Output" },
		]);

		assert.equal(execution.status, "error");
		assert.equal(execution.result, null);
		assert.ok(execution.error instanceof Error);
		assert.match(
			(execution.error as Error).message,
			/intentional output schema rejection/,
		);
		assert.equal(schemaInputs.length, 1);
		const schemaInput = schemaInputs[0];
		assert.ok(schemaInput && typeof schemaInput === "object");
		assert.equal("merge" in schemaInput, false);
	});

	test("default output is the full MergeResult for a minimal unrelated item", async () => {
		const labelSchema = z.object({ label: z.string() });
		type LabelItem = z.infer<typeof labelSchema>;
		const labels: LabelItem[] = [
			{ label: "Alpha" },
			{ label: "alpha" },
			{ label: "Beta" },
		];
		const workflow = createWorkflowChain({
			id: "contract.matching.minimal-item",
			name: "Shape-agnostic default result",
			input: z.array(labelSchema),
			result: z.any(),
		})
			.andMerge({
				id: "merge",
				fields: {
					label: {
						select: (item) => item.label,
						matcher: normalizedMatcher(),
					},
				},
			})
			.toWorkflow();
		const execution = await workflow.run(labels);
		if (execution.status !== "completed") {
			throw new Error(`workflow did not complete: ${execution.status}`);
		}

		const output: MergeOutput<
			MergeResult<LabelItem>,
			LabelItem
		> = execution.result;
		assert.deepEqual(Object.keys(output).sort(), [
			"comparisons",
			"items",
			"matched",
			"merge",
			"stats",
			"unmatched",
		]);
		assert.deepEqual(
			output.items.map(({ index, item }) => ({ index, item })),
			labels.map((item, index) => ({ index, item })),
		);
		assert.deepEqual(
			output.matched.map((group) => group.items.map((item) => item.label)),
			[["Alpha", "alpha"]],
		);
		assert.deepEqual(
			output.unmatched.map(({ index, item }) => ({ index, item })),
			[{ index: 2, item: { label: "Beta" } }],
		);
		assert.equal(output.comparisons.length, 3);
		assert.deepEqual(output.merge.stats, output.stats);
		assert.equal(output.merge.comparisons, undefined);
	});

	test("includeComparisons: true attaches full comparisons to output.merge", async () => {
		const candidates: Candidate[] = [
			{ modelId: "generated-left", canonicalName: "Shared Name" },
			{ modelId: "generated-right", canonicalName: "shared name" },
		];
		let authorResult: MergeResult<Candidate> | undefined;
		const workflow = candidateChain("contract.matching.include-comparisons")
			.andMerge({
				id: "merge",
				includeComparisons: true,
				fields: {
					canonicalName: {
						select: (item) => item.canonicalName,
						matcher: normalizedMatcher(),
					},
				},
				output: (result) => {
					authorResult = result;
					return { count: result.matched.length };
				},
			})
			.toWorkflow();
		const execution = await workflow.run(candidates);
		if (execution.status !== "completed") {
			throw new Error(`workflow did not complete: ${execution.status}`);
		}
		assert.ok(authorResult);
		const output: MergeOutput<{ count: number }, Candidate> = execution.result;
		assert.deepEqual(output.merge.stats, authorResult.stats);
		assert.deepEqual(output.merge.comparisons, authorResult.comparisons);
		assert.equal(output.merge.comparisons?.length, 1);
	});
});
