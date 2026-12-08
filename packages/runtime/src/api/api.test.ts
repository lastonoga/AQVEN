/**
 * Phase B JSON API tests — controlled fixtures prove the mechanics
 * (fail-before/pass-after targets, §6): headline derivation, staleReasons
 * ATTRIBUTION (mtime evidence vs computedAt, not a hardcoded reason),
 * goldenId-aligned item diff, faithful presence states, partition mapping,
 * and end-to-end reads over a temp journal through the real Hono app.
 * Also the write/action paths: recompute (gap #13 — real re-derive, embedder
 * gate, in-flight 409, probe-level target), version diff (R39) and the
 * journal golden-set (#17). No network, no live-DB writes; the embedder is
 * a controlled local stub only where a test needs one.
 */
import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { contentHash } from "@aqven/core";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import {
	allOf,
	anyOf,
	arrayMatcher,
	by,
	embeddingMatcher,
	exactMatcher,
	features,
	normalizedMatcher,
	objectMatcher,
	weighted,
	withNullish,
} from "@aqven/matching";
import type { Client } from "@libsql/client";
import { check, evaluateProbe, metric } from "../components";
import { probeContractSnapshot } from "../contract-snapshot";
import { loadGoldenState, stabilityFingerprintBase } from "../lifecycle";
import type { StabilityReportPayload } from "../lifecycle";
import { computeProbeSourceHash } from "../registry";
import type { RunGoldenComparisonDto } from "../run-golden";
import type { ProbeDefinition } from "../runtime";
import { normalizeText, toStabilityItem } from "../stability";
import { inferUniqueKeyField, itemDiffOf } from "./compare";
import {
	type ApiContext,
	embedderModelOf,
	embedderOf,
	refreshApiProbeState,
} from "./context";
import {
	fieldRuleTexts,
	fieldRulesFromContract,
	probeDefinitionOf,
} from "./definition";
import { buildStaleReasons, specNeedsEmbedder } from "./freshness";
import {
	type RunRecord,
	deriveHeadline,
	paginate,
	toMetricValues,
} from "./journal";
import {
	buildFieldsData,
	buildIssues,
	coverageByRun,
	partitionToContract,
} from "./matrix";
import { trendOf } from "./probes";
import { createApiApp } from "./routes";
import { rgToContract } from "./run-golden-view";
import { diffLines } from "./versions";

/* ---------- unit: headline ---------- */

test("headline selects primary: true metric and headlineKey before declaration-order fallback (never Math.max)", () => {
	// Without primary, first declared metric wins in declaration order — never Math.max across dropped/inputCandidates.
	const declFallback = deriveHeadline([
		{
			name: "clean-dedup-counts",
			value: { groups: 8, dropped: 34, inputCandidates: 500 },
		},
		{ name: "errorRate", value: { failed: 0, total: 500, value: 0 } },
	]);
	assert.equal(declFallback.value, 8);
	assert.equal(declFallback.source, "clean-dedup-counts.groups");

	// With primary: true + headlineKey on funnel/object/stats/ratio
	const primaryFunnel = deriveHeadline(
		[
			{ name: "rawCount", value: 999 },
			{
				name: "pipeline",
				value: {
					stages: [
						{ stage: "candidates", value: 500 },
						{ stage: "accepted", value: 42 },
					],
				},
			},
		],
		[
			{ name: "rawCount", kind: "scalar" },
			{
				name: "pipeline",
				kind: "funnel",
				primary: true,
				headlineKey: "accepted",
			},
		],
	);
	assert.equal(primaryFunnel.value, 42);
	assert.equal(primaryFunnel.source, "pipeline.accepted");

	// Ratio extracts .value (never denominator!), and 0/0 vacuum ratio yields null
	const primaryRatio = deriveHeadline(
		[
			{
				name: "passRate",
				value: { value: 0.875, numerator: 7, denominator: 8 },
			},
		],
		[{ name: "passRate", kind: "ratio", primary: true }],
	);
	assert.equal(primaryRatio.value, 0.875);
	assert.equal(primaryRatio.source, "passRate.value");

	const vacuumRatio = deriveHeadline(
		[{ name: "passRate", value: { value: 0, numerator: 0, denominator: 0 } }],
		[{ name: "passRate", kind: "ratio", primary: true }],
	);
	assert.equal(vacuumRatio.value, null);
});

test("vacuum 0/0 ratio is skipped in fallback while primary vacuum ratio stays null", () => {
	const headline = deriveHeadline([
		{ name: "errorRate", value: { failed: 0, total: 0, value: 0 } },
		{ name: "mentions", value: { mentions: 377 } },
	]);
	assert.equal(headline.value, 377);
	assert.equal(headline.source, "mentions.mentions");
});

test("real ratio participates; plain numbers work; no metric stays honest", () => {
	assert.equal(
		deriveHeadline([
			{ name: "errorRate", value: { failed: 1, total: 4, value: 0.25 } },
		]).source,
		"errorRate.value",
	);
	assert.equal(deriveHeadline([{ name: "candidates", value: 61 }]).value, 61);
	assert.deepEqual(deriveHeadline([]), {
		label: "No metric",
		value: null,
		source: "no metric",
	});
});

test("literal dotted metric names have an unambiguous escaped headline source", () => {
	const headline = deriveHeadline([
		{ name: "a.b", value: 5 },
		{ name: "a", value: { b: 2 } },
	]);
	assert.deepEqual(headline, { label: "A.b", value: 5, source: "a\\.b" });
});

test("headline ties are deterministic across locales in declaration order", () => {
	const original = String.prototype.localeCompare;
	try {
		for (const locale of ["en-US", "sv-SE"]) {
			String.prototype.localeCompare = function (other: string): number {
				return new Intl.Collator(locale).compare(String(this), String(other));
			};
			assert.equal(
				deriveHeadline([
					{ name: "z", value: 1 },
					{ name: "ä", value: 1 },
				]).source,
				"z",
			);
			assert.equal(
				deriveHeadline([{ name: "root", value: { ä: 1, z: 1 } }]).source,
				"root.ä",
			);
		}
	} finally {
		String.prototype.localeCompare = original;
	}
});

test("toMetricValues preserves all 5 canonical v0.1.1 metric shapes, nested objects, and ContractMetric metadata", () => {
	const result = toMetricValues(
		[
			{ name: "latencyMs", value: 120 },
			{
				name: "passRate",
				value: { value: 0.9, numerator: 9, denominator: 10 },
			},
			{ name: "categories", value: { hotel: 4, spa: 6 } },
			{
				name: "funnel",
				value: {
					stages: [
						{ stage: "raw", value: 20 },
						{ stage: "kept", value: 10 },
					],
				},
			},
			{
				name: "tokenStats",
				value: {
					count: 3,
					sum: 300,
					mean: 100,
					min: 80,
					p50: 100,
					p95: 120,
					max: 120,
				},
			},
			{
				name: "workflow-result",
				value: {
					flat: 2,
					text: "ok",
					nested: { acceptedRecords: 91 },
					list: [1, 2],
				},
			},
		],
		[
			{
				name: "latencyMs",
				kind: "scalar",
				unit: "ms",
				polarity: "lower",
				target: 200,
			},
			{
				name: "passRate",
				kind: "ratio",
				primary: true,
				polarity: "higher",
				target: 0.95,
			},
			{ name: "categories", kind: "distribution" },
			{ name: "funnel", kind: "funnel", headlineKey: "kept" },
			{ name: "tokenStats", kind: "stats", headlineKey: "p95", unit: "tokens" },
		],
	);
	assert.equal(result[0]?.value, 120);
	assert.equal(result[0]?.polarity, "lower");
	assert.equal(result[0]?.unit, "ms");
	assert.equal(result[0]?.target, 200);
	assert.equal(result[1]?.primary, true);
	assert.equal(result[1]?.kind, "ratio");
	assert.deepEqual(result[3]?.value, {
		stages: [
			{ stage: "raw", value: 20 },
			{ stage: "kept", value: 10 },
		],
	});
	assert.equal(result[4]?.headlineKey, "p95");
	assert.deepEqual(result[5]?.value, {
		flat: 2,
		text: "ok",
		nested: { acceptedRecords: 91 },
		list: [1, 2],
	});
	assert.equal(JSON.stringify(result).includes('"n/a"'), false);
});

/* ---------- unit: staleReasons attribution ---------- */

const COMPUTED_AT = "2026-11-24T10:00:00.000Z";
const PAST = new Date("2026-11-23T09:00:00.000Z");
const FUTURE = new Date("2026-11-24T11:00:00.000Z");

function tempProbeDir(mtime: Date): string {
	const dir = mkdtempSync(path.join(tmpdir(), "api-probe-"));
	writeFileSync(path.join(dir, "probe.ts"), "export const probe = {};");
	utimesSync(path.join(dir, "probe.ts"), mtime, mtime);
	return dir;
}

test("stale + probe folder newer than computation → probe source reason", async () => {
	// Mutant target: flipping the mtime comparison kills this assertion.
	const reasons = await buildStaleReasons("stale", {
		computedAt: COMPUTED_AT,
		probeDir: tempProbeDir(FUTURE),
	});
	assert.ok(
		reasons?.some((r) => r.includes("probe source changed after computation")),
	);
});

test("stale + probe folder older than computation → NO probe source claim", async () => {
	const reasons = await buildStaleReasons("stale", {
		computedAt: COMPUTED_AT,
		probeDir: tempProbeDir(PAST),
	});
	assert.ok(reasons && reasons.length > 0);
	assert.ok(!reasons.some((r) => r.includes("probe source changed")));
	assert.ok(reasons.some((r) => r.includes("not persisted per report")));
});

test("fresh state never carries staleReasons", async () => {
	assert.equal(
		await buildStaleReasons("fresh", {
			computedAt: COMPUTED_AT,
			probeDir: tempProbeDir(FUTURE),
		}),
		undefined,
	);
});

test("golden file mtime and embedding model changes are attributed", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "api-golden-"));
	const file = path.join(dir, "golden.json");
	writeFileSync(file, '{"items":[]}');
	utimesSync(file, FUTURE, FUTURE);
	const reasons = await buildStaleReasons("stale", {
		computedAt: COMPUTED_AT,
		goldenFile: file,
		storedEmbeddingModel: "model-old",
		currentEmbeddingModel: "model-new",
	});
	assert.ok(
		reasons?.some((r) => r.includes("golden file updated after computation")),
	);
	assert.ok(
		reasons?.some((r) =>
			r.includes("embedding model changed (model-old → model-new)"),
		),
	);
});

test("matrix run-set change and run status change are attributed", async () => {
	const reasons = await buildStaleReasons("stale", {
		computedAt: COMPUTED_AT,
		runStatus: "aborted",
		matrixRuns: { doneNow: 9, errorNow: 1, doneStored: 10, errorStored: 0 },
	});
	assert.ok(
		reasons?.some((r) =>
			r.includes("run status changed after computation (now: aborted)"),
		),
	);
	assert.ok(
		reasons?.some((r) =>
			r.includes(
				"run set changed after computation (done 10 → 9, error 0 → 1)",
			),
		),
	);
});

/* ---------- unit: matrix assembly ---------- */

function matrixPayload(): StabilityReportPayload {
	const item = (name: string, kind: string, group: string) =>
		toStabilityItem({ name, kind, group });
	const alpha = item("alpha", "zone", "g1");
	const beta = item("beta", "zone", "g1");
	return {
		schemaVersion: 1,
		report: {
			passAt1: 0.5,
			passAtM: 0.25,
			gap: 0.25,
			itemsTotal: 4,
			stableCount: 1,
			flakyCount: 3,
			neverCount: 0,
			flaky: [],
			meanPairwiseSimilarity: 0.9,
			identicalPairs: 0,
			totalPairs: 1,
			infra: {
				done: 2,
				error: 0,
				retries: 0,
				errorAttempts: 0,
				runawayAttempts: 0,
				totalCost: 0.01,
				durationMs: { min: 10, max: 20, avg: 15 },
			},
		},
		itemsByRun: { "run-1": [alpha, beta], "run-2": [alpha] },
		goldenItems: [alpha, beta],
		itemAnalysis: [
			{
				id: alpha.id,
				text: "alpha",
				kind: "blind",
				target: alpha,
				present: 2,
				runs: 2,
				cells: [
					{ runId: "run-1", state: "present", item: alpha },
					{ runId: "run-2", state: "present", item: alpha },
				],
			},
			{
				id: beta.id,
				text: "beta",
				kind: "blind",
				target: beta,
				present: 1,
				runs: 2,
				cells: [
					{ runId: "run-1", state: "present", item: beta },
					{ runId: "run-2", state: "absent" },
				],
				nearestScore: 0.7,
				problemField: "name",
				threshold: 0.85,
			},
			{
				id: "orphan",
				text: "orphan",
				kind: "flaky",
				target: item("orphan", "zone", "g2"),
				present: 1,
				runs: 2,
				cells: [
					{
						runId: "run-1",
						state: "present",
						item: item("orphan", "zone", "g2"),
					},
					{ runId: "run-2", state: "no-result" },
				],
				nearestScore: 0.6,
				problemField: "group",
				threshold: 0.85,
			},
		],
		display: {
			fieldDescriptions: {},
			fieldRules: {},
			fieldThresholds: {},
			itemSetup: { item: "items", id: "normalizeText(identity(fields))" },
			comparisonRule: "AND",
			customMatch: false,
		},
	};
}

test("coverageByRun counts golden-target present cells per run", () => {
	// Mutant target: counting all cells (not present-only) gives [2,2] not [2,1].
	assert.deepEqual(coverageByRun(matrixPayload(), ["run-1", "run-2"]), [2, 1]);
});

