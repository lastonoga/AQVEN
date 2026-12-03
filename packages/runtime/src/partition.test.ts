import assert from "node:assert/strict";
import { test } from "node:test";
import {
	PartitionExtractionError,
	type StabilityPartitionSpec,
	adjustedRandIndex,
	computePartitionReport,
	partitionF1,
} from "./partition";
import {
	computeStability,
	resolveCompareRules,
	stabilitySpecDiagnostics,
} from "./stability";

const labelPartition: StabilityPartitionSpec<{
	mechanism: "entity-labels";
	universe: string;
	label: string;
}> = {
	declaration: {
		mechanism: "entity-labels",
		universe: "universe",
		label: "cluster",
	},
	extract: (result) => {
		const input = result as {
			universe: string[];
			labels: Record<string, string>;
		};
		return {
			universe: input.universe,
			assignments: new Map(Object.entries(input.labels)),
		};
	},
};

function close(actual: number, expected: number, tolerance = 1e-12): void {
	assert.ok(
		Math.abs(actual - expected) <= tolerance,
		`${actual} ≠ ${expected} ± ${tolerance}`,
	);
}

function labeledResult(input: {
	universe?: string[];
	labels: Record<string, string>;
}): unknown {
	return {
		universe: input.universe ?? ["a", "b", "c", "d"],
		labels: input.labels,
	};
}

function partitionOutcomes(
	results: unknown[],
): Array<{ runId: string; status: string; result: unknown }> {
	return results.map((result, index) => ({
		runId: `r${index + 1}`,
		status: "done",
		result,
	}));
}

function partitionReport(results: unknown[]) {
	return computeStability(partitionOutcomes(results), {
		items: () => [],
		partition: labelPartition,
	}).partitionReport;
}

test("ARI matches known sklearn-semantics examples and ignores cluster names", () => {
	close(adjustedRandIndex([0, 0, 1, 2], [0, 0, 1, 2]), 1);
	close(adjustedRandIndex([0, 0, 1, 2], ["x", "x", "y", "z"]), 1);
	close(adjustedRandIndex([0, 0, 1, 1], [1, 1, 0, 0]), 1);
	close(adjustedRandIndex([0, 0, 1, 2], [0, 0, 1, 1]), 4 / 7);
	close(adjustedRandIndex([0, 0, 1, 1], [0, 1, 0, 1]), -0.5);
	close(
		adjustedRandIndex([0, 0, 1, 2], [0, 0, 1, 1]),
		adjustedRandIndex([0, 0, 1, 1], [0, 0, 1, 2]),
	);
});

test("ARI of independent balanced labellings is near the chance baseline", () => {
	const a: number[] = [];
	const b: number[] = [];
	for (let row = 0; row < 100; row += 1) {
		for (let column = 0; column < 100; column += 1) {
			a.push(row);
			b.push(column);
		}
	}
	const score = adjustedRandIndex(a, b);
	assert.ok(score < 0);
	assert.ok(Math.abs(score) < 0.011, `chance-like ARI was ${score}`);
});

test("ARI degenerate conventions: identical degenerate = 1, different = 0", () => {
	close(adjustedRandIndex([0, 1, 2, 3], ["a", "b", "c", "d"]), 1);
	close(adjustedRandIndex([0, 0, 0, 0], ["a", "a", "a", "a"]), 1);
	close(adjustedRandIndex([0, 1, 2, 3], [0, 0, 0, 0]), 0);
	close(adjustedRandIndex([0, 0, 1, 2], [0, 0, 1, 1]), 4 / 7);
});

test("pairwise F1 follows co-membership precision and recall", () => {
	close(partitionF1([0, 0, 1, 2], ["x", "x", "y", "y"]), 2 / 3);
	close(partitionF1([0, 0, 1, 2], ["x", "x", "y", "z"]), 1);
	close(partitionF1([0, 1, 2, 3], [0, 0, 0, 0]), 0);
	close(partitionF1([0, 1, 2, 3], ["a", "b", "c", "d"]), 1);
});

