import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
	allowedField,
	collectAllowedMarkers,
	resolveAllowedSets,
	withCompleteness,
} from "./allowed";
import { collectPromptedEnums, promptedEnum } from "./describe";

test("resolveAllowedSets preserves superRefine, refine, check, and promptedEnum metadata", () => {
	const verdict = promptedEnum("verdict", [
		{ value: "approved", description: "all checks pass" },
		{ value: "rejected", description: "issues remain" },
	]);
	const schema = z
		.object({
			verdict: verdict.schema,
			issues: z
				.array(
					z
						.object({
							itemId: allowedField("itemId"),
							note: z.string(),
						})
						.strict(),
				)
				.refine((items) => items.length <= 2, {
					message: "at most two issues",
				}),
		})
		.strict()
		.superRefine((value, ctx) => {
			if (value.verdict === "approved" && value.issues.length > 0) {
				ctx.addIssue({
					code: "custom",
					path: ["issues"],
					message: "approved requires empty issues",
				});
			}
		});

	const resolved = resolveAllowedSets(schema, {
		itemId: z.enum(["a", "b"]),
	});

	// Allowed-set constraint is enforced.
	assert.throws(() =>
		resolved.parse({
			verdict: "rejected",
			issues: [{ itemId: "unknown", note: "bad id" }],
		}),
	);

	// superRefine on object survives schema rebuild.
	assert.throws(
		() =>
			resolved.parse({
				verdict: "approved",
				issues: [{ itemId: "a", note: "contradiction" }],
			}),
		/approved requires empty issues/,
	);

	// refine on array survives schema rebuild.
	assert.throws(
		() =>
			resolved.parse({
				verdict: "rejected",
				issues: [
					{ itemId: "a", note: "1" },
					{ itemId: "b", note: "2" },
					{ itemId: "a", note: "3" },
				],
			}),
		/at most two issues/,
	);

	// promptedEnum metadata on ZodUnion survives schema rebuild.
	const enums = collectPromptedEnums(resolved);
	assert.deepEqual(
		enums.map((entry) => entry.name),
		["verdict"],
	);

	// Valid payload parses cleanly.
	assert.deepEqual(
		resolved.parse({
			verdict: "rejected",
			issues: [{ itemId: "a", note: "valid" }],
		}),
		{
			verdict: "rejected",
			issues: [{ itemId: "a", note: "valid" }],
		},
	);
});

test("resolveAllowedSets and collectAllowedMarkers support discriminatedUnion", () => {
	const schema = z.discriminatedUnion("action", [
		z.object({
			action: z.literal("keep"),
			itemId: allowedField("itemId"),
		}),
		z.object({
			action: z.literal("merge"),
			targetId: allowedField("targetId"),
			sourceIds: z.array(allowedField("itemId")),
		}),
	]);

	assert.deepEqual(collectAllowedMarkers(schema), [
		"itemId",
		"targetId",
		"itemId",
	]);

	const resolved = resolveAllowedSets(schema, {
		itemId: z.enum(["x1", "x2"]),
		targetId: z.enum(["t1", "t2"]),
	});

	assert.ok(resolved instanceof z.ZodDiscriminatedUnion);
	assert.deepEqual(resolved.parse({ action: "keep", itemId: "x1" }), {
		action: "keep",
		itemId: "x1",
	});
	assert.deepEqual(
		resolved.parse({
			action: "merge",
			targetId: "t2",
			sourceIds: ["x1", "x2"],
		}),
		{
			action: "merge",
			targetId: "t2",
			sourceIds: ["x1", "x2"],
		},
	);
	assert.throws(() => resolved.parse({ action: "keep", itemId: "invalid" }));
	assert.throws(() =>
		resolved.parse({
			action: "merge",
			targetId: "invalid",
			sourceIds: ["x1"],
		}),
	);
});

test("resolveAllowedSets and collectAllowedMarkers support record", () => {
	const valueRecord = z.record(z.string(), allowedField("label"));
	assert.deepEqual(collectAllowedMarkers(valueRecord), ["label"]);
	const resolvedValues = resolveAllowedSets(valueRecord, {
		label: z.enum(["alpha", "beta"]),
	});
	assert.deepEqual(resolvedValues.parse({ k1: "alpha" }), { k1: "alpha" });
	assert.throws(() => resolvedValues.parse({ k1: "gamma" }));

	const keyRecord = z.record(allowedField("bucket"), z.number());
	assert.deepEqual(collectAllowedMarkers(keyRecord), ["bucket"]);
	const resolvedKeys = resolveAllowedSets(keyRecord, {
		bucket: z.enum(["b1", "b2"]),
	});
	assert.deepEqual(resolvedKeys.parse({ b1: 1, b2: 2 }), { b1: 1, b2: 2 });
	assert.throws(() => resolvedKeys.parse({ b3: 1 }));
});