test("issues keep no-result cells honest and pad missing runs", () => {
	// Mutant target: mapping no-result → absent fakes a red square (R52).
	const issues = buildIssues(matrixPayload(), 3);
	assert.equal(issues.length, 2);
	const orphan = issues.find((issue) => issue.id === "orphan");
	assert.deepEqual(orphan?.presence, ["present", "no-result", "no-result"]);
});

test("fieldsData: constant kind field derived, rawValues from matched items", () => {
	const payload = matrixPayload();
	const fields = buildFieldsData(payload);
	const kind = fields.constantFields.find((f) => f.field === "kind");
	assert.ok(kind, "kind must be detected as constant");
	assert.equal(kind.agreement, 1);
	assert.deepEqual(kind.values, ["zone"]);
	assert.equal(fields.rawValues.length, 2);
	assert.equal(fields.rawValues[0]?.cells[0]?.value, "alpha");
	assert.equal(fields.rawValues[1]?.cells[1]?.value, null);
	assert.equal(fields.runOnlyValues.length, 1);
});

test("partitionToContract maps ok fully and zero-fills n/a honestly", () => {
	const ok = partitionToContract({
		status: "ok",
		runIds: ["run-1", "run-2"],
		runs: [
			{ runId: "run-1", itemCount: 2, clusterCount: 1, degenerate: false },
		],
		universeSize: 2,
		pairCount: 1,
		ari: { mean: 0.8, min: 0.8, max: 0.8 },
		f1: { mean: 0.9, min: 0.9, max: 0.9 },
		exactPairs: 0,
		exactPairRate: 0,
		degeneratePairs: 0,
		pairs: [
			{
				aRunId: "run-1",
				bRunId: "run-2",
				ari: 0.8,
				f1: 0.9,
				intersectionSize: 2,
				degenerate: false,
			},
		],
		heatmap: {
			runIds: ["run-1", "run-2"],
			values: [
				[1, 0.8],
				[0.8, 1],
			],
		},
		entities: [],
		memberships: [{ entityId: "alpha", clusters: ["g1", "g1"] }],
		resolutions: [
			{
				runId: "run-1",
				entityId: "alpha",
				entityKey: "aligned:0",
				candidates: [],
				chosen: "g1",
				rule: "argmax",
			},
		],
	});
	assert.equal(ok?.status, "ok");
	assert.equal(ok?.pairs[0]?.f1, 0.9);
	assert.equal(ok?.memberships.length, 1);
	assert.equal(ok?.resolutions[0]?.entityId, "alpha");
	assert.ok(!("entityKey" in (ok?.resolutions[0] ?? {})));
	const na = partitionToContract({
		status: "not_applicable",
		reason: "empty_universe",
		runIds: [],
		universeSize: 0,
	});
	assert.equal(na?.status, "not_applicable");
	assert.equal(na?.notApplicableReason, "empty_universe");
	assert.deepEqual(na?.ari, { mean: 0, min: 0, max: 0 });
});

/* ---------- unit: compare item diff ---------- */

function rgDto(
	matched: Record<string, string | null>,
	runOnly: string[] = [],
): RunGoldenComparisonDto {
	// goldenId is the GOLDEN REFERENCE identity (stable across runs); the
	// candidate carries the run-side group. Reference groups mirror the file.
	const refGroup: Record<string, string> = {
		alpha: "g1",
		beta: "g1",
		gamma: "g2",
	};
	const rows = Object.entries(matched).map(([name, group]) => {
		const goldenFields = { name, kind: "zone", group: refGroup[name] ?? "g1" };
		const item = toStabilityItem(goldenFields);
		const candidateFields =
			group !== null ? { name, kind: "zone", group } : null;
		return {
			goldenId: item.id,
			goldenText: name,
			matched: group !== null,
			candidateText: group !== null ? name : null,
			nearestScore: group !== null ? null : 0.5,
			candidateRunOnlyIndex: null,
			goldenFields,
			candidateFields,
			fieldScores: [],
		};
	});
	return {
		runId: "run",
		probeId: "probe",
		goldenTarget: "golden.json",
		embeddingModel: null,
		totals: {
			golden: rows.length,
			matched: rows.filter((r) => r.matched).length,
			missing: rows.filter((r) => !r.matched).length,
			runItems: rows.length,
			runOnlyClusters: runOnly.length,
			runOnlyLinked: 0,
		},
		fields: [],
		rows,
		runOnly: runOnly.map((text) => ({ text, count: 1, nearestOf: [] })),
		partition: null,
	};
}

test("itemDiff aligns by goldenId, not row position", () => {
	// Mutant target: index alignment mislabels moved/unchanged when order differs.
	const a = rgDto({ alpha: "g1", beta: "g1", gamma: null });
	const b = rgDto({ gamma: "g2", alpha: "g2", beta: null });
	const diff = itemDiffOf(a, b);
	assert.equal(diff.added, 1); // gamma matched in B only
	assert.equal(diff.removed, 1); // beta matched in A only
	assert.equal(diff.moved, 1); // alpha g1 → g2
	assert.equal(diff.unchanged, 0);
	assert.ok(
		diff.rows.some(
			(r) =>
				r.name === "alpha" &&
				r.change === "moved" &&
				r.a === "g1" &&
				r.b === "g2",
		),
	);
});

test("itemDiff includes run-only set differences", () => {
	const a = rgDto({ alpha: "g1" }, ["only-a", "shared"]);
	const b = rgDto({ alpha: "g1" }, ["only-b", "shared"]);
	const diff = itemDiffOf(a, b);
	assert.equal(diff.added, 1);
	assert.equal(diff.removed, 1);
	assert.equal(diff.unchanged, 1);
	assert.ok(diff.rows.some((r) => r.name === "only-b" && r.b === "run-only"));
	assert.ok(diff.rows.some((r) => r.name === "only-a" && r.a === "run-only"));
});

/* ---------- unit: pagination ---------- */

test("paginate clamps page and never caps total access", () => {
	const items = Array.from({ length: 25 }, (_, i) => i);
	const page = paginate(items, 99, 10);
	assert.equal(page.page, 3);
	assert.deepEqual(page.items, [20, 21, 22, 23, 24]);
	assert.equal(page.total, 25);
	assert.equal(paginate(items, 1, 100).items.length, 25);
});

/* ---------- integration: real Hono app over a temp journal ---------- */

interface Fixture {
	ctx: ApiContext;
	app: ReturnType<typeof createApiApp>;
	goldenFile: string;
	probeDir: string;
	close: () => void;
}

const PROBE_ID = "test.probe";
const HASH = "hash-v2";
const RESULT = {
	items: [
		{ name: "alpha", kind: "zone", group: "g1" },
		{ name: "beta", kind: "zone", group: "g1" },
	],
};

function testDefinition(goldenFile: string): ProbeDefinition {
	return {
		id: PROBE_ID,
		version: 2,
		sourceHash: "source-v1",
		description: "test probe",
		golden: { file: goldenFile },
		stability: {
			items: (result) => (result as typeof RESULT).items,
			fields: { kind: "exact", name: "exact", group: "exact" },
			partition: { of: "zone", clusterBy: "group" },
		},
	};
}