test("partition report computes ARI, heatmap and co-membership with missing entities as singletons", () => {
	const report = partitionReport([
		labeledResult({
			labels: { a: "first", b: "first", c: "second" },
			// d is absent and therefore a singleton, not part of a shared cluster.
		}),
		labeledResult({
			labels: { a: "renamed", b: "renamed", c: "new", d: "new" },
		}),
	]);
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	close(report.ari.mean, 4 / 7);
	close(report.ari.min, 4 / 7);
	close(report.ari.max, 4 / 7);
	assert.equal(report.pairCount, 1);
	assert.equal(report.exactPairs, 0);
	assert.equal(report.exactPairRate, 0);
	assert.deepEqual(report.heatmap.runIds, ["r1", "r2"]);
	assert.equal(report.heatmap.values.length, 2);
	close(report.heatmap.values[0]?.[0] ?? Number.NaN, 1);
	close(report.heatmap.values[0]?.[1] ?? Number.NaN, 4 / 7);
	close(report.heatmap.values[1]?.[0] ?? Number.NaN, 4 / 7);
	close(report.heatmap.values[1]?.[1] ?? Number.NaN, 1);
	const byEntity = new Map(
		report.entities.map((entity) => [entity.entityId, entity]),
	);
	assert.equal(byEntity.get("a")?.exactNeighborhoodAllRuns, true);
	assert.equal(byEntity.get("b")?.meanJaccard, 1);
	assert.equal(byEntity.get("c")?.meanJaccard, 0);
	assert.equal(byEntity.get("c")?.minJaccard, 0);
	assert.deepEqual(byEntity.get("c")?.worstPair, {
		aRunId: "r1",
		bRunId: "r2",
		jaccard: 0,
		added: ["d"],
		removed: [],
	});
	assert.deepEqual(byEntity.get("d")?.worstPair.added, ["c"]);
});

test("label-only changes preserve the partition and produce ARI=1", () => {
	const report = partitionReport([
		labeledResult({ labels: { a: "one", b: "one" } }),
		labeledResult({ labels: { b: "different", a: "different" } }),
	]);
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	assert.equal(report.ari.mean, 1);
	assert.equal(report.exactPairs, 1);
	assert.equal(report.exactPairRate, 1);
	assert.equal(report.pairs[0]?.degenerate, false);
	assert.ok(report.entities.every((entity) => entity.exactNeighborhoodAllRuns));
});

test("memberships expose the per-run cluster of every entity, null when absent", () => {
	const report = partitionReport([
		labeledResult({
			labels: { a: "first", b: "first", c: "second" },
			// d is absent in r1.
		}),
		labeledResult({
			labels: { a: "renamed", b: "renamed", c: "new", d: "new" },
		}),
	]);
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	const byEntity = new Map(
		report.memberships?.map((entry) => [entry.entityId, entry.clusters]),
	);
	assert.equal(byEntity.size, 4);
	// Absent entities are null on that side, never an invented label.
	assert.deepEqual(byEntity.get("d"), [null, "new"]);
	// Label renames show up as different display values; ARI stays label-free.
	assert.deepEqual(byEntity.get("a"), ["first", "renamed"]);
	assert.deepEqual(byEntity.get("c"), ["second", "new"]);
});

test("pair report marks all-singleton versus one-cluster comparison as degenerate", () => {
	const report = partitionReport([
		labeledResult({ labels: { a: "1", b: "2", c: "3", d: "4" } }),
		labeledResult({ labels: { a: "all", b: "all", c: "all", d: "all" } }),
	]);
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	assert.equal(report.ari.mean, 0);
	assert.equal(report.degeneratePairs, 1);
	assert.equal(report.pairs[0]?.degenerate, true);
});

