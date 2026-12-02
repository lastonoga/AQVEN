import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { exactCover, exactCoverCheck } from "./exact-cover";
import { defineInference } from "./inference";
import { requireSingleSuccess, successfulOutputs } from "./workflow";

interface Decisions {
	inputIds: string[];
	decisions: Array<{ itemId: string; action: string }>;
}

const cover = exactCover<Decisions>({
	refs: (out) => out.decisions.map((d) => d.itemId),
	universe: (out) => out.inputIds,
});

const okData: Decisions = {
	inputIds: ["a", "b", "c"],
	decisions: [
		{ itemId: "a", action: "keep" },
		{ itemId: "b", action: "drop" },
		{ itemId: "c", action: "keep" },
	],
};

test("report: exact cover is ok; counts are exposed", () => {
	const report = cover.report(okData);
	assert.equal(report.ok, true);
	assert.equal(report.selected, 3);
	assert.equal(report.universe, 3);
	assert.deepEqual(report.unknown, []);
	assert.deepEqual(report.duplicates, []);
	assert.deepEqual(report.missing, []);
});

test("report: detects unknown, duplicate and missing — each fault named", () => {
	const report = cover.report({
		inputIds: ["a", "b", "c"],
		decisions: [
			{ itemId: "a", action: "keep" },
			{ itemId: "a", action: "drop" }, // duplicate
			{ itemId: "ZZZ", action: "keep" }, // unknown
			// b and c missing
		],
	});
	assert.equal(report.ok, false);
	assert.deepEqual(report.unknown, ["ZZZ"]);
	assert.deepEqual(report.duplicates, ["a"]);
	assert.deepEqual(report.missing, ["b", "c"]);
});

test("asZodCheck: parse fails on each fault kind, passes on exact cover", () => {
	const schema = z
		.object({
			inputIds: z.array(z.string()),
			decisions: z.array(z.object({ itemId: z.string(), action: z.string() })),
		})
		.check(cover.asZodCheck());

	assert.doesNotThrow(() => schema.parse(okData));

	const duplicate = schema.safeParse({
		inputIds: ["a"],
		decisions: [
			{ itemId: "a", action: "keep" },
			{ itemId: "a", action: "drop" },
		],
	});
	assert.equal(duplicate.success, false);
	assert.ok(
		duplicate.error?.issues.some((i) => i.message.includes("duplicate")),
	);

	const unknown = schema.safeParse({
		inputIds: ["a"],
		decisions: [{ itemId: "ZZZ", action: "keep" }],
	});
	assert.equal(unknown.success, false);
	assert.ok(
		unknown.error?.issues.some((i) => i.message.includes("unknown reference")),
	);

	const missing = schema.safeParse({
		inputIds: ["a", "b"],
		decisions: [{ itemId: "a", action: "keep" }],
	});
	assert.equal(missing.success, false);
	assert.ok(
		missing.error?.issues.some((i) => i.message.includes("missing decision")),
	);
});

test("assert: throws listing every fault; returns report when ok", () => {
	assert.deepEqual(cover.assert(okData).ok, true);
	assert.throws(
		() =>
			cover.assert({
				inputIds: ["a", "b"],
				decisions: [
					{ itemId: "a", action: "keep" },
					{ itemId: "a", action: "drop" },
					{ itemId: "ZZZ", action: "keep" },
				],
			}),
		(error: Error) =>
			error.message.includes("unknown: ZZZ") &&
			error.message.includes("duplicates: a") &&
			error.message.includes("missing: b"),
	);
});

test("asCheck: evaluate surface — passed/failed with the report as details", () => {
	const check = cover.asCheck({
		name: "cover",
		data: (ctx) => ctx.result as Decisions,
	});
	const passed = check.run({ result: okData, items: [] });
	assert.equal(passed.status, "passed");
	const failed = check.run({
		result: { inputIds: ["a"], decisions: [] },
		items: [],
	});
	assert.equal(failed.status, "failed");
	assert.deepEqual(failed.details.missing, ["a"]);
});

test("successfulOutputs: keeps ok outputs in order, drops errors and undefined", () => {
	const items = [
		{ itemKey: "1", status: "ok" as const, output: "one" },
		{ itemKey: "2", status: "error" as const, error: "boom" },
		{ itemKey: "3", status: "ok" as const }, // no output
		{ itemKey: "4", status: "ok" as const, output: "four" },
	];
	assert.deepEqual(successfulOutputs(items), ["one", "four"]);
});

test("requireSingleSuccess: first ok output; throws when none succeeded", () => {
	assert.equal(
		requireSingleSuccess([
			{ itemKey: "1", status: "error" as const, error: "boom" },
			{ itemKey: "2", status: "ok" as const, output: "winner" },
		]),
		"winner",
	);
	assert.throws(
		() =>
			requireSingleSuccess(
				[{ itemKey: "1", status: "error" as const, error: "boom" }],
				"clean-dedup",
			),
		/clean-dedup did not complete/,
	);
});

test("exactCoverCheck supports direct arrays, selector functions, named checks, and validate callbacks", async () => {
	const okCheck = exactCoverCheck({
		id: "cover-ok",
		refs: ["a", "b"],
		universe: ["a", "b"],
	});
	assert.equal(okCheck.id, "cover-ok");
	assert.equal(okCheck.pass, true);
	assert.equal(okCheck.ok, true);
	assert.deepEqual(okCheck.issues, []);

	const badCheck = exactCoverCheck({
		id: "cover-bad",
		refs: ["a", "a", "x"],
		universe: ["a", "b"],
		path: ["decisions"],
	});
	assert.equal(badCheck.pass, false);
	assert.equal(badCheck.ok, false);
	assert.deepEqual(badCheck.report.unknown, ["x"]);
	assert.deepEqual(badCheck.report.duplicates, ["a"]);
	assert.deepEqual(badCheck.report.missing, ["b"]);
	assert.equal(badCheck.issues.length, 3);
	assert.deepEqual(badCheck.issues[0]?.path, ["decisions"]);

	const named = exactCoverCheck<{ result: Decisions }>({
		name: "decisions-cover",
		refs: ({ result }) => result.decisions.map((d) => d.itemId),
		universe: ({ result }) => result.inputIds,
	});
	assert.equal(named.name, "decisions-cover");
	assert.equal(
		named.run({ result: okData, items: [] } as never).status,
		"passed",
	);

	const selector = exactCoverCheck<Decisions>({
		refs: (d) => d.decisions.map((item) => item.itemId),
		universe: (d) => d.inputIds,
	});
	assert.equal(selector(okData).pass, true);

	let calls = 0;
	const agent = {
		generateText: async () => {
			calls += 1;
			return {
				output:
					calls === 1
						? { decisions: [{ itemId: "a" }, { itemId: "a" }] }
						: { decisions: [{ itemId: "a" }, { itemId: "b" }] },
				usage: { totalTokens: 1 },
			};
		},
	} as unknown as import("@voltagent/core").Agent;
	const inf = defineInference({
		agent,
		input: z.object({ ids: z.array(z.string()) }),
		prompt: () => "decide",
		output: z.object({ decisions: z.array(z.object({ itemId: z.string() })) }),
		validate: ({ output, input }) =>
			exactCoverCheck({
				refs: output.decisions.map((d) => d.itemId),
				universe: input.ids,
			}),
	});
	const resolved = await inf.run({ ids: ["a", "b"] });
	assert.equal(calls, 2);
	assert.deepEqual(resolved.decisions, [{ itemId: "a" }, { itemId: "b" }]);
});