async function fixture(): Promise<Fixture> {
	const root = mkdtempSync(path.join(tmpdir(), "api-journal-"));
	const dbPath = path.join(root, "platform.db");
	const goldenFile = path.join(root, "golden.json");
	const probeDir = path.join(root, "probes", "test-probe");
	mkdirSync(probeDir, { recursive: true });
	writeFileSync(path.join(probeDir, "probe.ts"), "export const probe = {};");
	utimesSync(path.join(probeDir, "probe.ts"), PAST, PAST);
	writeFileSync(
		goldenFile,
		JSON.stringify({
			asOf: "2026-11-24",
			status: "approved",
			items: [
				{ name: "alpha", kind: "zone", group: "g1" },
				{ name: "beta", kind: "zone", group: "g1" },
				{ name: "gamma", kind: "zone", group: "g2" },
			],
		}),
	);
	utimesSync(goldenFile, PAST, PAST);
	const writer = await createPlatformDb(`file:${dbPath}`);
	const definition = testDefinition(goldenFile);
	const content = {
		id: PROBE_ID,
		version: "2",
		description: "test probe",
		graph: {
			nodes: [
				{ id: "s1", pattern: "adapt", type: "func" },
				{ id: "s2", pattern: "reduce", type: "func" },
			],
		},
		inferences: [
			{
				name: "inf1",
				agent: { name: "agent-v1", model: "model-v1" },
				prompt: { template: "do it" },
				allowedSets: ["zoneId"],
				input: { type: "object" },
				output: { type: "object" },
			},
		],
		workflow: {
			input: { type: "object", properties: { items: { type: "array" } } },
		},
	};
	await writer.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json, created_at) VALUES (?, 'probe', ?, '2', ?, '2026-11-23T21:00:00.000Z')",
		args: [HASH, PROBE_ID, JSON.stringify(content)],
	});
	await writer.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json, created_at) VALUES ('hash-v1', 'probe', ?, '1', '{}', '2026-11-22T21:00:00.000Z')",
		args: [PROBE_ID],
	});
	const resultJson = JSON.stringify(RESULT);
	for (const [runId, startedAt] of [
		["run-1", "2026-11-23T21:25:20.977Z"],
		["run-2", "2026-11-23T21:23:53.430Z"],
	] as const) {
		await writer.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			      model_requested, resolved_policy_json, started_at, finished_at)
			      VALUES (?, ?, ?, 'full', 'done', 'datasets/test.json', 'input-hash', 'model-v1',
			      '{"concurrency":"max","concurrencyLimit":64,"maxRetries":3,"retry":"standard"}', ?, ?)`,
			args: [runId, HASH, PROBE_ID, startedAt, "2026-11-23T21:26:19.575Z"],
		});
		await writer.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
			args: [runId, resultJson],
		});
		await writer.execute({
			sql: "INSERT INTO run_inputs (run_id, input_json) VALUES (?, ?)",
			args: [
				runId,
				JSON.stringify({ dataset: "datasets/test.json", input: RESULT }),
			],
		});
		await writer.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, input_json, output_json, started_at, finished_at)
			      VALUES (?, ?, 's1', 'func', 'success', '{"a":1}', '{"b":2}', ?, ?)`,
			args: [`${runId}-s1`, runId, startedAt, "2026-11-23T21:25:21.000Z"],
		});
		await writer.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, input_json, output_json, started_at, finished_at)
			      VALUES (?, ?, 's2', 'func', 'success', '{"c":3}', '{"d":4}', ?, ?)`,
			args: [
				`${runId}-s2`,
				runId,
				"2026-11-23T21:25:22.000Z",
				"2026-11-23T21:25:52.000Z",
			],
		});
		await writer.execute({
			sql: `INSERT INTO attempts (attempt_id, run_id, step_row_id, stage, agent_name, model_requested,
			      attempt_seq, status, finish_reason, prompt, raw_output, parsed_output, model_messages, usage_json, duration_ms, started_at)
			      VALUES (?, ?, NULL, 's2', 'agent-v1', 'model-v1', 1, 'ok', 'stop', 'PROMPT TEXT', '{"d":4}', '{"d":4}', ?,
			      '{"inputTokens":100,"outputTokens":10,"raw":{"cost":0.005}}', 30000, ?)`,
			args: [
				`${runId}-a1`,
				runId,
				JSON.stringify([
					{ role: "system", content: "Structured output only." },
					{ role: "user", content: "Clean this input." },
				]),
				"2026-11-23T21:25:22.000Z",
			],
		});
		await writer.execute({
			sql: 'INSERT INTO metrics (run_id, name, value_json) VALUES (?, \'counts\', \'{"zones":2,"groups":1,"dropped":0}\')',
			args: [runId],
		});
		await writer.execute({
			sql: 'INSERT INTO metrics (run_id, name, value_json) VALUES (?, \'errorRate\', \'{"value":0,"total":0,"failed":0}\')',
			args: [runId],
		});
		await writer.execute({
			sql: "INSERT INTO checks (check_id, run_id, name, status, details_json) VALUES (?, ?, 'c1', 'passed', '{\"ok\":true}')",
			args: [`${runId}-c1`, runId],
		});
		await writer.execute({
			sql: "INSERT INTO run_notes (note_id, run_id, kind, text) VALUES (?, ?, 'auto', 'delta note')",
			args: [`${runId}-n1`, runId],
		});
		await writer.execute({
			sql: "INSERT INTO run_events (run_id, type, payload_json) VALUES (?, 'run_finished', '{\"status\":\"done\"}')",
			args: [runId],
		});
	}
	// Persisted run_golden reports: fingerprints built from the SAME shared
	// formula (fixture setup only — assertions target the API read/diff).
	const golden = await loadGoldenState(
		writer,
		definition,
		definition.stability,
	);
	const base = stabilityFingerprintBase({
		definition,
		probeHash: HASH,
		spec: definition.stability,
		golden,
	});
	for (const runId of ["run-1", "run-2"]) {
		const fingerprint = contentHash({
			...base,
			run: {
				runId,
				probeHash: HASH,
				model: "model-v1",
				status: "done",
				resultHash: contentHash(resultJson),
			},
		});
		const matchedNames =
			runId === "run-1" ? ["alpha", "beta"] : ["alpha", "gamma"];
		const dto = rgDto({
			alpha: "g1",
			beta: matchedNames.includes("beta") ? "g1" : null,
			gamma: matchedNames.includes("gamma") ? "g2" : null,
		});
		dto.runId = runId;
		dto.probeId = PROBE_ID;
		dto.goldenTarget = goldenFile;
		await writer.execute({
			sql: `INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at)
			      VALUES (?, 'run_golden', ?, ?, ?, ?)`,
			args: [runId, PROBE_ID, fingerprint, JSON.stringify(dto), COMPUTED_AT],
		});
	}
	writer.close();
	const client = await createPlatformReadDb(`file:${dbPath}`);
	const ctx: ApiContext = {
		client,
		probes: new Map([
			[PROBE_ID, { definition: testDefinition(goldenFile), dir: "test-probe" }],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl: `file:${dbPath}`,
	};
	return {
		ctx,
		app: createApiApp(ctx),
		goldenFile,
		probeDir,
		close: () => client.close(),
	};
}

test("API run detail: real journal mapping (cost from attempts, stage mapping, policy)", async () => {
	const f = await fixture();
	try {
		const res = await f.app.request("/api/runs/run-1");
		assert.equal(res.status, 200);
		const run = await res.json();
		assert.equal(run.headline.value, 2);
		assert.equal(run.headline.source, "counts.zones");
		assert.equal(run.costUsd, 0.005);
		assert.equal(run.policy.concurrencyLimit, 64);
		assert.equal(run.steps.length, 2);
		assert.equal(run.steps[1].attempts.length, 1);
		// Perf (owner @583): heavy bodies are lazy markers in the run detail;
		// the full prompt is fetched on demand from the attempt io endpoint.
		const promptRef = run.steps[1].attempts[0].promptJson;
		assert.equal(typeof promptRef.__blob.href, "string");
		assert.equal(promptRef.__blob.field, "promptJson");
		const messagesRef = run.steps[1].attempts[0].modelMessages;
		assert.equal(messagesRef.__blob.href, promptRef.__blob.href);
		assert.equal(messagesRef.__blob.field, "modelMessages");
		assert.ok(messagesRef.__blob.sizeBytes > 0);
		const attemptIo = await (await f.app.request(promptRef.__blob.href)).json();
		assert.equal(attemptIo.promptJson, "PROMPT TEXT");
		assert.deepEqual(attemptIo.modelMessages, [
			{ role: "system", content: "Structured output only." },
			{ role: "user", content: "Clean this input." },
		]);
		assert.equal(run.steps[1].llm, true);
		assert.equal(run.checkResults[0].details.ok, true);
		assert.equal(run.files[0], "result");
		assert.equal(run.notes[0].text, "delta note");
		assert.equal(run.events[0].text, "run finished: done");
		assert.equal(run.goldenReport.totals.matched, 2);
		assert.equal(run.goldenReport.reportState, "fresh");
		// Result is a lazy marker too; full body via the result endpoint.
		assert.equal(typeof run.resultJson.__blob.href, "string");
		const resultBody = await (
			await f.app.request(run.resultJson.__blob.href)
		).json();
		assert.deepEqual(resultBody, RESULT);
	} finally {
		f.close();
	}
});

test("API run_golden: fresh → stale transition with golden-file attribution", async () => {
	const f = await fixture();
	try {
		const fresh = await (await f.app.request("/api/runs/run-1/golden")).json();
		assert.equal(fresh.reportState, "fresh");
		assert.equal(fresh.staleReasons, undefined);
		assert.equal(fresh.totals.golden, 3);
		assert.equal(fresh.fields.length, 0);
		// Change the golden reference AFTER computation: fingerprint input changes.
		writeFileSync(
			f.goldenFile,
			JSON.stringify({
				asOf: "2026-11-25",
				status: "approved",
				items: [{ name: "delta", kind: "zone", group: "g3" }],
			}),
		);
		const now = new Date();
		utimesSync(f.goldenFile, now, now);
		const res = await f.app.request("/api/runs/run-1/golden");
		const stale = await res.json();
		assert.equal(stale.reportState, "stale");
		assert.ok(
			stale.staleReasons.some((r: string) =>
				r.includes("golden file updated after computation"),
			),
		);
		assert.ok(
			!stale.staleReasons.some((r: string) =>
				r.includes("probe source changed"),
			),
		);
		// The stored numbers stay the persisted truth (no live recompute).
		assert.equal(stale.totals.matched, 2);
	} finally {
		f.close();
	}
});

test("API overview / probe / definition / versions / datasets over the temp journal", async () => {
	const f = await fixture();
	try {
		const overview = await (await f.app.request("/api/overview")).json();
		assert.equal(overview.probes.length, 1);
		assert.equal(overview.runs.total, 2);
		assert.equal(overview.datasets.total, 1);
		assert.equal(overview.probes[0].coverage.matched, 2);
		assert.equal(overview.probes[0].stale, false);

		const detail = await (
			await f.app.request(`/api/probes/${PROBE_ID}`)
		).json();
		assert.equal(detail.rollup.done, 2);
		assert.equal(detail.definition.partition.of, "zone");
		assert.equal(detail.definition.fields.length, 3);
		assert.equal(
			detail.definition.resolvedIdentity,
			"join of all fields (runtime default)",
		);
		assert.equal(detail.golden.itemsCount, 3);
		assert.equal(detail.golden.status, "approved");

		const definition = await (
			await f.app.request(`/api/probes/${PROBE_ID}/definition`)
		).json();
		assert.equal(definition.pipeline.length, 2);
		assert.equal(definition.pipeline[1].llm, true);
		assert.equal(definition.pipeline[1].agent, "agent-v1");
		assert.equal(definition.checks.length, 1);
		assert.ok(definition.checks[0].desc.includes("not persisted"));
		assert.equal(definition.inputSchema.type, "object");

		const versions = await (
			await f.app.request(`/api/probes/${PROBE_ID}/versions`)
		).json();
		assert.equal(versions.length, 2);
		assert.equal(versions[0].label, "v2 (current)");

		const datasets = await (await f.app.request("/api/datasets")).json();
		assert.equal(datasets.items[0].ref, "datasets/test.json");
		const dsDetail = await (
			await f.app.request("/api/datasets/datasets%2Ftest.json")
		).json();
		assert.equal(dsDetail.runsUsing.length, 2);
		assert.equal(dsDetail.preview.exists, false); // file absent on disk — honest

		const compare = await (
			await f.app.request("/api/compare?a=run-2&b=run-1")
		).json();
		assert.equal(compare.itemDiff.added, 1); // beta
		assert.equal(compare.itemDiff.removed, 1); // gamma
		assert.equal(compare.comparability.sameHash, true);
		assert.equal(compare.resultDiffCount, 0); // identical results

		const missing = await f.app.request("/api/runs/nope");
		assert.equal(missing.status, 404);
		const badEnum = await f.app.request(
			`/api/probes/${PROBE_ID}/runs?status=bogus`,
		);
		assert.equal(badEnum.status, 400);
	} finally {
		f.close();
	}
});

test("normalizeText slug ids are the golden item identities (not g0…gN)", () => {
	const item = toStabilityItem({
		name: "Столовая люкс",
		kind: "zone",
		group: "Питание",
	});
	assert.equal(item.id, normalizeText("Столовая люкс zone Питание"));
	assert.ok(item.id.includes("столовая"));
});

/* ---------- unit: version diff LCS (R39) ---------- */

test("diffLines: LCS context/added/removed in deterministic order", () => {
	// Mutant target: flipping the dp tie-break (>= → <=) reorders removed/added.
	const lines = diffLines("a\nb\nc", "a\nx\nc");
	assert.deepEqual(lines, [
		{ kind: "context", text: "a" },
		{ kind: "removed", text: "b" },
		{ kind: "added", text: "x" },
		{ kind: "context", text: "c" },
	]);
	assert.deepEqual(diffLines("", "a\nb"), [
		{ kind: "added", text: "a" },
		{ kind: "added", text: "b" },
	]);
	assert.deepEqual(diffLines("a", ""), [{ kind: "removed", text: "a" }]);
	assert.deepEqual(diffLines("a", "a"), [{ kind: "context", text: "a" }]);
	assert.deepEqual(diffLines("", ""), []);
});

/* ---------- integration: version diff endpoint (R39, #5/#6) ---------- */

test("API version diff: real content_json snapshots, honest contract marker", async () => {
	const f = await fixture();
	try {
		const res = await f.app.request(
			`/api/probes/${PROBE_ID}/versions/${HASH}/diff`,
		);
		assert.equal(res.status, 200);
		const diff = await res.json();
		assert.equal(diff.hash, HASH.slice(0, 8));
		assert.equal(diff.label, "v2 (current)");
		assert.equal(
			diff.summary,
			"changed: id, version, description, graph, inferences, workflow",
		);
		// prev snapshot is {} (one line) → removed 1, everything else added.
		assert.equal(diff.removed, 1);
		assert.ok(diff.added > 5);
		assert.ok(
			diff.lines.some(
				(l: { kind: string; text: string }) =>
					l.kind === "removed" && l.text === "{}",
			),
		);
		assert.equal(diff.definition.id, PROBE_ID);
		// Historical snapshot without content_json.contract → partial diff.
		assert.equal(diff.contractIncomplete, true);

		// A Phase C registration WITH contract → complete diff (mutant target:
		// hardcoding contractIncomplete=true ignores the persisted contract).
		const writer = await createPlatformDb(f.ctx.dbUrl);
		const contentV3 = {
			...(diff.definition as Record<string, unknown>),
			contract: { checks: [{ name: "c1" }], metrics: [] },
		};
		await writer.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json, created_at) VALUES ('abcdef1234567890', 'probe', ?, '3', ?, '2026-11-24T21:00:00.000Z')",
			args: [PROBE_ID, JSON.stringify(contentV3)],
		});
		writer.close();
		const v3 = await (
			await f.app.request(`/api/probes/${PROBE_ID}/versions/abcdef12/diff`)
		).json();
		assert.equal(v3.hash, "abcdef12"); // 8-char prefix resolves
		assert.equal(v3.contractIncomplete, false);
		assert.ok(
			v3.lines.some(
				(l: { kind: string; text: string }) =>
					l.kind === "added" && l.text.includes('"contract"'),
			),
		);

		assert.equal(
			(await f.app.request(`/api/probes/${PROBE_ID}/versions/nope/diff`))
				.status,
			404,
		);
		assert.equal(
			(await f.app.request("/api/probes/unknown.probe/versions/hash/diff"))
				.status,
			404,
		);
	} finally {
		f.close();
	}
});

/* ---------- integration: journal golden-set endpoint (#17) ---------- */

test("API golden-set: versions + latest items with source verdicts; unreviewed honest", async () => {
	const f = await fixture();
	try {
		// File-first probe → honestly empty journal set (no set binding).
		const fileBound = await (
			await f.app.request(`/api/probes/${PROBE_ID}/golden-set`)
		).json();
		assert.deepEqual(fileBound, { versions: [], items: [] });
		assert.equal(
			(await f.app.request("/api/probes/unknown.probe/golden-set")).status,
			404,
		);

		const writer = await createPlatformDb(f.ctx.dbUrl);
		await writer.execute({
			sql: "INSERT INTO verdicts (verdict_id, target_kind, target_key, run_id, verdict, candidate_json, rationale) VALUES ('v-keep', 'item', 'r1', 'run-1', 'keep', '{}', 'looks right')",
		});
		await writer.execute({
			sql: "INSERT INTO verdicts (verdict_id, target_kind, target_key, run_id, verdict, candidate_json, correction_json, rationale) VALUES ('v-fix', 'item', 'r2', 'run-2', 'fix', '{}', '{}', 'mixed, но скорее позитив')",
		});
		await writer.execute({
			sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('gs-1', 'test-set', 1, 'approved')",
		});
		await writer.execute({
			sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('gs-2', 'test-set', 2, 'draft')",
		});
		await writer.execute({
			sql: "INSERT INTO golden_items (golden_id, item_key, payload_json, source_verdict_id) VALUES ('gs-1', 'r1', '{\"label\":\"positive\"}', 'v-keep')",
		});
		await writer.execute({
			sql: "INSERT INTO golden_items (golden_id, item_key, payload_json, source_verdict_id) VALUES ('gs-2', 'r1', '{\"label\":\"positive\"}', 'v-keep')",
		});
		await writer.execute({
			sql: "INSERT INTO golden_items (golden_id, item_key, payload_json, source_verdict_id) VALUES ('gs-2', 'r2', '{\"output\":{\"label\":\"neutral\"}}', 'v-fix')",
		});
		await writer.execute({
			sql: "INSERT INTO golden_items (golden_id, item_key, payload_json, source_verdict_id) VALUES ('gs-2', 'r3', '{\"id\":\"r3\"}', NULL)",
		});
		writer.close();
		f.ctx.probes.set("test.set-probe", {
			definition: {
				id: "test.set-probe",
				version: 1,
				golden: { set: "test-set" },
			},
			dir: "test-probe",
		});

		const set = await (
			await f.app.request("/api/probes/test.set-probe/golden-set")
		).json();
		assert.deepEqual(set.versions, [
			{ version: 1, status: "approved", itemsCount: 1 },
			{ version: 2, status: "draft", itemsCount: 3 },
		]);
		// Items of the LATEST version, full access (3 items, no caps).
		assert.equal(set.items.length, 3);
		assert.deepEqual(set.items[0], {
			text: "r1: positive",
			verdict: "keep",
			rationale: "looks right",
			sourceRunId: "run-1",
		});
		assert.equal(set.items[1].text, "r2: neutral");
		assert.equal(set.items[1].verdict, "fix");
		assert.equal(set.items[1].sourceRunId, "run-2");
		// Mutant target: a fabricated «keep» fallback for a verdict-less item.
		assert.equal(set.items[2].verdict, "unreviewed");
		assert.equal(set.items[2].text, "r3: r3");
		assert.equal(set.items[2].sourceRunId, "");
	} finally {
		f.close();
	}
});

/* ---------- integration: recompute action (gap #13) ---------- */

async function postRecompute(
	app: ReturnType<typeof createApiApp>,
	body: unknown,
): Promise<Response> {
	return app.request("/api/recompute", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

test("API recompute run_golden: REAL re-derive overwrites the stale report", async () => {
	const f = await fixture();
	try {
		// Stale the persisted report by changing the golden AFTER computation.
		writeFileSync(
			f.goldenFile,
			JSON.stringify({
				asOf: "2026-11-25",
				status: "approved",
				items: [{ name: "delta", kind: "zone", group: "g3" }],
			}),
		);
		const now = new Date();
		utimesSync(f.goldenFile, now, now);
		const stale = await (await f.app.request("/api/runs/run-1/golden")).json();
		assert.equal(stale.reportState, "stale");
		assert.equal(stale.totals.matched, 2); // persisted truth stays shown

		const res = await postRecompute(f.app, {
			reportKind: "run_golden",
			id: "run-1",
		});
		assert.equal(res.status, 200);
		const result = await res.json();
		assert.equal(result.state, "fresh");
		assert.equal(result.id, "run-1");
		assert.ok(typeof result.computedAt === "string");

		// Mutant target: without recompute:true the stale save is served —
		// totals would stay 2/3 instead of the re-derived 0/1.
		const fresh = await (await f.app.request("/api/runs/run-1/golden")).json();
		assert.equal(fresh.reportState, "fresh");
		assert.equal(fresh.totals.golden, 1);
		assert.equal(fresh.totals.matched, 0);
		assert.equal(fresh.staleReasons, undefined);
	} finally {
		f.close();
	}
});

test("API recompute: probe-level target resolves the latest report run", async () => {
	const f = await fixture();
	try {
		const res = await postRecompute(f.app, {
			reportKind: "run_golden",
			id: PROBE_ID,
		});
		assert.equal(res.status, 200);
		const result = await res.json();
		// run-1 started later than run-2 — the freshness-backing report.
		assert.equal(result.id, "run-1");
		assert.equal(result.state, "fresh");
		// Mutant target: without recompute:true a FRESH save is served as-is —
		// the forced recompute must overwrite it (computedAt advances).
		assert.ok(
			Date.parse(result.computedAt) > Date.parse(COMPUTED_AT),
			`forced recompute must refresh computedAt (got ${result.computedAt})`,
		);
	} finally {
		f.close();
	}
});

test("API recompute matrix: persists a fresh report through the scoped alias", async () => {
	const f = await fixture();
	try {
		const writer = await createPlatformDb(f.ctx.dbUrl);
		await writer.execute({
			sql: "UPDATE runs SET matrix_id = 'matrix-test' WHERE run_id IN ('run-1', 'run-2')",
		});
		writer.close();

		const res = await f.app.request("/api/matrix/matrix-test/recompute", {
			method: "POST",
		});
		assert.equal(res.status, 200);
		const result = await res.json();
		assert.equal(result.reportKind, "matrix");
		assert.equal(result.state, "fresh");

		const matrix = await (
			await f.app.request("/api/matrix/matrix-test")
		).json();
		assert.equal(matrix.rollup.done, 2);
		assert.equal(matrix.freshness.state, "fresh");

		// The generic endpoint accepts the same scope.
		const generic = await postRecompute(f.app, {
			reportKind: "matrix",
			id: "matrix-test",
		});
		assert.equal(generic.status, 200);

		assert.equal(
			(
				await f.app.request("/api/matrix/no-such-matrix/recompute", {
					method: "POST",
				})
			).status,
			404,
		);
	} finally {
		f.close();
	}
});

test("API recompute: validation, embedder gate and in-flight conflict", async () => {
	const f = await fixture();
	try {
		assert.equal(
			(await postRecompute(f.app, { reportKind: "bogus", id: "run-1" })).status,
			400,
		);
		assert.equal(
			(await postRecompute(f.app, { reportKind: "run_golden", id: "" })).status,
			400,
		);
		assert.equal(
			(await postRecompute(f.app, { reportKind: "run_golden", id: "nope" }))
				.status,
			404,
		);
		// "run-" prefix matches both fixture runs → ambiguous, never a guess.
		assert.equal(
			(await postRecompute(f.app, { reportKind: "run_golden", id: "run-" }))
				.status,
			400,
		);

		// Embedding spec without a configured embedder → gated BEFORE any write.
		f.ctx.probes.set(PROBE_ID, {
			definition: {
				...testDefinition(f.goldenFile),
				stability: {
					items: (result) => (result as typeof RESULT).items,
					fields: { name: "embedding" },
				},
			},
			dir: "test-probe",
		});
		const gated = await postRecompute(f.app, {
			reportKind: "run_golden",
			id: "run-1",
		});
		assert.equal(gated.status, 400);
		const gatedBody = await gated.json();
		assert.ok(gatedBody.disabledReason.includes("embedder unavailable"));

		// In-flight conflict: a controlled embedder holds the first recompute
		// for 300ms; the second request must 409 instead of duplicating the
		// embedding work. The gate AUTO-releases so a missing guard fails the
		// assertion cleanly (second → 200) instead of hanging the test.
		const gate = new Promise<void>((resolve) => setTimeout(resolve, 300));
		let entered = false;
		f.ctx.config = {
			resources: {
				embedder: async (texts: string[]) => {
					entered = true;
					await gate;
					return texts.map(() => [1, 0]);
				},
			},
		};
		const first = postRecompute(f.app, {
			reportKind: "run_golden",
			id: "run-1",
		});
		while (!entered) await new Promise((resolve) => setTimeout(resolve, 5));
		const second = await postRecompute(f.app, {
			reportKind: "run_golden",
			id: "run-1",
		});
		// Mutant target: removing the in-flight guard lets the second through.
		assert.equal(second.status, 409);
		const firstRes = await first;
		assert.equal(firstRes.status, 200);
		// After completion the scope is free again (guard released in finally).
		const third = await postRecompute(f.app, {
			reportKind: "run_golden",
			id: "run-1",
		});
		assert.equal(third.status, 200);
	} finally {
		f.close();
	}
});

test("embedderModelOf handles Embedder, AiSdkEmbeddingAdapter, AiSdkEmbeddingModelLike, and identity", async () => {
	assert.equal(embedderModelOf(undefined), null);
	assert.equal(
		embedderModelOf({
			embed: async () => [1, 0],
			getDimensions: () => 2,
			getModelName: () => "adapter/text-embed-3",
		}),
		"adapter/text-embed-3",
	);
	assert.equal(
		embedderModelOf({
			modelId: "aisdk/embed-v2",
			doEmbed: async () => ({ embeddings: [[1, 0]] }),
		}),
		"aisdk/embed-v2",
	);
	assert.equal(
		embedderModelOf({ identity: "custom-identity" }),
		"custom-identity",
	);

	const f = await fixture();
	try {
		f.ctx.config = {
			resources: {
				embedder: {
					embed: async () => [1, 0],
					getDimensions: () => 2,
					getModelName: () => "config-adapter-model",
				},
			},
		};
		assert.equal(embedderModelOf(embedderOf(f.ctx)), "config-adapter-model");
	} finally {
		f.close();
	}
});

test("specNeedsEmbedder detects nested deferred matchers inside combinators", () => {
	const cases = [
		arrayMatcher(embeddingMatcher()),
		objectMatcher({ label: normalizedMatcher(), desc: embeddingMatcher() }),
		anyOf([exactMatcher(), embeddingMatcher()]),
		weighted({
			a: { weight: 1, matcher: exactMatcher() },
			b: { weight: 2, matcher: embeddingMatcher() },
		}),
		features({ a: exactMatcher(), b: embeddingMatcher() }),
		by("nested.text", embeddingMatcher()),
		withNullish(
			"skip",
			anyOf([exactMatcher(), by("items", arrayMatcher(embeddingMatcher()))]),
		),
	];
	for (const matcher of cases) {
		assert.equal(
			specNeedsEmbedder({
				items: () => [],
				fields: { f: matcher },
			}),
			true,
		);
	}
	assert.equal(
		specNeedsEmbedder({
			items: () => [],
			fields: { f: anyOf([exactMatcher(), normalizedMatcher()]) },
		}),
		false,
	);
});

test("fieldRuleTexts and fieldRulesFromContract preserve semantic descriptions for all combinators", () => {
	const probe: ProbeDefinition = {
		id: "comb.probe",
		version: 1,
		stability: {
			items: () => [],
			fields: {
				disj: anyOf([exactMatcher(), normalizedMatcher()]),
				wgt: weighted({
					a: { weight: 1, matcher: exactMatcher() },
					b: { weight: 2, matcher: normalizedMatcher() },
				}),
				obj: objectMatcher({
					x: exactMatcher(),
					y: normalizedMatcher(),
				}),
				arr: arrayMatcher(normalizedMatcher(), { mode: "ordered" }),
				andGate: allOf({
					a: exactMatcher(),
					b: normalizedMatcher(),
				}),
			},
		},
	};
	const contract = probeContractSnapshot(probe);
	assert.ok(contract?.stability?.fields);

	const live = Object.fromEntries(
		Object.entries(probe.stability?.fields ?? {}).map(([field, rule]) => [
			field,
			fieldRuleTexts(field, rule, "embed-v1"),
		]),
	);
	const fromContract = Object.fromEntries(
		fieldRulesFromContract(contract.stability.fields, "embed-v1").map((r) => [
			r.field,
			r,
		]),
	);

	assert.match(live.disj.rule, /disjunctive max/);
	assert.match(live.disj.method, /disjunctive max/);
	assert.equal(fromContract.disj?.rule, live.disj.rule);
	assert.equal(fromContract.disj?.method, live.disj.method);

	assert.match(live.wgt.rule, /weighted sum/);
	assert.match(live.wgt.method, /weighted sum/);
	assert.equal(fromContract.wgt?.rule, live.wgt.rule);

	assert.match(live.obj.rule, /structural object fields/);
	assert.match(live.obj.method, /structural object fields/);
	assert.equal(fromContract.obj?.rule, live.obj.rule);

	assert.match(live.arr.rule, /array elements, mode=ordered/);
	assert.match(live.arr.method, /mode=ordered/);
	assert.equal(fromContract.arr?.rule, live.arr.rule);

	assert.match(live.andGate.rule, /AND-gate, veto/);
	assert.match(live.andGate.method, /AND-gate over extracted features/);
	assert.equal(fromContract.andGate?.rule, live.andGate.rule);
});

test("probeDefinitionOf populates static StepContract fields from GraphNode.llm/inference before any run", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "api-static-pipeline-"));
	const dbPath = path.join(root, "platform.db");
	const writer = await createPlatformDb(`file:${dbPath}`);
	await writer.execute({
		sql: `INSERT INTO definitions (hash, kind, id, version, content_json, created_at)
		      VALUES ('hash-static', 'probe', 'static.probe', '1', ?, '2026-12-01T00:00:00.000Z')`,
		args: [
			JSON.stringify({
				id: "static.probe",
				workflow: { input: { type: "object" } },
				graph: {
					nodes: [
						{ id: "prep", pattern: "func", purpose: "Prepare items" },
						{
							id: "classify",
							pattern: "agent",
							purpose: "Classify",
							llm: true,
							inference: {
								id: "classify",
								agent: { name: "classifier-agent", model: "mock/m1" },
								prompt: { template: "Classify {{items}}", vars: ["items"] },
								allowedSets: ["itemIds"],
								validators: [{ kind: "exactCoverage", universe: "itemIds" }],
								inputSchema: {
									type: "object",
									properties: { items: { type: "array" } },
								},
								outputSchema: {
									type: "object",
									properties: { ok: { type: "boolean" } },
								},
							},
						},
					],
				},
			}),
		],
	});
	writer.close();

	const client = await createPlatformReadDb(`file:${dbPath}`);
	const ctx: ApiContext = {
		client,
		probes: new Map([
			[
				"static.probe",
				{ definition: { id: "static.probe", version: 1 }, dir: "s" },
			],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl: `file:${dbPath}`,
	};
	try {
		const def = await probeDefinitionOf(ctx, "static.probe");
		assert.ok(def);
		assert.equal(def.pipeline.length, 2);
		assert.equal(def.pipeline[0]?.llm, undefined);
		const step = def.pipeline[1];
		assert.equal(step?.llm, true);
		assert.equal(step?.agent, "classifier-agent");
		assert.equal(step?.prompt, "Classify {{items}}");
		assert.deepEqual(step?.allowedSets, ["itemIds"]);
		assert.deepEqual(step?.validators, ["exactCoverage(itemIds)"]);
		assert.deepEqual(step?.inputSchema, {
			type: "object",
			properties: { items: { type: "array" } },
		});
		assert.deepEqual(step?.outputSchema, {
			type: "object",
			properties: { ok: { type: "boolean" } },
		});
	} finally {
		client.close();
	}
});

test("pipelineOf folds composite helpers into children in execution order and propagates llm: true", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "api-pipeline-fold-"));
	const dbPath = path.join(root, "platform.db");
	const writer = await createPlatformDb(`file:${dbPath}`);
	await writer.execute({
		sql: `INSERT INTO definitions (hash, kind, id, version, content_json, created_at)
		      VALUES ('hash-fold', 'probe', 'fold.probe', '1', ?, '2026-12-01T00:00:00.000Z')`,
		args: [
			JSON.stringify({
				id: "fold.probe",
				workflow: { input: { type: "object" } },
				graph: {
					nodes: [
						{ id: "pre-pass", pattern: "adapt", type: "func" },
						{
							id: "zone-divergent",
							pattern: "diverge",
							type: "parallel-all",
							children: [
								{
									id: "zone-divergent-glm",
									pattern: "agent",
									type: "agent",
									llm: true,
									inference: {
										id: "glm",
										agent: { name: "glm-agent", model: "m1" },
										prompt: { template: "GLM {{zones}}" },
										allowedSets: ["zoneId"],
										validators: [{ kind: "exactCoverage", universe: "zoneId" }],
										inputSchema: {
											type: "object",
											properties: { glmIn: { type: "string" } },
										},
										outputSchema: {
											type: "object",
											properties: { glmOut: { type: "string" } },
										},
									},
								},
								{
									id: "zone-divergent-deepseek",
									pattern: "agent",
									type: "agent",
									llm: true,
									inference: {
										id: "ds",
										agent: { name: "ds-agent", model: "m2" },
										prompt: { template: "DS {{zones}}" },
									},
								},
							],
						},
						// Legacy snapshot: NO parentStepId on helper siblings!
						{ id: "zone-divergent-result", pattern: "task", type: "func" },
						{ id: "converge-prepare", pattern: "embed", type: "func" },
						{ id: "converge", pattern: "merge", type: "func" },
						{
							id: "critic-loop-initial",
							pattern: "critic-initial",
							type: "func",
						},
						{
							id: "critic-loop",
							pattern: "loop",
							type: "loop",
							children: [
								{
									id: "critic-loop-writer",
									pattern: "agent",
									type: "agent",
									llm: true,
									inference: {
										id: "writer",
										agent: { name: "writer-agent", model: "m1" },
										prompt: { template: "Write" },
									},
								},
							],
						},
						{ id: "critic-loop-finalize", pattern: "task", type: "func" },
						{ id: "collect", pattern: "reduce", type: "func" },
					],
				},
			}),
		],
	});
	writer.close();

	const client = await createPlatformReadDb(`file:${dbPath}`);
	const ctx: ApiContext = {
		client,
		probes: new Map([
			[
				"fold.probe",
				{ definition: { id: "fold.probe", version: 1 }, dir: "f" },
			],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl: `file:${dbPath}`,
	};
	try {
		const def = await probeDefinitionOf(ctx, "fold.probe");
		assert.ok(def);
		assert.deepEqual(
			def.pipeline.map((s) => s.id),
			["pre-pass", "zone-divergent", "converge", "critic-loop", "collect"],
		);
		const div = def.pipeline[1];
		assert.equal(div?.llm, true);
		assert.deepEqual(
			div?.children?.map((c) => c.id),
			[
				"zone-divergent-glm",
				"zone-divergent-deepseek",
				"zone-divergent-result",
			],
		);
		const glmChild = div?.children?.[0];
		assert.equal(glmChild?.llm, true);
		assert.equal(glmChild?.agent, "glm-agent");
		assert.equal(glmChild?.prompt, "GLM {{zones}}");
		assert.deepEqual(glmChild?.allowedSets, ["zoneId"]);
		assert.deepEqual(glmChild?.validators, ["exactCoverage(zoneId)"]);
		assert.deepEqual(glmChild?.inputSchema, {
			type: "object",
			properties: { glmIn: { type: "string" } },
		});
		assert.deepEqual(glmChild?.outputSchema, {
			type: "object",
			properties: { glmOut: { type: "string" } },
		});

		const conv = def.pipeline[2];
		assert.equal(conv?.llm, undefined);
		assert.deepEqual(
			conv?.children?.map((c) => c.id),
			["converge-prepare"],
		);

		const loop = def.pipeline[3];
		assert.equal(loop?.llm, true);
		assert.deepEqual(
			loop?.children?.map((c) => c.id),
			["critic-loop-initial", "critic-loop-writer", "critic-loop-finalize"],
		);
	} finally {
		client.close();
	}
});

test("trendOf returns chronological [oldest, ..., newest] order and guards empty golden sets", () => {
	const makeRun = (
		id: string,
		startedAt: string,
		coverage: { matched: number; total: number } | null,
	): RunRecord => ({
		id,
		probeId: "p",
		probeHash: "h",
		kind: "full",
		status: "done",
		datasetRef: "d",
		matrixId: null,
		variant: null,
		modelRequested: null,
		startedAt,
		finishedAt: startedAt,
		error: null,
		attempts: { ok: 1, total: 1 },
		costUsd: 0,
		tokensIn: 0,
		tokensOut: 0,
		metrics: [],
		checks: [],
		headline: { label: "No metric", value: null, source: "no metric" },
		coverage,
		golden: null,
		goldenComputedAt: null,
	});
	// runs array is newest-first (DESC)
	const newestFirst = [
		makeRun("r3", "2026-12-03T00:00:00Z", { matched: 9, total: 10 }),
		makeRun("r2", "2026-12-02T00:00:00Z", { matched: 0, total: 0 }),
		makeRun("r1", "2026-12-01T00:00:00Z", { matched: 5, total: 10 }),
	];
	assert.deepEqual(trendOf(newestFirst), [0.5, null, 0.9]);
});

test("total === 0 golden sets do not produce NaN in regression or sort=quality, and checks meter uses fraction", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "api-c4-checks-"));
	const dbPath = path.join(root, "platform.db");
	const writer = await createPlatformDb(`file:${dbPath}`);
	const probeId = "probe.empty-golden";
	await writer.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h-eg', 'probe', ?, '1', '{}')",
		args: [probeId],
	});
	for (const [runId, startedAt, matched, total] of [
		["eg-1", "2026-12-01T00:00:00.000Z", 0, 0],
		["eg-2", "2026-12-02T00:00:00.000Z", 0, 0],
		["eg-3", "2026-12-03T00:00:00.000Z", 4, 5],
	] as const) {
		await writer.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json, started_at, finished_at)
			      VALUES (?, 'h-eg', ?, 'full', 'done', 'd', 'ih', '{}', ?, ?)`,
			args: [runId, probeId, startedAt, startedAt],
		});
		const rows = Array.from({ length: total }, (_, idx) => ({
			goldenId: `g${idx}`,
			goldenText: `g${idx}`,
			matched: idx < matched,
			candidateText: idx < matched ? `g${idx}` : null,
			nearestScore: null,
			candidateRunOnlyIndex: null,
			goldenFields: {},
			candidateFields: null,
			fieldScores: [],
		}));
		await writer.execute({
			sql: "INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at) VALUES (?, 'run_golden', ?, 'fp', ?, ?)",
			args: [
				runId,
				probeId,
				JSON.stringify({
					runId,
					probeId,
					goldenTarget: "g.json",
					embeddingModel: null,
					totals: {
						golden: total,
						matched,
						missing: total - matched,
						runItems: matched,
						runOnlyClusters: 0,
						runOnlyLinked: 0,
					},
					fields: [],
					rows,
					runOnly: [],
					partition: null,
				}),
				startedAt,
			],
		});
	}
	// 9 passed, 1 failed checks on eg-3 => meter fraction must be 0.9
	for (let i = 0; i < 10; i += 1) {
		await writer.execute({
			sql: "INSERT INTO checks (check_id, run_id, name, status) VALUES (?, 'eg-3', ?, ?)",
			args: [`chk-${i}`, `c${i}`, i < 9 ? "passed" : "failed"],
		});
	}
	writer.close();

	const client = await createPlatformReadDb(`file:${dbPath}`);
	const ctx: ApiContext = {
		client,
		probes: new Map([
			[probeId, { definition: { id: probeId, version: 1 }, dir: "eg" }],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl: `file:${dbPath}`,
	};
	const app = createApiApp(ctx);
	try {
		const overviewRes = await app.request("/api/overview?sort=quality");
		assert.equal(overviewRes.status, 200);
		const overview = await overviewRes.json();
		assert.equal(overview.probes[0]?.regression, false);
		assert.equal(overview.runs.items[0]?.id, "eg-3");

		const runDetail = await (await app.request("/api/runs/eg-3")).json();
		const runChecksKpi = runDetail.qualityKpis.find(
			(k: { termKey?: string }) => k.termKey === "checks",
		);
		assert.equal(runChecksKpi?.meter?.value, 0.9);

		const probeDetail = await (
			await app.request(`/api/probes/${probeId}`)
		).json();
		const probeChecksKpi = probeDetail.qualityKpis.find(
			(k: { termKey?: string }) => k.termKey === "checks",
		);
		assert.equal(probeChecksKpi?.meter?.value, 0.9);
	} finally {
		client.close();
	}
});

