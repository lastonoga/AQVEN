import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolvePolicy } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import { type CheckContext, type CheckOutcome, check } from "./components";

function makeCtx<TResult = unknown, TInput = unknown>(
	result: TResult,
	input?: TInput,
	journal?: Journal,
	runId = "run-check-test",
): CheckContext<TResult, TInput> {
	return {
		journal: journal ?? (undefined as unknown as Journal),
		runId,
		result,
		input: input as TInput,
		items: [],
	};
}

test("check.everyItem collects all violations without truncation and handles onEmpty policies", async () => {
	const rows = Array.from({ length: 40 }, (_, i) => ({
		id: `row-${i}`,
		balance: i < 5 ? 0 : i,
	}));
	const balanced = check.everyItem({
		name: "zero-balance",
		desc: "every invoice balances to 0",
		items: ({ result }: CheckContext<typeof rows>) => result,
		key: (r) => r.id,
		where: (r) =>
			r.balance === 0 ? true : { ok: false, reason: `off by ${r.balance}` },
	});
	assert.ok(
		balanced.rule?.startsWith("for all in result (key: r.id): r.balance === 0"),
	);
	assert.ok(balanced.rule?.includes("off by"));
	assert.equal(balanced.desc, "every invoice balances to 0");
	assert.equal(balanced.threshold, "0 violations");

	const failed = (await balanced.run(makeCtx(rows))) as CheckOutcome;
	assert.equal(failed.status, "failed");
	const details = failed.details as {
		total: number;
		passed: number;
		failed: number;
		violations: Array<{ key: string; reason?: string }>;
	};
	assert.equal(details.total, 40);
	assert.equal(details.passed, 5);
	assert.equal(details.failed, 35);
	assert.equal(details.violations.length, 35, "must never truncate at 25");
	assert.equal(details.violations[34]?.key, "row-39");
	assert.equal(details.violations[34]?.reason, "off by 39");

	assert.equal(
		((await balanced.run(makeCtx([]))) as CheckOutcome).status,
		"passed",
	);
	const failOnEmpty = check.everyItem({
		name: "nonempty-every",
		items: () => [] as Array<{ id: string }>,
		key: (x) => x.id,
		where: () => true,
		onEmpty: "fail",
	});
	assert.equal(
		((await failOnEmpty.run(makeCtx(null))) as CheckOutcome).status,
		"failed",
	);
	const skipOnEmpty = check.everyItem({
		name: "skip-every",
		items: () => [] as Array<{ id: string }>,
		key: (x) => x.id,
		where: () => true,
		onEmpty: "skip",
	});
	assert.equal(
		((await skipOnEmpty.run(makeCtx(null))) as CheckOutcome).status,
		"skipped",
	);
});

test("check.cardinality supports both relation-level and child-collection modes", async () => {
	const tableCard = check.cardinality({
		name: "cluster-count",
		items: ({ result }: CheckContext<string[]>) => result,
		min: 2,
		max: 4,
	});
	assert.equal(tableCard.rule, "|result| satisfies 2 <= count <= 4");
	assert.equal(tableCard.desc, "Collection count stays within bounds");
	assert.equal(
		((await tableCard.run(makeCtx(["a", "b", "c"]))) as CheckOutcome).status,
		"passed",
	);
	assert.equal(
		((await tableCard.run(makeCtx(["a"]))) as CheckOutcome).status,
		"failed",
	);

	const clusters = Array.from({ length: 32 }, (_, i) => ({
		id: `c-${i}`,
		members: i === 0 ? ["m1"] : ([] as string[]),
	}));
	const childCard = check.cardinality({
		name: "nonempty-clusters",
		items: ({ result }: CheckContext<typeof clusters>) => result,
		of: (c) => c.members,
		key: (c) => c.id,
		min: 1,
	});
	assert.equal(childCard.rule, "for all in result: count >= 1 on c.members");
	const childOut = (await childCard.run(makeCtx(clusters))) as CheckOutcome;
	assert.equal(childOut.status, "failed");
	const violations = (childOut.details as { violations: unknown[] }).violations;
	assert.equal(violations.length, 31, "all 31 empty clusters reported");

	assert.throws(() => check.cardinality({ name: "bad", items: () => [] }));
	assert.throws(() =>
		check.cardinality({ name: "bad-range", items: () => [], min: 5, max: 2 }),
	);
});