test("empty universe and fewer than two completed runs are explicitly not applicable", () => {
	const empty = partitionReport([
		labeledResult({ universe: [], labels: {} }),
		labeledResult({ universe: [], labels: {} }),
	]);
	assert.deepEqual(empty, {
		status: "not_applicable",
		reason: "empty_universe",
		universeSize: 0,
		runIds: ["r1", "r2"],
	});
	const one = computeStability(
		[
			{ runId: "done", status: "done", result: labeledResult({ labels: {} }) },
			{
				runId: "error",
				status: "error",
				result: labeledResult({ universe: ["different"], labels: {} }),
			},
		],
		{ items: () => [], partition: labelPartition },
	).partitionReport;
	assert.deepEqual(one, {
		status: "not_applicable",
		reason: "insufficient_completed_runs",
		universeSize: 4,
		runIds: ["done"],
	});
});

test("universe mismatch, duplicate universe ids and outside assignments are measurement errors", () => {
	const mismatch = partitionReport([
		labeledResult({ universe: ["a"], labels: {} }),
		labeledResult({ universe: ["b"], labels: {} }),
	]);
	assert.equal(mismatch?.status, "measurement_error");
	if (mismatch?.status === "measurement_error") {
		assert.ok(
			mismatch.errors.some((error) => error.code === "universe_mismatch"),
		);
	}
	const outside = partitionReport([
		labeledResult({ universe: ["a"], labels: {} }),
		labeledResult({ universe: ["a"], labels: { b: "bad" } }),
	]);
	assert.equal(outside?.status, "measurement_error");
	if (outside?.status === "measurement_error") {
		assert.ok(outside.errors.some((error) => error.code === "unknown_entity"));
	}
	const duplicateUniverse = partitionReport([
		labeledResult({ universe: ["a", "a"], labels: {} }),
		labeledResult({ universe: ["a"], labels: {} }),
	]);
	assert.equal(duplicateUniverse?.status, "measurement_error");
	if (duplicateUniverse?.status === "measurement_error") {
		assert.ok(
			duplicateUniverse.errors.some(
				(error) =>
					error.code === "duplicate_universe_entity" &&
					error.runId === "r1" &&
					error.entityId === "a",
			),
		);
	}
});

test("a custom extractor error is reported as measurement error, never a thrown report", () => {
	const report = computeStability(
		partitionOutcomes([labeledResult({ labels: {} })]),
		{
			items: () => [],
			partition: {
				declaration: { mechanism: "duplicate-check" },
				extract: () => {
					throw new PartitionExtractionError(
						"duplicate_assignment",
						'duplicate partition assignment for entity "a"',
						"a",
					);
				},
			},
		},
	).partitionReport;
	assert.equal(report?.status, "measurement_error");
	if (report?.status === "measurement_error") {
		assert.ok(
			report.errors.some(
				(error) =>
					error.code === "duplicate_assignment" &&
					error.runId === "r1" &&
					error.entityId === "a",
			),
		);
	}
});

test("partition {of, clusterBy} derives labels from stability items, with absent entities as singletons", () => {
	const items = (result: unknown): Array<Record<string, unknown>> =>
		(result as { items: Array<Record<string, unknown>> }).items;
	const report = computeStability(
		partitionOutcomes([
			{
				items: [
					{ kind: "entity", name: "Alpha", category: "first" },
					{ kind: "entity", name: "Beta", category: "first" },
					{ kind: "entity", name: "Gamma", category: "second" },
				],
			},
			{
				items: [
					{ kind: "entity", name: "Alpha", category: "first" },
					{ kind: "entity", name: "Beta", category: "first" },
					{ kind: "entity", name: "Gamma", category: "second" },
					{ kind: "entity", name: "Delta", category: "second" },
				],
			},
		]),
		{
			items,
			fields: { kind: "exact", name: "normalized", category: "normalized" },
			identity: "name",
			partition: { of: "entity", clusterBy: "category" },
		},
	).partitionReport;
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	close(report.ari.mean, 4 / 7);
	close(report.f1.mean, 2 / 3);
	assert.equal(report.universeSize, 4);
	assert.deepEqual(
		report.runs.map((run) => [run.itemCount, run.clusterCount, run.degenerate]),
		[
			[3, 3, false],
			[4, 2, false],
		],
	);
	assert.equal(report.pairs[0]?.intersectionSize, 3);
	const byEntity = new Map(
		report.entities.map((entity) => [entity.entityId, entity]),
	);
	// Entity display is the itemText label (raw identity-field value), never
	// the bookkeeping composite identity (owner 2026-11-24).
	assert.equal(byEntity.get("Gamma")?.worstPair.jaccard, 0);
	assert.deepEqual(byEntity.get("Gamma")?.worstPair.added, ["Delta"]);
	// The object render carries the representative item fields.
	assert.deepEqual(byEntity.get("Gamma")?.fields, {
		kind: "entity",
		name: "Gamma",
		category: "second",
	});
	// Memberships carry the human clusterBy display value, not the internal key.
	const membership = new Map(
		report.memberships?.map((entry) => [entry.entityId, entry]),
	);
	assert.deepEqual(membership.get("Alpha")?.clusters, ["first", "first"]);
	assert.deepEqual(membership.get("Delta")?.clusters, [null, "second"]);
	assert.deepEqual(membership.get("Delta")?.fields, {
		kind: "entity",
		name: "Delta",
		category: "second",
	});
});