test("rgToContract uses applicable denominator when notApplicable entries exist and preserves fieldScores.notApplicable", () => {
	const dto: RunGoldenComparisonDto = {
		runId: "r1",
		probeId: "p",
		goldenTarget: "g.json",
		embeddingModel: null,
		totals: {
			golden: 3,
			matched: 2,
			missing: 1,
			runItems: 2,
			runOnlyClusters: 0,
			runOnlyLinked: 0,
		},
		fields: [
			{
				field: "bucket",
				type: "exact",
				threshold: 1,
				passed: 1,
				missing: 1,
				missingGoldenIds: ["g2"],
			},
			{
				field: "title",
				type: "exact",
				threshold: 1,
				passed: 2,
				missing: 1,
				missingGoldenIds: ["g2"],
			},
		],
		rows: [
			{
				goldenId: "g1",
				goldenText: "A",
				matched: true,
				candidateText: "A",
				nearestScore: null,
				candidateRunOnlyIndex: null,
				goldenFields: { title: "A", bucket: "b1" },
				candidateFields: { title: "A", bucket: "b1" },
				fieldScores: [
					{
						field: "title",
						score: 1,
						threshold: 1,
						notApplicable: false,
						passed: true,
					},
					{
						field: "bucket",
						score: 1,
						threshold: 1,
						notApplicable: false,
						passed: true,
					},
				],
			},
			{
				goldenId: "g2",
				goldenText: "B",
				matched: false,
				candidateText: "B",
				nearestScore: 0.5,
				candidateRunOnlyIndex: null,
				goldenFields: { title: "B", bucket: "b1" },
				candidateFields: { title: "B", bucket: "b2" },
				fieldScores: [
					{
						field: "title",
						score: 1,
						threshold: 1,
						notApplicable: false,
						passed: true,
					},
					{
						field: "bucket",
						score: 0,
						threshold: 1,
						notApplicable: false,
						passed: false,
					},
				],
			},
			{
				goldenId: "g3",
				goldenText: "C",
				matched: true,
				candidateText: "C",
				nearestScore: null,
				candidateRunOnlyIndex: null,
				goldenFields: { title: "C" },
				candidateFields: { title: "C" },
				fieldScores: [
					{
						field: "title",
						score: 1,
						threshold: 1,
						notApplicable: false,
						passed: true,
					},
					{
						field: "bucket",
						score: 1,
						threshold: 1,
						notApplicable: true,
						passed: true,
					},
				],
			},
		],
		runOnly: [],
		partition: null,
	};
	const report = rgToContract(dto, "fresh", "2026-12-01T00:00:00Z", undefined);
	assert.equal(report.fields.find((f) => f.field === "bucket")?.total, 2);
	assert.equal(report.fields.find((f) => f.field === "title")?.total, 3);
	assert.equal(report.rows[2]?.fieldScores?.[1]?.notApplicable, true);
});