test("check.uniqueBy supports composite keys via canonicalEquals, fan-out keys, and nullish policies", async () => {
	type Slot = { id: string; room: string | null; hour: number };
	const composite = check.uniqueBy({
		name: "unique-slot",
		items: ({ result }: CheckContext<Slot[]>) => result,
		key: (s) => (s.room === null ? null : { hour: s.hour, room: s.room }),
		itemId: (s) => s.id,
	});

	const okSlots: Slot[] = [
		{ id: "s1", room: "A", hour: 9 },
		{ id: "s2", room: "A", hour: 10 },
		{ id: "s3", room: null, hour: 9 },
		{ id: "s4", room: null, hour: 9 }, // skipped by default SQL UNIQUE nullish="skip"
	];
	assert.equal(
		((await composite.run(makeCtx(okSlots))) as CheckOutcome).status,
		"passed",
	);

	const dupSlots: Slot[] = [...okSlots, { id: "s5", room: "A", hour: 9 }];
	const failedComposite = (await composite.run(
		makeCtx(dupSlots),
	)) as CheckOutcome;
	assert.equal(failedComposite.status, "failed");
	const dups = (
		failedComposite.details as {
			duplicates: Array<{ items: string[]; count: number }>;
		}
	).duplicates;
	assert.equal(dups.length, 1);
	assert.deepEqual(dups[0]?.items, ["s1", "s5"]);

	// Fan-out cross-item disjointness
	const fanOut = check.uniqueBy({
		name: "disjoint-members",
		items: ({
			result,
		}: CheckContext<Array<{ id: string; memberIds: string[] }>>) => result,
		keys: (g) => g.memberIds,
	});
	const fanRes = (await fanOut.run(
		makeCtx([
			{ id: "g1", memberIds: ["a", "b"] },
			{ id: "g2", memberIds: ["b", "c"] },
		]),
	)) as CheckOutcome;
	assert.equal(fanRes.status, "failed");
	assert.deepEqual(
		(fanRes.details as { duplicates: Array<{ key: string; items: string[] }> })
			.duplicates,
		[{ key: "b", count: 2, items: ["g1", "g2"] }],
	);

	// NaN vs null must not collide
	const nanVsNull = check.uniqueBy({
		name: "nan-vs-null",
		items: () => [
			{ id: "1", k: Number.NaN },
			{ id: "2", k: null },
		],
		key: (x) => x.k,
		nullish: "equal",
	});
	assert.equal(
		((await nanVsNull.run(makeCtx(null))) as CheckOutcome).status,
		"passed",
	);
});