test("partition {of, clusterBy} supports composite keys and label-free cluster renames", () => {
	const items = (result: unknown): Array<Record<string, unknown>> =>
		(result as { items: Array<Record<string, unknown>> }).items;
	const report = computeStability(
		partitionOutcomes([
			{
				items: [
					{ kind: "record", id: "a", family: "alpha", section: 1 },
					{ kind: "record", id: "b", family: "alpha", section: 1 },
				],
			},
			{
				items: [
					{ kind: "record", id: "a", family: "renamed", section: 2 },
					{ kind: "record", id: "b", family: "renamed", section: 2 },
				],
			},
		]),
		{
			items,
			fields: {
				kind: "exact",
				id: "exact",
				family: "normalized",
				section: "exact",
			},
			identity: "id",
			derived: {
				fields: [],
				fieldScores: () => [],
				kernel: (a, b) => (a.id === b.id ? 1 : 0),
				match: (a, b) => a.id === b.id,
			},
			partition: { of: "record", clusterBy: ["family", "section"] },
		},
	).partitionReport;
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	assert.equal(report.ari.mean, 1);
	assert.equal(report.runs[0]?.clusterCount, 1);
});

test("partition universe is matcher-aligned, so identity renames cannot split entities", () => {
	const items = (result: unknown): Array<Record<string, unknown>> =>
		(result as { items: Array<Record<string, unknown>> }).items;
	const report = computeStability(
		partitionOutcomes([
			{
				items: [
					{ kind: "entity", id: "raw-a-old", name: "Alpha", category: "one" },
					{ kind: "entity", id: "raw-b", name: "Beta", category: "two" },
				],
			},
			{
				items: [
					{ kind: "entity", id: "raw-a-new", name: " alpha ", category: "one" },
					{ kind: "entity", id: "raw-b", name: "Beta", category: "two" },
				],
			},
		]),
		{
			items,
			fields: {
				kind: "exact",
				name: "normalized",
				category: "normalized",
			},
			identity: "id",
			partition: { of: "entity", clusterBy: "category" },
		},
	).partitionReport;
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	assert.equal(
		report.universeSize,
		2,
		"two matcher-aligned entities, not four raw identities",
	);
	assert.equal(report.ari.mean, 1);
	assert.equal(report.f1.mean, 1);
	assert.ok(report.entities.every((entity) => entity.exactNeighborhoodAllRuns));
});

