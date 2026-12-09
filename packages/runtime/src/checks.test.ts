import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolvePolicy } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import {
	type CheckContext,
	type CheckOutcome,
	check,
	computeQuoteGrounding,
	createBoundCheck,
} from "./components";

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

test("check.attempts excludes recovered intra-step and superseded-step truncations while still flagging unrecovered runaways", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "check-attempts-recovered-"));
	const client = await createPlatformDb(`file:${path.join(dir, "test.db")}`);
	try {
		const journal = new Journal(client);
		await journal.registerDefinition({
			hash: "h-rec",
			kind: "probe",
			id: "p-rec",
			version: "1",
			content: {},
		});
		const runId = await journal.startRun({
			probeHash: "h-rec",
			probeId: "p-rec",
			kind: "smoke",
			datasetRef: "ds",
			input: {},
			resolvedPolicy: resolvePolicy({}),
		});

		// 1. Earlier failed stage pass whose child step hit finishReason = 'length'
		const oldParent = await journal.startStep({
			runId,
			stepId: "stage.one",
			stepType: "probe",
		});
		const oldChild = await journal.startStep({
			runId,
			stepId: "collect[item-1]",
			stepType: "agent",
			parentStepRowId: oldParent,
		});
		const aOldLen = await journal.startAttempt({
			runId,
			stepRowId: oldChild,
		});
		await journal.completeAttempt(aOldLen, {
			rawOutput: "truncated",
			finishReason: "length",
		});
		await journal.finishStep(oldChild, "success");
		await journal.finishStep(oldParent, "error", { error: "stage failed" });

		// 2. Winning stage pass: intra-step truncation recovered by subsequent clean 'ok' stop
		const winParent = await journal.startStep({
			runId,
			stepId: "stage.one",
			stepType: "probe",
		});
		const winChild = await journal.startStep({
			runId,
			stepId: "collect[item-1]",
			stepType: "agent",
			parentStepRowId: winParent,
		});
		const aMidLen = await journal.startAttempt({
			runId,
			stepRowId: winChild,
		});
		await journal.completeAttempt(aMidLen, {
			rawOutput: "truncated tool turn",
			finishReason: "length",
		});
		const aMidRetry = await journal.startAttempt({
			runId,
			stepRowId: winChild,
		});
		await journal.failAttempt(aMidRetry, "retried", "output truncated");
		const aClean = await journal.startAttempt({
			runId,
			stepRowId: winChild,
		});
		await journal.completeAttempt(aClean, {
			rawOutput: '{"ok":true}',
			finishReason: "stop",
		});
		await journal.finishStep(winChild, "success");
		await journal.finishStep(winParent, "success");

		const gate = check.attempts({ maxFailed: 0, maxRunaway: 0 });
		const recoveredOutcome = (await gate.run(
			makeCtx(null, null, journal, runId),
		)) as CheckOutcome;
		assert.equal(recoveredOutcome.status, "passed");
		assert.equal(
			(recoveredOutcome.details as { runawayAttempts: number }).runawayAttempts,
			0,
		);

		// 3. Unrecovered truncation on an active step still fails maxRunaway: 0
		const tailStep = await journal.startStep({
			runId,
			stepId: "stage.two",
			stepType: "agent",
		});
		const aUnrecovered = await journal.startAttempt({
			runId,
			stepRowId: tailStep,
		});
		await journal.completeAttempt(aUnrecovered, {
			rawOutput: "cut off at end",
			finishReason: "length",
		});
		await journal.finishStep(tailStep, "success");

		const failedOutcome = (await gate.run(
			makeCtx(null, null, journal, runId),
		)) as CheckOutcome;
		assert.equal(failedOutcome.status, "failed");
		assert.equal(
			(failedOutcome.details as { runawayAttempts: number }).runawayAttempts,
			1,
		);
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

test("check.implication evaluates when(x) => then(x), tracks applicable count, and honors onEmpty", async () => {
	type EventRow = {
		id: string;
		kind: "paid" | "free";
		price: number | null;
		currency: string | null;
	};

	const boundCheck = createBoundCheck<EventRow[]>();
	const paidHasPrice = boundCheck.implication({
		name: "paid-requires-price",
		items: ({ result }) => result,
		key: (row) => row.id,
		when: (row) => row.kind === "paid",
		// biome-ignore lint/suspicious/noThenProperty: implication consequent predicate
		then: (row) =>
			row.price !== null && row.price > 0 && row.currency !== null
				? true
				: { ok: false, reason: "missing_price_or_currency" },
	});

	assert.equal(
		paidHasPrice.desc,
		"Conditional field/tuple implication holds whenever antecedent is true",
	);
	assert.ok(
		paidHasPrice.rule?.startsWith('for all in result: row.kind === "paid" =>'),
	);
	assert.equal(paidHasPrice.threshold, "0 violations");

	const validRows: EventRow[] = [
		{ id: "e1", kind: "free", price: null, currency: null },
		{ id: "e2", kind: "paid", price: 25, currency: "EUR" },
		{ id: "e3", kind: "free", price: null, currency: null },
	];
	const passOut = (await paidHasPrice(makeCtx(validRows))) as CheckOutcome;
	assert.equal(passOut.status, "passed");
	assert.deepEqual(passOut.details, {
		total: 3,
		applicable: 1,
		passed: 1,
		failed: 0,
		violations: [],
	});

	const brokenRows: EventRow[] = [
		...validRows,
		{ id: "e4", kind: "paid", price: null, currency: "EUR" },
		{ id: "e5", kind: "paid", price: 0, currency: null },
	];
	const failOut = (await paidHasPrice.run(makeCtx(brokenRows))) as CheckOutcome;
	assert.equal(failOut.status, "failed");
	assert.deepEqual(failOut.details, {
		total: 5,
		applicable: 3,
		passed: 1,
		failed: 2,
		violations: [
			{ key: "e4", reason: "missing_price_or_currency" },
			{ key: "e5", reason: "missing_price_or_currency" },
		],
	});

	// Vacuous pass when no items match antecedent
	const vacuousOut = (await paidHasPrice.run(
		makeCtx([{ id: "e1", kind: "free", price: null, currency: null }]),
	)) as CheckOutcome;
	assert.equal(vacuousOut.status, "passed");
	assert.deepEqual(vacuousOut.details, {
		total: 1,
		applicable: 0,
		passed: 0,
		failed: 0,
		violations: [],
	});

	// Empty collection policies
	assert.equal(
		((await paidHasPrice.run(makeCtx([]))) as CheckOutcome).status,
		"passed",
	);
	const failEmpty = check.implication({
		name: "imp-fail-empty",
		items: () => [] as EventRow[],
		when: () => true,
		// biome-ignore lint/suspicious/noThenProperty: implication consequent predicate
		then: () => true,
		onEmpty: "fail",
	});
	assert.equal(
		((await failEmpty.run(makeCtx(null))) as CheckOutcome).status,
		"failed",
	);
	const skipEmpty = check.implication({
		name: "imp-skip-empty",
		items: () => [] as EventRow[],
		when: () => true,
		// biome-ignore lint/suspicious/noThenProperty: implication consequent predicate
		then: () => true,
		onEmpty: "skip",
	});
	assert.equal(
		((await skipEmpty.run(makeCtx(null))) as CheckOutcome).status,
		"skipped",
	);
});

test("computeQuoteGrounding and check.groundedQuote handle multilingual normalization, punctuation folding, and partial containment", async () => {
	// Cyrillic guillemets + em-dash + case/newline folding
	const cyr = computeQuoteGrounding(
		"«Бассейн с тёплой водой — просто супер!»",
		"Отзыв гостя:\nБассейн с тёплой водой – просто супер, вернёмся снова.",
	);
	assert.deepEqual(cyr, {
		exactSubstring: true,
		tokenContainment: 1,
		score: 1,
	});

	// CJK corner brackets + fullwidth NFKC normalization
	const cjk = computeQuoteGrounding(
		"「露天風呂が２４時間利用可能」",
		"館内の案内：露天風呂が24時間利用可能でとても快適でした。",
	);
	assert.deepEqual(cjk, {
		exactSubstring: true,
		tokenContainment: 1,
		score: 1,
	});

	// Arabic + Latin diacritics
	const arabic = computeQuoteGrounding(
		"“خدمة الاستقبال سريعة وممتازة”",
		"كانت خدمة الاستقبال سريعة وممتازة طوال الإقامة.",
	);
	assert.equal(arabic.exactSubstring, true);
	assert.equal(arabic.score, 1);

	const accented = computeQuoteGrounding(
		"‘café crème très agréable’",
		"Un petit café crème — très agréable le matin!",
	);
	assert.equal(accented.exactSubstring, true);
	assert.equal(accented.score, 1);

	// Ellipsis / partial containment: < 1 score, fails strict 1.0, passes 0.85
	const ellipsis = computeQuoteGrounding(
		"The thermal pool water ... was clean and warm",
		"The thermal pool water in wing B was clean and warm all winter.",
	);
	assert.equal(ellipsis.exactSubstring, false);
	assert.equal(ellipsis.tokenContainment, 1);
	assert.ok(ellipsis.score >= 0.85 && ellipsis.score < 1);

	// Reversed word order must NOT pass as contiguous quote
	const reversed = computeQuoteGrounding("world hello", "hello world");
	assert.equal(reversed.exactSubstring, false);
	assert.equal(reversed.score, 0.5);

	// Empty / nullish inputs
	assert.deepEqual(computeQuoteGrounding("   ", "some text"), {
		exactSubstring: false,
		tokenContainment: 0,
		score: 0,
	});
	assert.deepEqual(computeQuoteGrounding('""', "some text"), {
		exactSubstring: false,
		tokenContainment: 0,
		score: 0,
	});
	assert.deepEqual(computeQuoteGrounding("quote", null), {
		exactSubstring: false,
		tokenContainment: 0,
		score: 0,
	});

	type Claim = { id: string; docId: string; quote: string | null };
	type DocsInput = Record<string, string>;

	const strictQuotes = check.groundedQuote<Claim[], Claim, DocsInput>({
		name: "strict-quotes",
		items: ({ result }) => result,
		key: (c) => c.id,
		quote: (c) => c.quote,
		sourceText: (c, { input }) => input[c.docId],
	});
	assert.equal(
		strictQuotes.desc,
		"Extracted quotes are grounded in their referenced source text",
	);

	const docs: DocsInput = {
		d1: "Le petit-déjeuner était délicieux, varié et servi dès 7h00.",
		d2: "The rooftop terrace offers panoramic mountain views at sunset.",
	};
	const claims: Claim[] = [
		{ id: "c1", docId: "d1", quote: "«petit–déjeuner était délicieux, varié»" },
		{ id: "c2", docId: "d1", quote: null }, // skipped
		{ id: "c3", docId: "d2", quote: "   " }, // empty_quote
		{ id: "c4", docId: "d999", quote: "missing doc" }, // missing_source
		{
			id: "c5",
			docId: "d2",
			quote: "The rooftop terrace offers ... mountain views at sunset",
		}, // non-contiguous fails minContainment=1
		{ id: "c6", docId: "d2", quote: "free helicopter transfer included" }, // hallucinated
	];

	const strictRes = (await strictQuotes.run(
		makeCtx(claims, docs),
	)) as CheckOutcome;
	assert.equal(strictRes.status, "failed");
	const details = strictRes.details as {
		total: number;
		checked: number;
		passed: number;
		failed: number;
		violations: Array<{ key: string; score: number; reason: string }>;
	};
	assert.equal(details.total, 6);
	assert.equal(details.checked, 5);
	assert.equal(details.passed, 1);
	assert.equal(details.failed, 4);
	assert.deepEqual(
		details.violations.map((v) => [v.key, v.reason]),
		[
			["c3", "empty_quote"],
			["c4", "missing_source"],
			["c5", "ungrounded_quote"],
			["c6", "ungrounded_quote"],
		],
	);

	// Relaxed minContainment = 0.85 accepts c5 (ellipsis quote) while still rejecting c6
	const relaxedQuotes = check.groundedQuote<Claim[], Claim, DocsInput>({
		name: "relaxed-quotes",
		items: ({ result }) => result,
		key: (c) => c.id,
		quote: (c) => c.quote,
		sourceText: (c, { input }) => input[c.docId],
		minContainment: 0.85,
	});
	const relaxedRes = (await relaxedQuotes(
		makeCtx([claims[0] as Claim, claims[1] as Claim, claims[4] as Claim], docs),
	)) as CheckOutcome;
	assert.equal(relaxedRes.status, "passed");
	assert.deepEqual(relaxedRes.details, {
		total: 3,
		checked: 2,
		passed: 2,
		failed: 0,
		violations: [],
	});

	assert.throws(() =>
		check.groundedQuote({
			name: "bad-threshold",
			items: () => [],
			quote: () => "",
			sourceText: () => "",
			minContainment: 1.5,
		}),
	);
});