test("check.foreignKey validates inclusion against CheckContext.input and equi-join consistent()", async () => {
	type InputCatalog = {
		invoices: Array<{ invoiceId: string; currency: string }>;
	};
	type OutputLines = {
		payments: Array<{
			id: string;
			invoiceId: string | null;
			currency: string;
		}>;
	};

	const fk = check.foreignKey<
		OutputLines,
		OutputLines["payments"][number],
		InputCatalog["invoices"][number],
		string,
		InputCatalog
	>({
		name: "valid-invoice-refs",
		from: ({ result }) => result.payments,
		fromId: (p) => p.id,
		ref: (p) => p.invoiceId,
		to: ({ input }) => input.invoices,
		toKey: (inv) => inv.invoiceId,
		consistent: (payment, invoice) =>
			payment.currency === invoice.currency
				? true
				: { ok: false, reason: "currency_mismatch" },
	});

	const catalog: InputCatalog = {
		invoices: [
			{ invoiceId: "inv-1", currency: "USD" },
			{ invoiceId: "inv-2", currency: "EUR" },
		],
	};
	const validOut: OutputLines = {
		payments: [
			{ id: "p1", invoiceId: "inv-1", currency: "USD" },
			{ id: "p2", invoiceId: null, currency: "USD" },
		],
	};
	assert.equal(
		((await fk.run(makeCtx(validOut, catalog))) as CheckOutcome).status,
		"passed",
	);

	const badOut: OutputLines = {
		payments: [
			{ id: "p1", invoiceId: "inv-999", currency: "USD" },
			{ id: "p2", invoiceId: "inv-2", currency: "USD" },
		],
	};
	const failed = (await fk.run(makeCtx(badOut, catalog))) as CheckOutcome;
	assert.equal(failed.status, "failed");
	assert.deepEqual((failed.details as { violations: unknown[] }).violations, [
		{ from: "p1", ref: "inv-999", reason: "missing_target" },
		{ from: "p2", ref: "inv-2", reason: "currency_mismatch" },
	]);
});

test("check.functionalDependency catches conflicting dependents X -> Y", async () => {
	type Segment = { id: string; speakerCluster: string; role: string };
	const fd = check.functionalDependency({
		name: "speaker-role-fd",
		items: ({ result }: CheckContext<Segment[]>) => result,
		determinant: (s) => s.speakerCluster,
		dependent: (s) => s.role,
		itemId: (s) => s.id,
	});

	assert.equal(
		(
			(await fd.run(
				makeCtx([
					{ id: "1", speakerCluster: "spk_A", role: "doctor" },
					{ id: "2", speakerCluster: "spk_A", role: "doctor" },
					{ id: "3", speakerCluster: "spk_B", role: "patient" },
				]),
			)) as CheckOutcome
		).status,
		"passed",
	);

	const conflict = (await fd.run(
		makeCtx([
			{ id: "1", speakerCluster: "spk_A", role: "doctor" },
			{ id: "2", speakerCluster: "spk_A", role: "patient" },
		]),
	)) as CheckOutcome;
	assert.equal(conflict.status, "failed");
	const violations = (
		conflict.details as {
			violations: Array<{ determinant: string; dependents: unknown[] }>;
		}
	).violations;
	assert.equal(violations.length, 1);
	assert.equal(violations[0]?.determinant, "spk_A");
	assert.equal(violations[0]?.dependents.length, 2);
});