test("many-to-one in one matcher cluster resolves to a crisp assignment, events as data (owner 2026-11-24)", () => {
	const items = (result: unknown): Array<Record<string, unknown>> =>
		(result as { items: Array<Record<string, unknown>> }).items;
	const outcomes = partitionOutcomes([
		{
			items: [
				{ kind: "entity", id: "raw-a", name: "Alpha", category: "one" },
				{
					kind: "entity",
					id: "raw-a-copy",
					name: " alpha ",
					category: "one",
				},
			],
		},
		{
			items: [{ kind: "entity", id: "raw-b", name: "Alpha", category: "one" }],
		},
	]);
	const spec = {
		items,
		fields: {
			kind: "exact",
			name: "normalized",
			category: "normalized",
		},
		identity: "id",
		partition: { of: "entity", clusterBy: "category" },
	} as const;
	const report = computeStability(outcomes, spec).partitionReport;
	// Раньше: measurement_error duplicate_assignment. Теперь (owner
	// 2026-11-24): алгоритмический crisp-collapse — argmax score +
	// lexicographic tie-break («raw-a» < «raw-a-copy»), событие данными.
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	assert.equal(report.universeSize, 1);
	assert.equal(report.ari.mean, 1);
	const resolutions = report.resolutions ?? [];
	assert.equal(resolutions.length, 1);
	const event = resolutions[0];
	assert.ok(event);
	assert.equal(event.runId, "r1");
	// identity "id" → itemText display is the raw id value, not the
	// normalized bookkeeping key (owner 2026-11-24).
	assert.equal(event.entityId, "raw-a");
	assert.equal(event.candidates.length, 2);
	assert.deepEqual(
		event.candidates.map((candidate) => candidate.itemId),
		["raw a", "raw a copy"],
	);
	assert.equal(event.chosen, "one");
	assert.match(event.rule, /argmax/);
	// Детерминизм: повторный прогон даёт тот же выбор дословно.
	const rerun = computeStability(outcomes, spec).partitionReport;
	assert.equal(rerun?.status, "ok");
	if (rerun?.status === "ok") {
		assert.deepEqual(rerun.resolutions, resolutions);
	}
});

test("many-to-one resolution prefers the argmax score, not the lexicographic cluster value", () => {
	const items = (result: unknown): Array<Record<string, unknown>> =>
		(result as { items: Array<Record<string, unknown>> }).items;
	// rep — первый айтем кластера (category "two"): kernel к rep-consistent
	// кандидату = 1, ко второму = (1+1+0.6)/3. Lexicographic выбрал бы "one"
	// («one» < «two») — argmax обязан выбрать "two". Различие score делаем
	// custom fn-полем (exact/normalized гейт развёл бы кандидатов по разным
	// кластерам до разрешения).
	const report = computeStability(
		partitionOutcomes([
			{
				items: [
					{ kind: "entity", id: "raw-a", name: "Alpha", category: "two" },
					{ kind: "entity", id: "raw-b", name: "alpha", category: "one" },
				],
			},
			{
				items: [
					{ kind: "entity", id: "raw-c", name: "Alpha", category: "two" },
				],
			},
		]),
		{
			items,
			fields: {
				kind: "exact",
				name: "normalized",
				category: (a, b) => (a.fields.category === b.fields.category ? 1 : 0.6),
			},
			identity: "id",
			partition: { of: "entity", clusterBy: "category" },
		},
	).partitionReport;
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	const event = report.resolutions?.[0];
	assert.ok(event);
	assert.equal(event.chosen, "two");
	const winner = event.candidates.find(
		(candidate) => candidate.clusterValue === "two",
	);
	const loser = event.candidates.find(
		(candidate) => candidate.clusterValue === "one",
	);
	assert.ok(winner && loser && winner.score > loser.score);
});

test("many-to-one WITHOUT a resolution scorer stays measurement_error (backward compatible)", () => {
	const cluster = {
		rep: { id: "e1", fields: { kind: "entity", category: "one" } },
		runMask: [true, true],
		itemsByRun: [
			[
				{ id: "e1-a", fields: { kind: "entity", category: "one" } },
				{ id: "e1-b", fields: { kind: "entity", category: "one" } },
			],
			[{ id: "e1-c", fields: { kind: "entity", category: "one" } }],
		],
	};
	const report = computePartitionReport(
		[
			{ runId: "r1", result: null },
			{ runId: "r2", result: null },
		],
		{ of: "entity", clusterBy: "category" },
		{
			alignedClusters: [cluster],
			declaredFields: new Set(["kind", "category"]),
		},
	);
	assert.equal(report.status, "measurement_error");
	if (report.status === "measurement_error") {
		assert.ok(
			report.errors.some(
				(error) =>
					error.code === "duplicate_assignment" &&
					error.runId === "r1" &&
					error.count === 2,
			),
		);
	}
});