test("resolveAllowedSets and collectAllowedMarkers support tuple (fixed and rest)", () => {
	const fixedTuple = z.tuple([allowedField("primary"), z.number()]);
	assert.deepEqual(collectAllowedMarkers(fixedTuple), ["primary"]);
	const resolvedFixed = resolveAllowedSets(fixedTuple, {
		primary: z.enum(["p1", "p2"]),
	});
	assert.deepEqual(resolvedFixed.parse(["p1", 42]), ["p1", 42]);
	assert.throws(() => resolvedFixed.parse(["bad", 42]));

	const restTuple = z.tuple([allowedField("head")], allowedField("tail"));
	assert.deepEqual(collectAllowedMarkers(restTuple), ["head", "tail"]);
	const resolvedRest = resolveAllowedSets(restTuple, {
		head: z.enum(["h1"]),
		tail: z.enum(["t1", "t2"]),
	});
	assert.deepEqual(resolvedRest.parse(["h1", "t1", "t2"]), ["h1", "t1", "t2"]);
	assert.throws(() => resolvedRest.parse(["h1", "t1", "bad"]));
});

test("resolveAllowedSets and collectAllowedMarkers support intersection", () => {
	const schema = z.intersection(
		z.object({ leftId: allowedField("leftId") }),
		z.object({ rightId: allowedField("rightId") }),
	);
	assert.deepEqual(collectAllowedMarkers(schema), ["leftId", "rightId"]);
	const resolved = resolveAllowedSets(schema, {
		leftId: z.enum(["l1"]),
		rightId: z.enum(["r1"]),
	});
	assert.deepEqual(resolved.parse({ leftId: "l1", rightId: "r1" }), {
		leftId: "l1",
		rightId: "r1",
	});
	assert.throws(() => resolved.parse({ leftId: "l1", rightId: "bad" }));
});

test("resolveAllowedSets and collectAllowedMarkers support catch and readonly", () => {
	const catchSchema = z.object({
		category: allowedField("category").catch("fallback"),
	});
	assert.deepEqual(collectAllowedMarkers(catchSchema), ["category"]);
	const resolvedCatch = resolveAllowedSets(catchSchema, {
		category: z.enum(["catA", "catB", "fallback"]),
	});
	assert.deepEqual(resolvedCatch.parse({ category: "catA" }), {
		category: "catA",
	});
	assert.deepEqual(resolvedCatch.parse({ category: "unknown" }), {
		category: "fallback",
	});

	const readonlySchema = z
		.object({
			tag: allowedField("tag"),
		})
		.readonly();
	assert.deepEqual(collectAllowedMarkers(readonlySchema), ["tag"]);
	const resolvedReadonly = resolveAllowedSets(readonlySchema, {
		tag: z.enum(["t1", "t2"]),
	});
	const parsed = resolvedReadonly.parse({ tag: "t1" });
	assert.deepEqual(parsed, { tag: "t1" });
	assert.equal(Object.isFrozen(parsed), true);
	assert.throws(() => resolvedReadonly.parse({ tag: "invalid" }));
});

test("resolveAllowedSets and collectAllowedMarkers support pipe (preprocess and transform)", () => {
	const preprocessed = z.preprocess(
		(val) => val,
		z.object({ item: allowedField("item") }),
	);
	assert.deepEqual(collectAllowedMarkers(preprocessed), ["item"]);
	const resolvedPre = resolveAllowedSets(preprocessed, {
		item: z.enum(["i1"]),
	});
	assert.deepEqual(resolvedPre.parse({ item: "i1" }), { item: "i1" });
	assert.throws(() => resolvedPre.parse({ item: "bad" }));

	const transformed = z
		.object({ item: allowedField("item") })
		.transform((v) => v.item);
	assert.deepEqual(collectAllowedMarkers(transformed), ["item"]);
	const resolvedTrans = resolveAllowedSets(transformed, {
		item: z.enum(["i1"]),
	});
	assert.equal(resolvedTrans.parse({ item: "i1" }), "i1");
	assert.throws(() => resolvedTrans.parse({ item: "bad" }));
});

test("collectAllowedMarkers unwraps withCompleteness wrappers", () => {
	const wrapped = withCompleteness(
		z.object({
			items: z.array(
				z.discriminatedUnion("kind", [
					z.object({ kind: z.literal("a"), id: allowedField("recordId") }),
					z.object({ kind: z.literal("b"), ref: allowedField("groupId") }),
				]),
			),
		}),
		{
			universe: "recordId",
			refs: (out) =>
				out.items.flatMap((entry) => (entry.kind === "a" ? [entry.id] : [])),
		},
	);

	assert.deepEqual(collectAllowedMarkers(wrapped), ["recordId", "groupId"]);
});