test("check.setCover supports bijection, setEqual, superset, subset, disjoint, and onEmptyExpected", async () => {
	type Pair = { obs: string[]; exp: string[] };
	const make = (
		mode: "bijection" | "setEqual" | "superset" | "subset" | "disjoint",
	) =>
		check.setCover<Pair>({
			name: `cover-${mode}`,
			mode,
			observed: ({ result }) => result.obs,
			expected: ({ result }) => result.exp,
		});

	// bijection: fails on duplicate, passes on 1-to-1
	assert.equal(
		(
			(await make("bijection").run(
				makeCtx({ obs: ["a", "a", "b"], exp: ["a", "b"] }),
			)) as CheckOutcome
		).status,
		"failed",
	);
	assert.equal(
		(
			(await make("bijection").run(
				makeCtx({ obs: ["b", "a"], exp: ["a", "b"] }),
			)) as CheckOutcome
		).status,
		"passed",
	);

	// setEqual: allows duplicates when set matches
	assert.equal(
		(
			(await make("setEqual").run(
				makeCtx({ obs: ["a", "a", "b"], exp: ["a", "b"] }),
			)) as CheckOutcome
		).status,
		"passed",
	);

	// superset: allows extra unknown elements
	assert.equal(
		(
			(await make("superset").run(
				makeCtx({ obs: ["a", "b", "extra"], exp: ["a", "b"] }),
			)) as CheckOutcome
		).status,
		"passed",
	);

	// subset: allows missing expected elements, rejects unknown
	assert.equal(
		(
			(await make("subset").run(
				makeCtx({ obs: ["a"], exp: ["a", "b"] }),
			)) as CheckOutcome
		).status,
		"passed",
	);
	assert.equal(
		(
			(await make("subset").run(
				makeCtx({ obs: ["a", "z"], exp: ["a", "b"] }),
			)) as CheckOutcome
		).status,
		"failed",
	);

	// disjoint: passes when intersection is empty, fails with overlap list otherwise
	assert.equal(
		(
			(await make("disjoint").run(
				makeCtx({ obs: ["x", "y"], exp: ["a", "b"] }),
			)) as CheckOutcome
		).status,
		"passed",
	);
	const disjFail = (await make("disjoint").run(
		makeCtx({ obs: ["x", "b"], exp: ["a", "b"] }),
	)) as CheckOutcome;
	assert.equal(disjFail.status, "failed");
	assert.deepEqual((disjFail.details as { overlap: string[] }).overlap, ["b"]);

	// onEmptyExpected
	const strictNonEmpty = check.setCover<Pair>({
		name: "nonempty-exp",
		mode: "subset",
		observed: ({ result }) => result.obs,
		expected: ({ result }) => result.exp,
		onEmptyExpected: "fail",
	});
	assert.equal(
		((await strictNonEmpty.run(makeCtx({ obs: [], exp: [] }))) as CheckOutcome)
			.status,
		"failed",
	);
	// Direct callable invocation + .name property in ESM strict mode:
	assert.equal(strictNonEmpty.name, "nonempty-exp");
	assert.equal(
		(
			(await strictNonEmpty(
				makeCtx({ obs: ["a"], exp: ["a"] }),
			)) as CheckOutcome
		).status,
		"passed",
	);
});