test("many-to-one resolution WITH a scorer produces identical output across calls (deterministic)", () => {
	const cluster = {
		rep: { id: "e1", fields: { kind: "entity", category: "one" } },
		runMask: [true, true],
		itemsByRun: [
			[
				{ id: "e1-a", fields: { kind: "entity", category: "one" } },
				{ id: "e1-b", fields: { kind: "entity", category: "one" } },
			],
			[{ id: "e1-c", fields: { kind: "entity", category: "one" } }],
		],
	};
	const context = {
		alignedClusters: [cluster],
		declaredFields: new Set(["kind", "category"]),
		itemScore: () => 0.5, // полный tie → lexicographic id
	};
	const first = computePartitionReport(
		[
			{ runId: "r1", result: null },
			{ runId: "r2", result: null },
		],
		{ of: "entity", clusterBy: "category" },
		context,
	);
	const second = computePartitionReport(
		[
			{ runId: "r1", result: null },
			{ runId: "r2", result: null },
		],
		{ of: "entity", clusterBy: "category" },
		context,
	);
	assert.equal(first.status, "ok");
	if (first.status !== "ok") return;
	assert.equal(first.ari.mean, 1);
	const event = first.resolutions?.[0];
	assert.ok(event);
	assert.equal(event.chosen, "one");
	assert.equal(event.candidates[0]?.itemId, "e1-a"); // lexicographic
	assert.deepEqual(second, first);
});

test("partition {of, clusterBy} reports duplicate identities and missing cluster values explicitly", () => {
	const items = (result: unknown): Array<Record<string, unknown>> =>
		(result as { items: Array<Record<string, unknown>> }).items;
	const spec = {
		items,
		fields: { kind: "exact", id: "exact", cluster: "normalized" },
		identity: "id",
		partition: { of: "entity", clusterBy: "cluster" },
	} as const;
	const distinctByMatcher = computeStability(
		partitionOutcomes([
			{
				items: [
					{ kind: "entity", id: "same", cluster: "a" },
					{ kind: "entity", id: "same", cluster: "b" },
				],
			},
			{ items: [{ kind: "entity", id: "same", cluster: "a" }] },
		]),
		spec,
	).partitionReport;
	assert.equal(
		distinctByMatcher?.status,
		"ok",
		"duplicate display identities are not an alignment error by themselves",
	);
	const missing = computeStability(
		partitionOutcomes([
			{
				items: [
					{ kind: "entity", id: "a", cluster: "x" },
					{ kind: "entity", id: "b" },
					{ kind: "entity", id: "c", cluster: null },
				],
			},
			{ items: [{ kind: "entity", id: "a", cluster: "x" }] },
		]),
		spec,
	).partitionReport;
	assert.equal(missing?.status, "measurement_error");
	if (missing?.status === "measurement_error") {
		assert.ok(
			missing.errors.some(
				(error) =>
					error.code === "missing_cluster_value" && error.message.includes("2"),
			),
		);
	}
});

test("stabilitySpecDiagnostics resolves field references and reports all issues plus unused warnings", () => {
	const valid = stabilitySpecDiagnostics({
		fields: {
			kind: "exact",
			name: "embedding",
			group: "embedding",
			technical: "exact",
		},
		identity: "name",
		compare: { name: { threshold: 0.9 } },
		partition: { of: "zone", clusterBy: "group" },
	});
	assert.deepEqual(valid.issues, []);
	assert.deepEqual(valid.warnings, []);
	const invalid = stabilitySpecDiagnostics({
		fields: { name: "embedding" },
		identity: "missingIdentity",
		compare: { missingCompare: { threshold: 0.9 } },
		partition: { of: "zone", clusterBy: ["missingA", "missingB"] },
	});
	assert.deepEqual(invalid.issues, [
		'identity field "missingIdentity" is not declared in stability.fields',
		'compare field "missingCompare" is not declared in stability.fields',
		'partition field "kind" is not declared in stability.fields',
		'partition clusterBy field "missingA" is not declared in stability.fields',
		'partition clusterBy field "missingB" is not declared in stability.fields',
	]);
});