test("itemDiffOf handles duplicate goldenIds, agnostic cluster fields, and runOnly multiset counts", () => {
	const base = (
		rows: RunGoldenComparisonDto["rows"],
		runOnly: RunGoldenComparisonDto["runOnly"],
	): RunGoldenComparisonDto => ({
		runId: "r",
		probeId: "p",
		goldenTarget: "g.json",
		embeddingModel: null,
		totals: {
			golden: rows.length,
			matched: rows.filter((r) => r.matched).length,
			missing: rows.filter((r) => !r.matched).length,
			runItems: rows.length,
			runOnlyClusters: runOnly.length,
			runOnlyLinked: 0,
		},
		fields: [],
		rows,
		runOnly,
		partition: null,
	});
	const a = base(
		[
			{
				goldenId: "dup",
				goldenText: "X1",
				matched: true,
				candidateText: "X1",
				nearestScore: null,
				candidateRunOnlyIndex: null,
				goldenFields: { title: "X1", bucket: "b1" },
				candidateFields: { title: "X1", bucket: "b1" },
				fieldScores: [],
			},
			{
				goldenId: "dup",
				goldenText: "X2",
				matched: true,
				candidateText: "X2",
				nearestScore: null,
				candidateRunOnlyIndex: null,
				goldenFields: { title: "X2", bucket: "b1" },
				candidateFields: { title: "X2", bucket: "b1" },
				fieldScores: [],
			},
		],
		[{ text: "extra", count: 1, nearestOf: [] }],
	);
	const b = base(
		[
			{
				goldenId: "dup",
				goldenText: "X1",
				matched: true,
				candidateText: "X1",
				nearestScore: null,
				candidateRunOnlyIndex: null,
				goldenFields: { title: "X1", bucket: "b2" },
				candidateFields: { title: "X1", bucket: "b2" },
				fieldScores: [],
			},
			{
				goldenId: "dup",
				goldenText: "X2",
				matched: true,
				candidateText: "X2",
				nearestScore: null,
				candidateRunOnlyIndex: null,
				goldenFields: { title: "X2", bucket: "b1" },
				candidateFields: { title: "X2", bucket: "b1" },
				fieldScores: [],
			},
		],
		[{ text: "extra", count: 3, nearestOf: [] }],
	);
	const diff = itemDiffOf(a, b);
	assert.equal(diff.moved, 1);
	assert.equal(diff.unchanged, 1);
	assert.equal(diff.added, 2);
	assert.ok(
		diff.rows.some(
			(r) =>
				r.name === "X1" && r.change === "moved" && r.a === "b1" && r.b === "b2",
		),
	);
});

