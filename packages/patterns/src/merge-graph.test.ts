import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { withScope } from "@aqven/core";
import { exactMatcher, mergeItems, withNullish } from "@aqven/matching";
import {
	type Agent,
	AgentRegistry,
	InMemoryObservabilityAdapter,
	createVoltAgentObservability,
} from "@voltagent/core";
import { z } from "zod";

AgentRegistry.getInstance().setGlobalObservability(
	createVoltAgentObservability({
		storage: new InMemoryObservabilityAdapter({ cleanupIntervalMs: 0 }),
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never),
);
import {
	allowedField,
	buildCriticLoop,
	createWorkflowChain,
	defineInference,
	extractPromptPlaceholders,
	formatMinuteToHhMm,
	packMergeShards,
	parseHhMmToMinute,
	pickMostFrequent,
	prepareJsonItems,
	promptedEnum,
	resolveMergeGraph,
	selectCrossShardGroups,
	uniqueByKey,
	validateMergeGraph,
	validateScheduleSlots,
	withCompleteness,
} from "./index";

describe("merge-graph, sharding, deduplication, and schedule primitives", () => {
	test("validateMergeGraph and resolveMergeGraph handle transitive chains and reject cycles/self/dropped/missing targets", () => {
		const validDecisions = [
			{ id: "n1", action: "keep" as const, mergeIntoId: null },
			{ id: "n2", action: "merge" as const, mergeIntoId: "n1" },
			{ id: "n3", action: "merge" as const, mergeIntoId: "n2" },
			{ id: "n4", action: "drop" as const, mergeIntoId: null },
		];
		assert.deepEqual(validateMergeGraph(validDecisions), []);

		const resolved = resolveMergeGraph(validDecisions, {
			id: (d) => d.id,
			action: (d) => d.action,
			targetId: (d) => d.mergeIntoId,
			universe: ["n1", "n2", "n3", "n4"],
		});
		assert.deepEqual(resolved.keptIds, ["n1"]);
		assert.deepEqual(resolved.droppedIds, ["n4"]);
		assert.deepEqual(resolved.rootById, { n1: "n1", n2: "n1", n3: "n1" });
		assert.deepEqual(resolved.membersByRootId, { n1: ["n1", "n2", "n3"] });
		assert.equal(resolved.groups.length, 1);
		assert.deepEqual(resolved.groups[0]?.memberIds, ["n1", "n2", "n3"]);

		// Cycle, self-merge, dropped target, missing target:
		const invalidDecisions = [
			{ candidateId: "a", mode: "merge" as const, into: "b" },
			{ candidateId: "b", mode: "merge" as const, into: "a" },
			{ candidateId: "c", mode: "merge" as const, into: "c" },
			{ candidateId: "d", mode: "drop" as const, into: null },
			{ candidateId: "e", mode: "merge" as const, into: "d" },
			{ candidateId: "f", mode: "merge" as const, into: "ghost" },
		];
		const spec = {
			id: (d: (typeof invalidDecisions)[number]) => d.candidateId,
			action: (d: (typeof invalidDecisions)[number]) => d.mode,
			targetId: (d: (typeof invalidDecisions)[number]) => d.into,
			idField: "candidateId",
			targetField: "into",
		};
		const issues = validateMergeGraph(invalidDecisions, spec);
		assert.equal(issues.length, 5);
		assert.ok(issues.some((i) => i.message.includes("cycle detected")));
		assert.ok(
			issues.some((i) => i.message.includes("cannot merge into itself")),
		);
		assert.ok(issues.some((i) => i.message.includes("dropped node")));
		assert.ok(issues.some((i) => i.message.includes("unknown node")));
		assert.throws(
			() => resolveMergeGraph(invalidDecisions, spec),
			/Invalid merge graph/,
		);
	});

	test("packMergeShards preserves bijection & splits oversized components; selectCrossShardGroups filters cross-shard collisions", async () => {
		const items = [
			{ id: "c1", kind: "b", tag: "same" },
			{ id: "c2", kind: "b", tag: "same" },
			{ id: "c3", kind: "b", tag: "same" },
			{ id: "c4", kind: "a", tag: "solo-1" },
			{ id: "c5", kind: "a", tag: "solo-2" },
		];
		const mergeRes = await mergeItems(items, {
			fields: { tag: { select: (x) => x.tag, matcher: exactMatcher() } },
		});
		const shards = packMergeShards(mergeRes, items, {
			idOf: (x) => x.id,
			maxShardSize: 2,
			sortKey: (x) => x.kind,
		});
		assert.equal(
			shards.every((s) => s.items.length <= 2),
			true,
		);
		assert.deepEqual(shards.flatMap((s) => s.itemIds).sort(), [
			"c1",
			"c2",
			"c3",
			"c4",
			"c5",
		]);
		assert.equal(shards[0]?.shardId, "shard-0001");

		// Pass-2 cross-shard detection:
		const pass2Entries = [
			{ shardId: "shard-0001", svcId: "s1", label: "dup" },
			{ shardId: "shard-0002", svcId: "s2", label: "dup" },
			{ shardId: "shard-0001", svcId: "s3", label: "intra" },
			{ shardId: "shard-0001", svcId: "s4", label: "intra" },
		];
		const pass2Merge = await mergeItems(pass2Entries, {
			fields: { label: { select: (x) => x.label, matcher: exactMatcher() } },
		});
		const xshard = selectCrossShardGroups(pass2Merge, {
			shardOf: (x) => x.shardId,
			idOf: (x) => x.svcId,
		});
		assert.equal(xshard.length, 1);
		assert.equal(xshard[0]?.groupId, "xshard-0001");
		assert.deepEqual(xshard[0]?.itemIds, ["s1", "s2"]);
		assert.deepEqual(xshard[0]?.shardIds, ["shard-0001", "shard-0002"]);
	});

	test("uniqueByKey avoids delimiter collisions via stableStringify and pickMostFrequent breaks ties deterministically", () => {
		const deduped = uniqueByKey(
			[
				[
					{ parts: ["a:b", "c"], meta: { x: 1, y: 2 } },
					{ parts: ["a", "b:c"], meta: { y: 2, x: 1 } },
				],
				[{ parts: ["a:b", "c"], meta: { y: 2, x: 1 } }],
			],
			(item) => ({ parts: item.parts, meta: item.meta }),
		);
		assert.equal(deduped.length, 2);

		assert.equal(
			pickMostFrequent(["Indoor Pool", "Pool", "Indoor Pool"]),
			"Indoor Pool",
		);
		// Tie in count -> shortest trimmed spelling wins:
		assert.equal(pickMostFrequent(["  Longer Name ", "Short"]), "Short");
		// Tie in count & length -> first input order wins:
		assert.equal(pickMostFrequent(["Alpha", "Bravo"]), "Alpha");
		// Weighted candidates:
		assert.equal(
			pickMostFrequent([
				{ value: "Variant A", weight: 1 },
				{ value: "Variant B", weight: 3 },
			]),
			"Variant B",
		);
	});

	test("parseHhMmToMinute, formatMinuteToHhMm, and validateScheduleSlots enforce 24-hour HH:mm invariants", () => {
		assert.equal(parseHhMmToMinute("00:00"), 0);
		assert.equal(parseHhMmToMinute("09:30"), 570);
		assert.equal(parseHhMmToMinute("23:59"), 1439);
		assert.equal(parseHhMmToMinute("24:00"), null);
		assert.equal(parseHhMmToMinute("9:30"), null);
		assert.equal(parseHhMmToMinute("12:60"), null);

		assert.equal(formatMinuteToHhMm(0), "00:00");
		assert.equal(formatMinuteToHhMm(570), "09:30");
		assert.equal(formatMinuteToHhMm(1439), "23:59");
		assert.throws(() => formatMinuteToHhMm(-1));
		assert.throws(() => formatMinuteToHhMm(1440));

		assert.deepEqual(
			validateScheduleSlots([
				{ start: "08:00", end: "12:00" },
				{ start: "14:00", end: null },
			]),
			[],
		);
		const slotErrors = validateScheduleSlots([
			{ start: "25:00", end: "12:00" },
			{ start: "14:00", end: "14:00" },
			{ start: "16:00", end: "15:00" },
		]);
		assert.equal(slotErrors.length, 3);
	});
});

describe("Part A patterns fixes (H5, H6, M8.1, C3, critic-loop +N more)", () => {
	test("H5 & M8.1: Unicode prompt placeholders, Unicode structural repair hints, and zero 20-issue truncation", async () => {
		assert.deepEqual(
			extractPromptPlaceholders(
				'Привет {{объект_1}} и {{ список.элементов }} (не {{{triple}}} и не {{ "a": 1 }})',
			),
			["объект_1", "список.элементов"],
		);

		// Unicode Cyrillic structural repair + >20 issues preserved without truncation:
		const statusEnum = promptedEnum("решение", [
			{ value: "оставить", description: "Сохранить запись" },
			{ value: "влить", description: "Объединить с другой" },
			{ value: "удалить", description: "Отбросить" },
		]);
		const itemSchema = z
			.object({
				код: allowedField("код"),
				решение: statusEnum.schema,
				цель: z.string().nullable(),
			})
			.strict();
		const universe = Array.from({ length: 25 }, (_, i) => `эл_${i + 1}`);
		const outputSchema = withCompleteness(
			z.object({ элементы: z.array(itemSchema) }).strict(),
			{
				universe: "код",
				refs: (out) => out.элементы.map((x) => x.код),
			},
		);

		const prompts: string[] = [];
		const events: Array<{ type: string; payload: unknown }> = [];
		let round = 0;
		const agent = {
			generateText: async (prompt: string) => {
				prompts.push(prompt);
				round += 1;
				if (round === 1) {
					return {
						output: {
							элементы: universe.slice(0, 24).map((id) => ({
								код: id,
								решение: "оставить",
								цель: null,
							})),
						},
						usage: { totalTokens: 10 },
					};
				}
				if (round === 2) {
					return {
						output: {
							элементы: [
								{ код: "эл_1", решение: "оставить", цель: null },
								{ код: "эл_2", решение: "удалить", цель: null },
								...universe.slice(2).map((id) => ({
									код: id,
									решение: "влить",
									цель: "эл_2",
								})),
							],
						},
						usage: { totalTokens: 10 },
					};
				}
				return {
					output: {
						элементы: universe.map((id) => ({
							код: id,
							решение: "оставить",
							цель: null,
						})),
					},
					usage: { totalTokens: 10 },
				};
			},
		} as unknown as Agent;

		const inference = defineInference({
			agent,
			prompt: () => "Проверь элементы",
			allowedSets: { код: () => universe },
			output: outputSchema,
			repair: { maxRounds: 2 },
			validate: ({ output }) => {
				const byCode = new Map(output.элементы.map((x) => [x.код, x]));
				return output.элементы.flatMap((entry, idx) => {
					if (entry.решение !== "влить") return [];
					const target = entry.цель ? byCode.get(entry.цель) : undefined;
					if (!target || target.решение === "удалить") {
						return [
							{
								path: ["элементы", idx, "цель"],
								message: `недопустимая ссылка: ${entry.цель ?? ""}`,
							},
						];
					}
					return [];
				});
			},
		});

		await withScope(
			{
				runId: "r-unicode",
				policy: {
					concurrency: "sequential",
					concurrencyLimit: 1,
					retry: "none",
					maxRetries: 0,
				},
				journal: {
					startStep: async () => "s1",
					finishStep: async () => {},
					emit: async (_runId: string, type: string, payload: unknown) => {
						events.push({ type, payload });
					},
				},
			},
			() => inference.run({}),
		);

		assert.equal(prompts.length, 3);
		assert.match(prompts[1] ?? "", /Missing IDs: эл_25/);

		const repairPrompt = prompts[2] ?? "";
		// Structural hint derived in Russian field/value names without any English dictionary:
		assert.match(repairPrompt, /Valid targets \(решение=оставить\): эл_1/);
		// Issue #23 (index 24 > 20) is present in BOTH the repair prompt and the journaled event:
		assert.match(repairPrompt, /элементы\.24\.цель/);
		const retryEvents = events.filter((e) => e.type === "llm_retry");
		const retryPayload = retryEvents[1]?.payload as {
			details: { issuesCount: number; issuesTop: unknown[]; issues: unknown[] };
		};
		assert.equal(retryPayload.details.issuesCount, 23);
		assert.equal(retryPayload.details.issuesTop.length, 23);
		assert.equal(retryPayload.details.issues.length, 23);
	});

	test("H6: prepareJsonItems honors ref.only before applying limit", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "aqven-dataset-only-"));
		try {
			const datasetPath = path.join(dir, "items.json");
			writeFileSync(
				datasetPath,
				JSON.stringify({
					records: [
						{ itemId: "a", val: 1 },
						{ itemId: "b", val: 2 },
						{ itemId: "c", val: 3 },
						{ itemId: "d", val: 4 },
					],
				}),
			);
			const prepare = prepareJsonItems<{
				records: Array<{ itemId: string; val: number }>;
			}>({
				select: (ds) => ds.records,
			});

			const filtered = await prepare({
				datasetPath,
				only: ["b", "d"],
				limit: 1,
			});
			assert.deepEqual(filtered.items, [{ itemId: "b", val: 2 }]);

			const emptyOnly = await prepare({ datasetPath, only: [] });
			assert.deepEqual(emptyOnly.items, []);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("C3 in patterns/merge.ts: durable andMerge replay validates stats with notApplicable pairs excluded", async () => {
		interface Item {
			label: string;
			opt: string | null;
		}
		const embedder = async (texts: string[]) => texts.map(() => [1, 0]);
		const wf = createWorkflowChain({
			id: "test.merge.not-applicable",
			name: "Merge notApplicable stats",
			input: z.array(
				z.object({ label: z.string(), opt: z.string().nullable() }),
			),
			result: z.any(),
		})
			.andMerge({
				id: "m",
				groupIdPrefix: "grp",
				resources: { embedder },
				fields: {
					label: {
						select: (x: Item) => x.label,
						matcher: exactMatcher(),
					},
					opt: {
						select: (x: Item) => x.opt,
						matcher: withNullish(
							"skip",
							Object.assign(exactMatcher(), {
								prepare: async (vals: readonly unknown[]) => vals.length,
							}),
						),
					},
				},
			})
			.toWorkflow();

		const exec = await wf.run([
			{ label: "A", opt: null },
			{ label: "A", opt: "x" },
			{ label: "A", opt: "y" },
		]);
		assert.equal(exec.status, "completed");
		assert.equal(exec.result.matched[0]?.groupId, "grp-0");
		assert.deepEqual(exec.result.stats.byField.opt, {
			comparisonCount: 1,
			matchCount: 0,
			meanScore: 0,
			minScore: 0,
			maxScore: 0,
		});
	});

	test("critic-loop initialOutput validation error appends (+N more) and preserves full issues array", async () => {
		const writerInf = defineInference({
			input: z.object({}).strict(),
			agent: {
				generateText: async () => ({ output: { items: [] } }),
			} as unknown as Agent,
			prompt: () => "Write",
			output: z.object({ items: z.array(z.number().min(10)) }).strict(),
		});
		const built = buildCriticLoop({
			id: "loop-many-issues",
			initialOutput: { items: [1, 2, 3, 4, 5, 6, 7] },
			writer: {
				inference: writerInf,
				input: () => ({}),
			},
		});

		await assert.rejects(
			() =>
				(built.initial.execute as (ctx: { data: unknown }) => Promise<unknown>)(
					{ data: {} },
				),
			(err: unknown) => {
				assert.ok(err instanceof Error);
				assert.match(err.message, /\(\+2 more\)$/);
				const structured = err as Error & {
					issues?: unknown[];
					details?: { issuesCount: number; issues: unknown[] };
				};
				assert.equal(structured.issues?.length, 7);
				assert.equal(structured.details?.issuesCount, 7);
				assert.equal(structured.details?.issues.length, 7);
				return true;
			},
		);
	});
});