test("check.attempts enforces maxFailed, maxRunaway, and maxRetries against journaled attempts and llm_retry events", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "check-attempts-"));
	const client = await createPlatformDb(`file:${path.join(dir, "test.db")}`);
	try {
		const journal = new Journal(client);
		await journal.registerDefinition({
			hash: "h-att",
			kind: "probe",
			id: "p-att",
			version: "1",
			content: {},
		});
		const runId = await journal.startRun({
			probeHash: "h-att",
			probeId: "p-att",
			kind: "smoke",
			datasetRef: "ds",
			input: {},
			resolvedPolicy: resolvePolicy({}),
		});

		const a1 = await journal.startAttempt({ runId });
		await journal.completeAttempt(a1, {
			rawOutput: "{}",
			finishReason: "stop",
		});

		const strict = check.attempts({
			maxFailed: 0,
			maxRunaway: 0,
			maxRetries: 1,
		});
		assert.equal(
			strict.rule,
			"failedAttempts <= 0 && runawayAttempts <= 0 && retries <= 1",
		);
		assert.equal(
			check.attempts({ maxFailed: 0 }).rule,
			"failedAttempts <= 0 && runawayAttempts <= inf",
		);
		assert.equal(
			((await strict.run(makeCtx(null, null, journal, runId))) as CheckOutcome)
				.status,
			"passed",
		);

		// Add a runaway attempt (finishReason = 'length') and 2 llm_retry events
		const a2 = await journal.startAttempt({ runId });
		await journal.completeAttempt(a2, {
			rawOutput: "...",
			finishReason: "length",
		});
		await journal.emit(runId, "llm_retry", { attempt: 1 });
		await journal.emit(runId, "llm_retry", { attempt: 2 });

		const failed = (await strict.run(
			makeCtx(null, null, journal, runId),
		)) as CheckOutcome;
		assert.equal(failed.status, "failed");
		const details = failed.details as {
			failedAttempts: number;
			runawayAttempts: number;
			retries: number;
			violations: string[];
		};
		assert.equal(details.failedAttempts, 0);
		assert.equal(details.runawayAttempts, 1);
		assert.equal(details.retries, 2);
		assert.equal(details.violations.length, 2);
	} finally {
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("check.* auto-derives readable field expressions in rule and desc across all built-in checks", () => {
	type Out = {
		decisions: Array<{
			imageId: string;
			clusterId: string;
			label: string;
			valid: boolean;
		}>;
		clusters: Array<{ id: string; memberIds: string[] }>;
	};
	type Inp = { images: Array<{ id: string }> };

	const every = check.everyItem<Out, Out["decisions"][number], Inp>({
		name: "valid-decisions",
		items: ({ result }) => result.decisions,
		key: (decision) => decision.imageId,
		where: (decision) => decision.valid,
	});
	assert.equal(
		every.rule,
		"for all in result.decisions (key: decision.imageId): decision.valid",
	);
	assert.equal(every.desc, "Every item satisfies the predicate");

	const uniq = check.uniqueBy<Out, Out["decisions"][number], string, Inp>({
		name: "unique-image-id",
		items: ({ result }) => result.decisions,
		key: (decision) => decision.imageId,
	});
	assert.equal(uniq.rule, "unique(result.decisions by decision.imageId)");
	assert.equal(uniq.desc, "Keys are unique across items");

	const fk = check.foreignKey<
		Out,
		Out["decisions"][number],
		Inp["images"][number],
		string,
		Inp
	>({
		name: "decision-image-fk",
		from: ({ result }) => result.decisions,
		ref: (decision) => decision.imageId,
		to: ({ input }) => input.images,
		toKey: (img) => img.id,
		nullish: "fail",
	});
	assert.equal(
		fk.rule,
		"result.decisions[decision.imageId] -> input.images[img.id] (nullish: fail)",
	);
	assert.equal(fk.desc, "Referenced keys exist in target collection");

	const fd = check.functionalDependency<
		Out,
		Out["decisions"][number],
		string,
		string,
		Inp
	>({
		name: "cluster-label-fd",
		items: ({ result }) => result.decisions,
		determinant: (d) => d.clusterId,
		dependent: (d) => d.label,
	});
	assert.equal(fd.rule, "in result.decisions: d.clusterId -> d.label");
	assert.equal(fd.desc, "Determinant uniquely determines dependent value");

	const sc = check.setCover<Out, Inp, string>({
		name: "bijection-images",
		mode: "bijection",
		observed: ({ result }) => result.decisions.map((d) => d.imageId),
		expected: ({ input }) => input.images.map((i) => i.id),
	});
	assert.equal(
		sc.rule,
		"bijection(observed: result.decisions.map(d => d.imageId), expected: input.images.map(i => i.id))",
	);
	assert.equal(sc.desc, "1-to-1 bijection between observed and expected sets");
	assert.equal(
		check.attempts({ maxFailed: 0, maxRunaway: 0 }).desc,
		"LLM failed and truncated attempts stay within limits",
	);

	// Multi-branch if/return predicate (~250 chars) stays intact without mid-word chopping (maxLen = 260)
	const multiBranch = check.everyItem<
		{
			decisions: Array<{
				imageId: string;
				action: string;
				groupId: string | null;
				bucketId: string | null;
			}>;
		},
		{
			imageId: string;
			action: string;
			groupId: string | null;
			bucketId: string | null;
		}
	>({
		name: "multi-branch-predicate",
		items: ({ result }) => result.decisions,
		key: (decision) => decision.imageId,
		where: (decision) => {
			if (decision.action === "alpha") {
				return decision.bucketId !== null && decision.groupId !== null;
			}
			if (decision.action === "beta") {
				return decision.groupId !== null && decision.bucketId === null;
			}
			return decision.bucketId === null && decision.groupId === null;
		},
	});
	assert.equal(multiBranch.rule?.includes("…"), false);
	assert.ok(multiBranch.rule?.endsWith("decision.groupId === null }"));
});