test("compare is optional; overrides change threshold, and legacy reference remains accepted", () => {
	const resolved = resolveCompareRules({
		fields: { name: "embedding", evidence: { type: "set", threshold: 0.4 } },
		compare: {
			name: { threshold: 0.8 },
			evidence: "reference", // deprecated alias accepted for persisted specs
		},
	});
	assert.deepEqual(resolved, {
		name: { type: "embedding", threshold: 0.8 },
		evidence: { type: "set", threshold: 0.4 },
	});
	assert.throws(
		() =>
			resolveCompareRules({
				fields: { name: "embedding" },
				compare: { missing: { threshold: 0.8 } },
			}),
		/not declared in stability\.fields/,
	);
	assert.throws(
		() =>
			resolveCompareRules({
				fields: { name: "embedding" },
				compare: { name: { type: "embedding", threshold: 0.8 } as never },
			}),
		/only override threshold/,
	);
});

test("stabilitySpecDiagnostics rejects override objects with unknown or rule-changing keys", () => {
	const result = stabilitySpecDiagnostics({
		fields: { name: "embedding" },
		compare: { name: { type: "embedding", threshold: 0.8 } as never },
	});
	assert.deepEqual(result.issues, [
		'compare override for field "name" may only override threshold',
	]);
});

test("distinct entities with identical display names do not collapse in neighborhood Jaccard", () => {
	const items = (result: unknown): Array<Record<string, unknown>> =>
		(result as { items: Array<Record<string, unknown>> }).items;
	// Two distinct "Pool" entities (one in category "A", one in category "B" in r1;
	// aligned via kind+name+category so they remain distinct universe entries).
	// Anchor switches from co-membership with Pool#1 in r1 to Pool#2 in r2.
	const report = computeStability(
		partitionOutcomes([
			{
				items: [
					{ kind: "zone", name: "Anchor", group: "G1", tag: "anchor" },
					{ kind: "zone", name: "Pool", group: "G1", tag: "pool-1" },
					{ kind: "zone", name: "Pool", group: "G2", tag: "pool-2" },
				],
			},
			{
				items: [
					{ kind: "zone", name: "Anchor", group: "G2", tag: "anchor" },
					{ kind: "zone", name: "Pool", group: "G1", tag: "pool-1" },
					{ kind: "zone", name: "Pool", group: "G2", tag: "pool-2" },
				],
			},
		]),
		{
			items,
			identity: "name",
			fields: {
				kind: "exact",
				name: "exact",
				group: "exact",
				tag: "exact",
			},
			derived: {
				fields: [],
				fieldScores: () => [],
				kernel: (a, b) => (a.fields.tag === b.fields.tag ? 1 : 0),
				match: (a, b) => a.fields.tag === b.fields.tag,
			},
			partition: { of: "zone", clusterBy: "group" },
		},
	).partitionReport;
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	const anchor = report.entities.find((entity) => entity.entityId === "Anchor");
	assert.ok(anchor);
	assert.equal(anchor.meanJaccard, 0);
	assert.equal(anchor.exactNeighborhoodAllRuns, false);
	assert.deepEqual(anchor.worstPair.added, ["Pool"]);
	assert.deepEqual(anchor.worstPair.removed, ["Pool"]);
});