test("rgToContract projects precision, f1, unlinkedRunOnly, confusionMatrices, rule/method/content, and partition.clusterBy", () => {
	const dto: RunGoldenComparisonDto = {
		runId: "r-v011",
		probeId: "probe.v011",
		goldenTarget: "golden.json",
		embeddingModel: null,
		totals: {
			golden: 4,
			matched: 3,
			missing: 1,
			runItems: 5,
			runOnlyClusters: 2,
			runOnlyLinked: 1,
		},
		fields: [
			{
				field: "id",
				passed: 3,
				missing: 1,
				type: "exact",
				threshold: 1,
				missingGoldenIds: ["g4"],
			},
			{
				field: "severity",
				passed: 2,
				missing: 1,
				type: "exact",
				threshold: 1,
				missingGoldenIds: ["g2"],
			},
		],
		rows: [
			{
				goldenId: "g1",
				goldenText: "Item 1",
				matched: true,
				candidateText: "Item 1",
				nearestScore: 1,
				candidateRunOnlyIndex: null,
				goldenFields: { id: "g1", severity: "high" },
				candidateFields: { id: "g1", severity: "high" },
				fieldScores: [
					{
						field: "severity",
						score: 1,
						threshold: 1,
						notApplicable: false,
						passed: true,
					},
				],
			},
			{
				goldenId: "g2",
				goldenText: "Item 2",
				matched: true,
				candidateText: "Item 2",
				nearestScore: 1,
				candidateRunOnlyIndex: null,
				goldenFields: { id: "g2", severity: "high" },
				candidateFields: { id: "g2", severity: "low" },
				fieldScores: [
					{
						field: "severity",
						score: 0,
						threshold: 1,
						notApplicable: false,
						passed: false,
					},
				],
			},
			{
				goldenId: "g3",
				goldenText: "Item 3",
				matched: true,
				candidateText: "Item 3",
				nearestScore: 1,
				candidateRunOnlyIndex: null,
				goldenFields: { id: "g3", severity: "low" },
				candidateFields: { id: "g3", severity: "low" },
				fieldScores: [
					{
						field: "severity",
						score: 1,
						threshold: 1,
						notApplicable: false,
						passed: true,
					},
				],
			},
			{
				goldenId: "g4",
				goldenText: "Item 4",
				matched: false,
				candidateText: null,
				nearestScore: null,
				candidateRunOnlyIndex: null,
				goldenFields: { id: "g4", severity: "low" },
				candidateFields: null,
				fieldScores: [],
			},
		],
		runOnly: [
			{
				text: "Extra A",
				count: 1,
				nearestOf: [
					{
						goldenId: "g4",
						goldenText: "Item 4",
						score: 0.7,
						failedFields: [],
					},
				],
			},
			{ text: "Extra B", count: 1, nearestOf: [] },
		],
		partition: {
			status: "ok",
			ari: 0.9,
			f1: 0.92,
			universeSize: 3,
			runClusters: 2,
			goldenClusters: 2,
			degenerate: false,
			meanEntityJaccard: 0.95,
			minEntityJaccard: 0.9,
			entities: [],
			moved: [],
			missing: [],
		},
	};
	const view = rgToContract(
		dto,
		"fresh",
		"2026-12-01T00:00:00.000Z",
		undefined,
		{
			identityFields: ["id"],
			clusterBy: "bucketId",
			fieldRules: [
				{
					field: "severity",
					type: "exact",
					threshold: 1,
					rule: "exact match",
					method: "exact",
					content: { kind: "text", mediaType: "text/plain" },
				},
			],
		},
	);
	// precision = 3 / (3 + 2) = 0.6; recall = 3 / 4 = 0.75; f1 = 2 * 3 / (4 + 5) = 0.6667
	assert.equal(view.totals.precision, 0.6);
	assert.equal(view.totals.f1, 0.6667);
	assert.equal(view.totals.unlinkedRunOnly, 1);
	assert.equal(view.partition?.clusterBy, "bucketId");
	const sev = view.fields.find((f) => f.field === "severity");
	assert.equal(sev?.rule, "exact match");
	assert.equal(sev?.method, "exact");
	assert.equal(sev?.content?.kind, "text");
	// Confusion matrix computed for non-identity exact field 'severity' (not identity 'id')
	assert.equal(view.confusionMatrices?.length, 1);
	assert.equal(view.confusionMatrices?.[0]?.field, "severity");
	assert.deepEqual(view.confusionMatrices?.[0]?.labels, ["high", "low"]);
	assert.deepEqual(view.confusionMatrices?.[0]?.matrix, [
		[1, 1],
		[0, 1],
	]);
});