test("partition {of, clusterBy} keeps an entity that switches groups as one membership row without false null cells", () => {
	const items = (result: unknown): Array<Record<string, unknown>> =>
		(result as { items: Array<Record<string, unknown>> }).items;
	const stability = computeStability(
		partitionOutcomes([
			{
				items: [
					{ name: "Парк", kind: "zone", group: "Территория" },
					{ name: "Площадь «Виктория»", kind: "zone", group: "Территория" },
					{ name: "Клуб", kind: "zone", group: "Досуг" },
				],
			},
			{
				items: [
					{ name: "Парк", kind: "zone", group: "Территория" },
					{ name: "Площадь «Виктория»", kind: "zone", group: "Досуг" },
					{ name: "Клуб", kind: "zone", group: "Досуг" },
				],
			},
		]),
		{
			items,
			identity: (item) => `${item.name} ${item.kind}`,
			fields: {
				name: "normalized",
				kind: "exact",
				group: "normalized",
			},
			partition: { of: "zone", clusterBy: "group" },
		},
	);
	const report = stability.partitionReport;
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	assert.equal(report.universeSize, 3);
	const ploshad = report.memberships?.find(
		(m) => m.entityId === "Площадь «Виктория»",
	);
	assert.ok(ploshad);
	assert.deepEqual(ploshad.clusters, ["Территория", "Досуг"]);
});

test("H4: partition { clusterBy } works without an `of` or `kind` field and computes majorityAgreement", () => {
	const items = (result: unknown): Array<Record<string, unknown>> =>
		(result as { items: Array<Record<string, unknown>> }).items;
	const spec = {
		items,
		identity: "id",
		fields: {
			id: "exact" as const,
			bucket: "exact" as const,
		},
		partition: { clusterBy: "bucket" },
	};
	assert.deepEqual(stabilitySpecDiagnostics(spec).issues, []);
	const stability = computeStability(
		partitionOutcomes([
			{
				items: [
					{ id: "img-1", bucket: "exterior" },
					{ id: "img-2", bucket: "exterior" },
					{ id: "img-3", bucket: "interior" },
					{ id: "header-only", bucket: null },
				],
			},
			{
				items: [
					{ id: "img-1", bucket: "exterior" },
					{ id: "img-2", bucket: "interior" },
					{ id: "img-3", bucket: "interior" },
					{ id: "header-only", bucket: null },
				],
			},
		]),
		spec,
	);
	const report = stability.partitionReport;
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	assert.equal(report.universeSize, 3);
	const moved = report.memberships?.find((m) => m.entityId === "img-2");
	assert.deepEqual(moved?.clusters, ["exterior", "interior"]);
	const bucketField = stability.fieldStability?.find(
		(f) => f.field === "bucket",
	);
	assert.ok(bucketField?.majorityAgreement !== undefined);
});

test("H4: partition supports custom discriminatorField when `of` is specified", () => {
	const items = (result: unknown): Array<Record<string, unknown>> =>
		(result as { items: Array<Record<string, unknown>> }).items;
	const invalid = stabilitySpecDiagnostics({
		fields: { name: "exact", layer: "exact" },
		partition: {
			of: "component",
			discriminatorField: "nodeType",
			clusterBy: "layer",
		},
	});
	assert.deepEqual(invalid.issues, [
		'partition field "nodeType" is not declared in stability.fields',
	]);

	const validSpec = {
		items,
		identity: "name",
		fields: {
			nodeType: "exact" as const,
			name: "exact" as const,
			layer: "exact" as const,
		},
		partition: {
			of: "component",
			discriminatorField: "nodeType",
			clusterBy: "layer",
		},
	};
	assert.deepEqual(stabilitySpecDiagnostics(validSpec).issues, []);
	const report = computeStability(
		partitionOutcomes([
			{
				items: [
					{ nodeType: "component", name: "Auth", layer: "domain" },
					{ nodeType: "component", name: "Api", layer: "domain" },
					{ nodeType: "layer-def", name: "domain", layer: "root" },
				],
			},
			{
				items: [
					{ nodeType: "component", name: "Auth", layer: "core" },
					{ nodeType: "component", name: "Api", layer: "core" },
					{ nodeType: "layer-def", name: "domain", layer: "other" },
				],
			},
		]),
		validSpec,
	).partitionReport;
	assert.equal(report?.status, "ok");
	if (report?.status !== "ok") return;
	assert.equal(report.universeSize, 2);
	assert.equal(report.ari.mean, 1);
});