test("compare endpoint populates polarity/invert, primary, unit, valueLabel, checkDiffs, round4 delta, and rejects non-unique array keys", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "api-compare-v011-"));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const writer = await createPlatformDb(dbUrl);
	try {
		const defContent = JSON.stringify({
			id: "probe.cmp",
			version: "1",
			contract: {
				metrics: [
					{
						name: "latencyMs",
						kind: "scalar",
						unit: "ms",
						polarity: "lower",
						primary: true,
					},
					{
						name: "score",
						kind: "scalar",
						polarity: "higher",
					},
				],
			},
		});
		await writer.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-cmp', 'probe', 'probe.cmp', '1', ?)",
			args: [defContent],
		});
		for (const [id, ts, latency, score, checkStatus, artifactJson] of [
			[
				"run-cmp-a",
				"2026-12-01T10:00:00.000Z",
				120.12345,
				0.8,
				"failed",
				// Duplicate id='dup' and duplicate category='same' -> inferUniqueKeyField MUST return null!
				JSON.stringify({
					items: [
						{ id: "dup", category: "same" },
						{ id: "dup", category: "same" },
					],
				}),
			],
			[
				"run-cmp-b",
				"2026-12-01T10:01:00.000Z",
				90.00001,
				0.9,
				"passed",
				JSON.stringify({
					items: [{ id: "dup", category: "same" }],
				}),
			],
		] as const) {
			await writer.execute({
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json, started_at, finished_at)
				      VALUES (?, 'hash-cmp', 'probe.cmp', 'smoke', 'done', 'ds.json', 'in', '{}', ?, ?)`,
				args: [id, ts, ts],
			});
			await writer.execute({
				sql: "INSERT INTO metrics (run_id, name, value_json) VALUES (?, 'latencyMs', ?), (?, 'score', ?)",
				args: [id, String(latency), id, String(score)],
			});
			await writer.execute({
				sql: "INSERT INTO checks (check_id, run_id, name, status, created_at) VALUES (?, ?, 'nonempty', ?, ?)",
				args: [`chk-${id}`, id, checkStatus, ts],
			});
			await writer.execute({
				sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
				args: [id, artifactJson],
			});
		}
	} finally {
		writer.close();
	}

	const client = await createPlatformReadDb(dbUrl);
	t.after(() => client.close());
	const app = createApiApp({
		client,
		dbUrl,
		cwd: dir,
		probes: new Map(),
		probeErrors: [],
		config: undefined,
		probeDir: dir,
	});
	const res = await app.request("/api/compare?a=run-cmp-a&b=run-cmp-b");
	assert.equal(res.status, 200);
	const body = (await res.json()) as {
		a: { headline: { label: string; value: number | null; source: string } };
		b: { headline: { label: string; value: number | null; source: string } };
		verdict: { tone: string; sentence: string };
		metricsAB: Array<{
			name: string;
			invert: boolean;
			primary?: boolean;
			polarity?: string;
			unit?: string;
		}>;
		checkDiffs?: Array<{
			name: string;
			changed: boolean;
			statusA: string | null;
			statusB: string | null;
		}>;
		itemDiff: {
			removed: number;
			added: number;
			moved: number;
			unchanged: number;
			valueLabel?: string;
			rows: Array<{ name: string; change: string }>;
		};
	};
	assert.equal(body.b.headline.source, "latencyMs");
	assert.equal(body.verdict.tone, "success");
	assert.match(body.verdict.sentence, /^Lower latency ms .* -30\.1234\)/);
	const latRow = body.metricsAB.find((m) => m.name === "latencyMs");
	assert.equal(latRow?.primary, true);
	assert.equal(latRow?.polarity, "lower");
	assert.equal(latRow?.unit, "ms");
	assert.equal(latRow?.invert, true);
	assert.equal(body.checkDiffs?.length, 1);
	assert.equal(body.checkDiffs?.[0]?.changed, true);
	// Duplicate keys across all properties -> keyField: null, zero false item alignments
	assert.equal(
		inferUniqueKeyField(
			[
				{ id: "dup", category: "same" },
				{ id: "dup", category: "same" },
			],
			[{ id: "dup", category: "same" }],
		),
		null,
	);
	// When id is duplicated but another property is 100% unique across both arrays, agnostic inference selects it:
	assert.equal(
		inferUniqueKeyField(
			[
				{ id: "dup", category: "A" },
				{ id: "dup", category: "B" },
			],
			[{ id: "dup", category: "A" }],
		),
		"category",
	);
	assert.deepEqual(body.itemDiff, {
		removed: 0,
		added: 0,
		moved: 0,
		unchanged: 0,
		rows: [],
	});
});

test("explainability & matrix metrics: auto-derived formula/desc, checks.json live fallback, identitySource, and /api/matrix/:id probeMetrics + probeChecks", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "api-matrix-metrics-"));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const writer = await createPlatformDb(dbUrl);
	const probeId = "probe.matrix-explain";
	const matrixId = "stab-matrix-explain";
	const hash = "hash-matrix-explain";

	type EvalResult = {
		decisions: Array<{ imageId: string; action: string; valid: boolean }>;
		retained: number;
		dropped: number;
		merged: number;
	};
	type EvalInput = { images: Array<{ id: string }> };

	const liveProbe: ProbeDefinition = {
		id: probeId,
		version: 1,
		sourceHash: hash,
		contractMeta: {
			metrics: [
				{
					name: "summaryCounts",
					primary: true,
					headlineKey: "retained",
					unit: "count",
					polarity: "neutral",
					desc: "Retained items, dropped items, and merge groups",
					formula:
						"{ retained: result.retained, dropped: result.dropped, merged: result.merged }",
				},
			],
		},
		stability: {
			items: (raw) =>
				(
					(raw as { items?: Array<{ code: string; label: string }> })?.items ??
					[]
				).map((entry) => ({ code: entry.code, label: entry.label })),
			identity: (fields) => `${String(fields.code)}:${String(fields.label)}`,
			fields: {
				code: exactMatcher(),
				label: normalizedMatcher(),
			},
		},
		golden: {
			set: "gset",
		},
		evaluate: evaluateProbe<EvalResult, EvalInput>({
			checks: [
				check.everyItem({
					name: "valid-decisions",
					items: ({ result }) => result.decisions,
					key: (decision) => decision.imageId,
					where: (decision) => decision.valid,
				}),
			],
			metrics: [
				metric.scalar({
					name: "retainedScalar",
					unit: "count",
					polarity: "higher",
					target: { min: 50 },
					value: ({ result }) => result.retained,
				}),
				metric.ratio({
					name: "keepRatio",
					polarity: "higher",
					target: { min: 0.7 },
					over: ({ result }) => result.decisions,
					where: (d) => d.action === "keep",
				}),
				metric.distribution({
					name: "actionDist",
					domain: ["keep", "drop"],
					items: ({ result }) => result.decisions,
					by: (d) => d.action,
				}),
				metric.funnel({
					name: "stageFunnel",
					stages: [
						{ stage: "raw", value: ({ input }) => input.images.length },
						{ stage: "kept", value: ({ result }) => result.retained },
					],
				}),
				metric.stats({
					name: "scoreStats",
					values: () => [0.5, 0.8, 0.95],
				}),
				{
					name: "summaryCounts",
					primary: true,
					run: ({ result }) => ({
						retained: result.retained,
						dropped: result.dropped,
						merged: result.merged,
					}),
				},
			],
		}),
	};

	try {
		// Simulate an OLD historical definitions row that predates checks.json headlineKey and formula/desc!
		await writer.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json, created_at) VALUES (?, 'probe', ?, '1', ?, '2026-12-03T10:00:00.000Z')",
			args: [
				hash,
				probeId,
				JSON.stringify({
					id: probeId,
					version: "1",
					contract: {
						metrics: [{ name: "summaryCounts", primary: true }],
					},
				}),
			],
		});
		await writer.execute({
			sql: "INSERT INTO golden_sets (golden_id, name, version, status, created_at) VALUES ('g1', 'gset', 1, 'approved', '2026-12-03T09:00:00.000Z')",
		});
		await writer.execute({
			sql: 'INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES (\'g1\', \'k1\', \'{"code":"c1","label":"Alpha"}\')',
		});

		const reps = [
			{
				id: "rep-run-1",
				rep: 1,
				ts: "2026-12-03T10:01:00.000Z",
				retained: 53,
				dropped: 9,
				merged: 21,
				keepNum: 8,
				keepDen: 10,
				checkStatus: "passed",
				outcome: "approved",
			},
			{
				id: "rep-run-2",
				rep: 2,
				ts: "2026-12-03T10:02:00.000Z",
				retained: 49,
				dropped: 11,
				merged: 19,
				keepNum: 6,
				keepDen: 10,
				checkStatus: "passed",
				outcome: "approved",
			},
			{
				id: "rep-run-3",
				rep: 3,
				ts: "2026-12-03T10:03:00.000Z",
				retained: 54,
				dropped: 8,
				merged: 22,
				keepNum: 7,
				keepDen: 10,
				checkStatus: "failed",
				outcome: "exhausted",
			},
		] as const;

		for (const r of reps) {
			await writer.execute({
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, matrix_id, variant_json, input_hash, resolved_policy_json, started_at, finished_at)
				      VALUES (?, ?, ?, 'full', 'done', 'ds.json', ?, ?, 'in', '{}', ?, ?)`,
				args: [
					r.id,
					hash,
					probeId,
					matrixId,
					JSON.stringify({ rep: r.rep }),
					r.ts,
					r.ts,
				],
			});
			await writer.execute({
				sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
				args: [
					r.id,
					JSON.stringify({ items: [{ code: "c1", label: "Alpha" }] }),
				],
			});
			// Alphabetically sorted keys (like stableStringify) where "dropped" comes before "retained"!
			await writer.execute({
				sql: `INSERT INTO metrics (run_id, name, value_json) VALUES
				      (?, 'retainedScalar', ?),
				      (?, 'keepRatio', ?),
				      (?, 'actionDist', ?),
				      (?, 'stageFunnel', ?),
				      (?, 'scoreStats', ?),
				      (?, 'summaryCounts', ?)`,
				args: [
					r.id,
					JSON.stringify(r.retained),
					r.id,
					JSON.stringify({
						value: r.keepNum / r.keepDen,
						numerator: r.keepNum,
						denominator: r.keepDen,
					}),
					r.id,
					JSON.stringify({
						total: r.keepDen,
						counts: { keep: r.keepNum, drop: r.keepDen - r.keepNum },
					}),
					r.id,
					JSON.stringify({
						stages: [
							{ stage: "raw", value: 100 },
							{ stage: "kept", value: r.retained },
						],
					}),
					r.id,
					JSON.stringify({
						count: 10,
						sum: 8,
						mean: r.keepNum / 10,
						min: 0.5,
						p50: 0.8,
						p95: 0.95,
						max: 0.99,
					}),
					r.id,
					JSON.stringify({
						dropped: r.dropped,
						merged: r.merged,
						outcome: r.outcome,
						retained: r.retained,
					}),
				],
			});
			await writer.execute({
				sql: "INSERT INTO checks (check_id, run_id, name, status, details_json) VALUES (?, ?, 'valid-decisions', ?, '{\"total\":10}')",
				args: [`chk-${r.id}`, r.id, r.checkStatus],
			});
		}

		// Persist run_golden for rep-run-1 and matrix report for stab-matrix-explain
		await writer.execute({
			sql: "INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at) VALUES ('rep-run-1', 'run_golden', ?, 'fp-rg', ?, '2026-12-03T10:05:00.000Z')",
			args: [
				probeId,
				JSON.stringify({
					runId: "rep-run-1",
					probeId,
					goldenTarget: "golden_set: gset",
					embeddingModel: null,
					totals: {
						golden: 1,
						matched: 1,
						missing: 0,
						runItems: 1,
						runOnlyClusters: 0,
						runOnlyLinked: 0,
					},
					fields: [],
					rows: [],
					runOnly: [],
					partition: null,
				}),
			],
		});

		const matrixPayload: StabilityReportPayload = {
			schemaVersion: 1,
			report: {
				itemsTotal: 1,
				stableCount: 1,
				flakyCount: 0,
				passAt1: 1,
				passAtM: 1,
				gap: 0,
				meanPairwiseSimilarity: 1,
				identicalPairs: 3,
				totalPairs: 3,
				fieldStability: [],
				infra: {
					runs: 3,
					done: 3,
					error: 0,
					totalCost: 0,
					retries: 0,
					errorAttempts: 0,
					runawayAttempts: 0,
				},
			} as unknown as StabilityReportPayload["report"],
			goldenItems: [],
			itemAnalysis: [],
			itemsByRun: {
				"rep-run-1": [],
				"rep-run-2": [],
				"rep-run-3": [],
			},
			display: {
				itemSetup: {
					item: "items",
					id: "normalizeText(identity(fields))",
				},
				comparisonRule: "exact & normalized",
				customMatch: false,
				fieldRules: { code: "exact", label: "normalized" },
				fieldThresholds: { code: 1, label: 1 },
				fieldDescriptions: { code: "exact", label: "normalized" },
			},
		};
		await writer.execute({
			sql: "INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at) VALUES (?, 'matrix', ?, 'fp-mat', ?, '2026-12-03T10:06:00.000Z')",
			args: [matrixId, probeId, JSON.stringify(matrixPayload)],
		});
	} finally {
		writer.close();
	}

	const client = await createPlatformReadDb(dbUrl);
	const app = createApiApp({
		client,
		dbUrl,
		cwd: dir,
		probes: new Map([[probeId, { definition: liveProbe, dir: "explain" }]]),
		probeErrors: [],
		config: undefined,
		probeDir: dir,
	});
	try {
		// 1. /api/probes/:id/definition exposes metrics[], check rules, and identitySource
		const defRes = await app.request(`/api/probes/${probeId}/definition`);
		assert.equal(defRes.status, 200);
		const defBody = await defRes.json();
		assert.equal(
			defBody.identitySource,
			"`${String(fields.code)}:${String(fields.label)}`",
		);
		assert.equal(
			defBody.checks[0]?.rule,
			"for all in result.decisions (key: decision.imageId): decision.valid",
		);
		assert.equal(defBody.metrics?.length, 6);

		// 2. /api/runs/:id propagates formula & desc AND live checks.json headlineKey ("Retained: 53", never "Dropped: 9"!)
		const runRes = await app.request("/api/runs/rep-run-1");
		assert.equal(runRes.status, 200);
		const runBody = await runRes.json();
		assert.equal(runBody.headline.label, "Retained");
		assert.equal(runBody.headline.value, 53);
		assert.equal(runBody.headline.source, "summaryCounts.retained");
		const keepRatioMetric = runBody.metrics.find(
			(m: { name: string }) => m.name === "keepRatio",
		);
		assert.equal(
			keepRatioMetric?.formula,
			'count(result.decisions where d.action === "keep") / count(result.decisions)',
		);
		assert.equal(keepRatioMetric?.desc, undefined);
		assert.equal(
			runBody.checkResults[0]?.info.details,
			"total",
			"check details shape must never leak internal SQLite column prefix details_json:",
		);
		assert.equal(
			runBody.goldenReport?.resolvedIdentity,
			"normalizeText(identity(fields))",
		);
		assert.equal(
			runBody.goldenReport?.identitySource,
			"`${String(fields.code)}:${String(fields.label)}`",
		);

		// 3. /api/matrix/:id aggregates probeMetrics (scalar, ratio, distribution, recordFields) & probeChecks
		const matRes = await app.request(`/api/matrix/${matrixId}`);
		assert.equal(matRes.status, 200);
		const matBody = await matRes.json();
		assert.equal(
			matBody.matchingRules.identitySource,
			"`${String(fields.code)}:${String(fields.label)}`",
		);
		// Matrix run rows ALSO pick up checks.json headlineKey ("Retained", not "Dropped")!
		assert.equal(matBody.runs[0]?.headline.label, "Retained");
		assert.equal(matBody.runs[0]?.headline.value, 53);

		assert.equal(matBody.probeChecks?.length, 1);
		assert.deepEqual(matBody.probeChecks[0], {
			name: "valid-decisions",
			desc: "Every item satisfies the predicate",
			rule: "for all in result.decisions (key: decision.imageId): decision.valid",
			threshold: "0 violations",
			evaluatedRuns: 3,
			passedRuns: 2,
			failedRuns: 1,
			skippedRuns: 0,
			byRun: [
				{ rep: 1, runId: "rep-run-1", status: "passed" },
				{ rep: 2, runId: "rep-run-2", status: "passed" },
				{ rep: 3, runId: "rep-run-3", status: "failed" },
			],
		});

		const scalarSum = matBody.probeMetrics?.find(
			(m: { name: string }) => m.name === "retainedScalar",
		);
		assert.equal(scalarSum?.formula, "result.retained");
		assert.equal(scalarSum?.scalar?.evaluatedRuns, 3);
		assert.equal(scalarSum?.scalar?.min, 49);
		assert.equal(scalarSum?.scalar?.p50, 53);
		assert.equal(scalarSum?.scalar?.max, 54);
		assert.equal(scalarSum?.scalar?.targetMetRuns, 2);

		const ratioSum = matBody.probeMetrics?.find(
			(m: { name: string }) => m.name === "keepRatio",
		);
		assert.equal(ratioSum?.ratio?.numeratorSum, 21);
		assert.equal(ratioSum?.ratio?.denominatorSum, 30);
		assert.equal(ratioSum?.ratio?.pooledValue, 0.7);
		assert.equal(ratioSum?.ratio?.targetMetRuns, 2);

		const distSum = matBody.probeMetrics?.find(
			(m: { name: string }) => m.name === "actionDist",
		);
		assert.equal(distSum?.distribution?.totalMean, 10);
		assert.deepEqual(distSum?.distribution?.buckets, [
			{ key: "keep", mean: 7, min: 6, max: 8, share: 0.7 },
			{ key: "drop", mean: 3, min: 2, max: 4, share: 0.3 },
		]);

		const funnelSum = matBody.probeMetrics?.find(
			(m: { name: string }) => m.name === "stageFunnel",
		);
		assert.deepEqual(funnelSum?.funnel?.stages, [
			{ stage: "raw", mean: 100, min: 100, max: 100 },
			{ stage: "kept", mean: 52, min: 49, max: 54 },
		]);

		const statsSum = matBody.probeMetrics?.find(
			(m: { name: string }) => m.name === "scoreStats",
		);
		assert.equal(statsSum?.stats?.countMean, 10);
		assert.equal(statsSum?.stats?.min, 0.5);
		assert.equal(statsSum?.stats?.max, 0.99);

		const recSum = matBody.probeMetrics?.find(
			(m: { name: string }) => m.name === "summaryCounts",
		);
		assert.equal(recSum?.headlineKey, "retained");
		// headlineKey ("retained") leads recordFields.numeric despite alphabetical "dropped" in JSON!
		assert.equal(recSum?.recordFields?.numeric[0]?.key, "retained");
		assert.equal(recSum?.recordFields?.numeric[0]?.p50, 53);
		assert.deepEqual(recSum?.recordFields?.categorical, [
			{ key: "outcome", counts: { approved: 2, exhausted: 1 } },
		]);
	} finally {
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("probe revisions: definition excludes historical ghost metrics, matrix omits 0-run ghost metrics, single primary enforced, and empty check details never leak details_json", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "api-ghost-metrics-"));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const writer = await createPlatformDb(dbUrl);
	const probeId = "probe.revisions";
	const matrixId = "stab-rev-old";
	const oldHash = "hash-rev-v1";
	const currentHash = "hash-rev-v2";

	const liveProbe: ProbeDefinition = {
		id: probeId,
		version: 2,
		sourceHash: currentHash,
		evaluate: evaluateProbe<{ currentCount: number }>({
			checks: [
				{
					name: "pass-no-details",
					desc: "Always passes without details payload",
					rule: "true",
					threshold: "0 failures",
					run: () => ({ status: "passed" }),
				},
			],
			metrics: [
				metric.errorRate(),
				metric.scalar({
					name: "currentPrimaryMetric",
					primary: true,
					unit: "count",
					value: ({ result }) => result.currentCount,
				}),
			],
		}),
	};

	try {
		// Persisted older snapshot v1 had legacyPrimaryMetric as primary: true
		await writer.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json, created_at) VALUES (?, 'probe', ?, '1', ?, '2026-12-03T08:00:00.000Z')",
			args: [
				oldHash,
				probeId,
				JSON.stringify({
					id: probeId,
					version: "1",
					contract: {
						checks: [
							{
								name: "pass-no-details",
								desc: "Old",
								rule: "true",
								threshold: "0",
							},
						],
						metrics: [
							{ name: "errorRate", kind: "ratio", unit: "ratio" },
							{
								name: "legacyPrimaryMetric",
								kind: "scalar",
								unit: "count",
								primary: true,
							},
						],
					},
				}),
			],
		});
		// Historical matrix run executed under oldHash recorded ONLY legacyPrimaryMetric (NOT currentPrimaryMetric!)
		await writer.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, matrix_id, variant_json, input_hash, resolved_policy_json, started_at, finished_at)
			      VALUES ('hist-run-1', ?, ?, 'full', 'done', 'ds.json', ?, '{"rep":1}', 'in', '{}', '2026-12-03T08:01:00.000Z', '2026-12-03T08:02:00.000Z')`,
			args: [oldHash, probeId, matrixId],
		});
		await writer.execute({
			sql: "INSERT INTO metrics (run_id, name, value_json) VALUES ('hist-run-1', 'errorRate', '{\"value\":0,\"total\":5,\"failed\":0}'), ('hist-run-1', 'legacyPrimaryMetric', '42')",
		});
		await writer.execute({
			sql: "INSERT INTO checks (check_id, run_id, name, status, details_json) VALUES ('chk-empty-1', 'hist-run-1', 'pass-no-details', 'passed', NULL)",
		});

		// Second run recorded BOTH legacyPrimaryMetric and currentPrimaryMetric
		await writer.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json, started_at, finished_at)
			      VALUES ('dual-run-2', ?, ?, 'smoke', 'done', 'ds.json', 'in', '{}', '2026-12-03T09:01:00.000Z', '2026-12-03T09:02:00.000Z')`,
			args: [oldHash, probeId],
		});
		await writer.execute({
			sql: "INSERT INTO metrics (run_id, name, value_json) VALUES ('dual-run-2', 'legacyPrimaryMetric', '40'), ('dual-run-2', 'currentPrimaryMetric', '45')",
		});
		await writer.execute({
			sql: "INSERT INTO checks (check_id, run_id, name, status, details_json) VALUES ('chk-empty-2', 'dual-run-2', 'pass-no-details', 'passed', NULL)",
		});
	} finally {
		writer.close();
	}

	const client = await createPlatformReadDb(dbUrl);
	const app = createApiApp({
		client,
		dbUrl,
		cwd: dir,
		probes: new Map([[probeId, { definition: liveProbe, dir: "rev" }]]),
		probeErrors: [],
		config: undefined,
		probeDir: dir,
	});
	try {
		// 1. Definition endpoint returns ONLY current probe declared metrics (no legacyPrimaryMetric ghost) and no details_json: (none)
		const defBody = await (
			await app.request(`/api/probes/${probeId}/definition`)
		).json();
		assert.deepEqual(
			defBody.metrics.map((m: { name: string }) => m.name),
			["errorRate", "currentPrimaryMetric"],
		);
		assert.equal(
			defBody.metrics.filter((m: { primary?: boolean }) => m.primary === true)
				.length,
			1,
		);
		assert.equal(defBody.checks[0]?.details, "");

		// 2. Historical matrix omits 0-run currentPrimaryMetric ghost card and keeps single primary on legacyPrimaryMetric
		const matBody = await (await app.request(`/api/matrix/${matrixId}`)).json();
		assert.deepEqual(
			matBody.probeMetrics.map((m: { name: string }) => m.name),
			["errorRate", "legacyPrimaryMetric"],
		);
		assert.equal(
			matBody.probeMetrics.every(
				(m: { evaluatedRuns: number }) => m.evaluatedRuns > 0,
			),
			true,
		);
		assert.equal(
			matBody.probeMetrics.filter(
				(m: { primary?: boolean }) => m.primary === true,
			).length,
			1,
		);
		assert.equal(
			matBody.probeMetrics.find(
				(m: { name: string }) => m.name === "legacyPrimaryMetric",
			)?.primary,
			true,
		);

		// 3. Run that recorded BOTH legacy and live primary metrics exposes ONLY ONE primary: true (currentPrimaryMetric)
		const dualRunBody = await (
			await app.request("/api/runs/dual-run-2")
		).json();
		const primaries = dualRunBody.metrics.filter(
			(m: { primary?: boolean }) => m.primary === true,
		);
		assert.equal(primaries.length, 1);
		assert.equal(primaries[0]?.name, "currentPrimaryMetric");
		assert.equal(dualRunBody.checkResults[0]?.info.details, "");
	} finally {
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("POST /api/recompute refreshes probe.evaluate on non-Golden runs, Golden runs, and matrices with live contract metadata fallback on historical probe_hash", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "api-eval-recompute-"));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const writer = await createPlatformDb(dbUrl);
	const probeId = "probe.non-golden-eval";
	const oldHash = "hash-old-snapshot-v1";
	const matrixId = "stab-non-golden-1";

	type EvalRes = { records: Array<{ id: string; score: number; ok: boolean }> };
	const liveNoGoldenProbe: ProbeDefinition = {
		id: probeId,
		version: 2,
		sourceHash: "src-v2",
		// Even though stability declares an embedding field, non-golden single-run
		// evaluate recompute must NOT be blocked when no embedder is configured!
		stability: {
			items: (raw) =>
				((raw as EvalRes).records ?? []).map((r) => ({
					id: r.id,
					label: r.id,
				})),
			identity: "id",
			fields: {
				id: "exact",
				label: "embedding",
			},
		},
		evaluate: evaluateProbe<EvalRes>({
			checks: [
				check.everyItem({
					name: "all-records-valid",
					desc: "Every emitted record passes the ok invariant",
					items: ({ result }) => result.records,
					key: (r) => r.id,
					where: (r) => r.ok,
				}),
			],
			metrics: [
				metric.scalar({
					name: "meanRecordScore",
					desc: "Average score across emitted records",
					unit: "ratio",
					polarity: "higher",
					target: { min: 0.8 },
					primary: true,
					items: ({ result }) => result.records,
					of: (r) => r.score,
					reduce: "mean",
				}),
			],
		}),
	};

	try {
		// Persisted v1 historical snapshot had EMPTY contract (predates all-records-valid & meanRecordScore!)
		await writer.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json, created_at) VALUES (?, 'probe', ?, '1', ?, '2026-12-01T10:00:00.000Z')",
			args: [
				oldHash,
				probeId,
				JSON.stringify({
					id: probeId,
					version: "1",
					contract: { checks: [], metrics: [] },
				}),
			],
		});

		for (const [idx, runId, scores] of [
			[1, "ng-run-1", [0.85, 0.95]],
			[2, "ng-run-2", [0.75, 0.85]],
		] as const) {
			await writer.execute({
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, matrix_id, variant_json, input_hash, resolved_policy_json, started_at, finished_at)
				      VALUES (?, ?, ?, 'full', 'done', 'ds.json', ?, ?, 'in', '{}', ?, ?)`,
				args: [
					runId,
					oldHash,
					probeId,
					matrixId,
					JSON.stringify({ rep: idx }),
					`2026-12-01T10:0${idx}:00.000Z`,
					`2026-12-01T10:0${idx}:30.000Z`,
				],
			});
			await writer.execute({
				sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
				args: [
					runId,
					JSON.stringify({
						records: scores.map((score, i) => ({
							id: `rec-${i + 1}`,
							score,
							ok: true,
						})),
					}),
				],
			});
			// Seed an old obsolete metric before recompute
			await writer.execute({
				sql: "INSERT INTO metrics (run_id, name, value_json) VALUES (?, 'staleOldMetric', '1')",
				args: [runId],
			});
		}
	} finally {
		writer.close();
	}

	const client = await createPlatformReadDb(dbUrl);
	const ctx: ApiContext = {
		client,
		dbUrl,
		cwd: dir,
		probes: new Map([
			[probeId, { definition: liveNoGoldenProbe, dir: "non-golden" }],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: dir,
	};
	const app = createApiApp(ctx);

	try {
		// 1. Non-golden run detail has freshness === null (no misleading not_computed banner)
		const beforeDetail = await (await app.request("/api/runs/ng-run-1")).json();
		assert.equal(beforeDetail.golden.bound, false);
		assert.equal(beforeDetail.freshness, null);

		// 2. Probe-level POST /api/recompute on a non-Golden probe resolves latest done run (ng-run-2) and succeeds (200) without embedder!
		const probeRecomp = await postRecompute(app, {
			reportKind: "run_golden",
			id: probeId,
		});
		assert.equal(probeRecomp.status, 200);
		const probeRecompBody = await probeRecomp.json();
		assert.equal(probeRecompBody.id, "ng-run-2");
		assert.equal(probeRecompBody.state, "fresh");

		// 3. Explicit runId POST /api/recompute on non-Golden run ng-run-1 refreshes checks & metrics!
		const runRecomp = await postRecompute(app, {
			reportKind: "run_golden",
			id: "ng-run-1",
		});
		assert.equal(runRecomp.status, 200);

		// 4. Historical run ng-run-1 (under oldHash!) displays full live contract metadata (desc, formula, polarity, target, unit, check desc/rule/threshold)
		const afterDetail = await (await app.request("/api/runs/ng-run-1")).json();
		assert.equal(afterDetail.metrics.length, 1);
		const m = afterDetail.metrics[0];
		assert.equal(m.name, "meanRecordScore");
		assert.ok(Math.abs(m.value - 0.9) < 1e-9);
		assert.equal(m.desc, "Average score across emitted records");
		assert.equal(typeof m.formula, "string");
		assert.ok(m.formula.length > 0);
		assert.equal(m.polarity, "higher");
		assert.deepEqual(m.target, { min: 0.8 });
		assert.equal(m.unit, "ratio");
		assert.equal(m.primary, true);

		assert.equal(afterDetail.checkResults.length, 1);
		assert.equal(afterDetail.checkResults[0].name, "all-records-valid");
		assert.equal(afterDetail.checkResults[0].status, "passed");
		assert.equal(
			afterDetail.checkResults[0].info.desc,
			"Every emitted record passes the ok invariant",
		);
		assert.doesNotMatch(
			afterDetail.checkResults[0].info.desc,
			/not persisted/i,
		);

		// 5. Matrix recompute (with embedder configured for stability) refreshes all member runs and populates probeMetrics & probeChecks metadata
		ctx.config = {
			resources: {
				embedder: Object.assign(
					async (texts: string[]) => texts.map((t) => [t.length, 1]),
					{ model: "stub-embed-v1" },
				),
			},
		};
		// Modify ng-run-2's metric to stale value first so matrix recompute proves it re-evaluates member runs
		const tmpWriter = await createPlatformDb(dbUrl);
		await tmpWriter.execute(
			"UPDATE metrics SET value_json = '0.1' WHERE run_id = 'ng-run-2' AND name = 'meanRecordScore'",
		);
		tmpWriter.close();

		const matRecomp = await postRecompute(app, {
			reportKind: "matrix",
			id: matrixId,
		});
		assert.equal(matRecomp.status, 200);

		const matBody = await (await app.request(`/api/matrix/${matrixId}`)).json();
		assert.equal(matBody.probeMetrics?.length, 1);
		assert.equal(matBody.probeMetrics[0].name, "meanRecordScore");
		assert.equal(
			matBody.probeMetrics[0].desc,
			"Average score across emitted records",
		);
		assert.equal(matBody.probeMetrics[0].polarity, "higher");
		assert.deepEqual(matBody.probeMetrics[0].target, { min: 0.8 });
		assert.equal(matBody.probeMetrics[0].unit, "ratio");
		assert.ok(Math.abs(matBody.probeMetrics[0].scalar.mean - 0.85) < 1e-9);
		assert.equal(matBody.probeMetrics[0].scalar.targetMetRuns, 2);

		assert.equal(matBody.probeChecks?.length, 1);
		assert.equal(matBody.probeChecks[0].name, "all-records-valid");
		assert.equal(
			matBody.probeChecks[0].desc,
			"Every emitted record passes the ok invariant",
		);
		assert.equal(matBody.probeChecks[0].passedRuns, 2);
	} finally {
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("unit test files (*.test.ts, *.spec.ts, *.d.ts) do not dirty probe sourceHash and refreshApiProbeState syncs in-memory sourceHash after disk changes", async () => {
	const rootDir = mkdtempSync(path.join(tmpdir(), "api-sourcehash-"));
	const probeFolder = path.join(rootDir, "sample-probe");
	mkdirSync(probeFolder, { recursive: true });
	try {
		const probeTs = path.join(probeFolder, "probe.ts");
		writeFileSync(probeTs, "export const probe = { id: 'sample.probe' };\n");
		utimesSync(probeTs, PAST, PAST);

		const baseHash = await computeProbeSourceHash(probeFolder, {});
		// Adding or editing *.test.ts, *.spec.ts, *.d.ts, or __tests__/* must NOT change sourceHash or mtime freshness
		const testFile = path.join(probeFolder, "sample-probe.test.ts");
		writeFileSync(testFile, "import { test } from 'node:test';\n");
		utimesSync(testFile, FUTURE, FUTURE);
		writeFileSync(path.join(probeFolder, "types.d.ts"), "export type X = 1;\n");
		mkdirSync(path.join(probeFolder, "__tests__"), { recursive: true });
		writeFileSync(
			path.join(probeFolder, "__tests__", "helper.ts"),
			"export const x = 1;\n",
		);

		const afterTestEditHash = await computeProbeSourceHash(probeFolder, {});
		assert.equal(afterTestEditHash, baseHash);

		const staleReasonsWithNewTest = await buildStaleReasons("stale", {
			computedAt: COMPUTED_AT,
			probeDir: probeFolder,
		});
		assert.equal(
			staleReasonsWithNewTest?.some((r) =>
				r.includes("probe source changed after computation"),
			),
			false,
		);

		// When a real runtime .ts file changes on disk, refreshApiProbeState updates ctx.probes sourceHash
		writeFileSync(
			path.join(probeFolder, "helper.ts"),
			"export const helper = 42;\n",
		);
		const updatedRuntimeHash = await computeProbeSourceHash(probeFolder, {});
		assert.notEqual(updatedRuntimeHash, baseHash);

		const dummyClient = await createPlatformDb(":memory:");
		try {
			const fakeCtx: ApiContext = {
				client: dummyClient,
				probes: new Map([
					[
						"sample.probe",
						{
							definition: {
								id: "sample.probe",
								version: 1,
								sourceHash: baseHash,
							} as ProbeDefinition,
							dir: "sample-probe",
						},
					],
				]),
				probeErrors: [],
				config: undefined,
				probeDir: rootDir,
				dbUrl: ":memory:",
			};
			await refreshApiProbeState(fakeCtx, "sample.probe");
			assert.equal(
				fakeCtx.probes.get("sample.probe")?.definition.sourceHash,
				updatedRuntimeHash,
			);
		} finally {
			dummyClient.close();
		}
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});
