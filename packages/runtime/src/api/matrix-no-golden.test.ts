/**
 * no-golden honesty (owner @106: «будет ли интерфейс работать для матрицы,
 * когда нету golden dataset?»). The mapper must NOT fabricate reference
 * measurements when no goldenReport was persisted:
 *   goldenRepeatability → null, per-run coverage → null, neverCount → null,
 *   headline WITHOUT blind/never-found/repeatability clauses + an explicit
 *   «no reference bound — between-run stability only» note, issues flaky-only.
 * With a goldenReport the output is BYTE-IDENTICAL to the prior form (the
 * 2200/231835/232109 showcase must not move).
 *
 * §6 fail-before/pass-after: the no-golden assertions below are the fault
 * target — against the ORIGINAL mapper (zero-fill) they go RED; the mutant
 * «mapper again returns 0 instead of null» is killed by the null-asserts.
 * Controlled temp journal, exact-field probes (no embedder, no real runs).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import type { StabilityReport } from "@aqven/shared";
import { readStabilityReportMeta } from "../lifecycle";
import type { StabilityReportPayload } from "../lifecycle";
import type { ProbeDefinition } from "../runtime";
import { toStabilityItem } from "../stability";
import type { ApiContext } from "./context";
import { lifecycleCtx } from "./context";
import { buildFieldsData } from "./matrix";
import { createApiApp } from "./routes";

const NG_PROBE = "test.no-golden";
const G_PROBE = "test.with-golden";
const NG_MATRIX = "mx-no-golden";
const G_MATRIX = "mx-with-golden";
const P_MATRIX = "mx-parallel-reps";

function spec(): NonNullable<ProbeDefinition["stability"]> {
	return {
		items: (result) => (result as { items: Record<string, unknown>[] }).items,
		identity: "name",
		fields: { name: "exact", kind: "exact", group: "exact" },
	};
}

/** Build a controlled matrix payload. `withGolden` toggles the reference side
 *  (goldenReport + blind itemAnalysis entries); the run-universe is identical.
 *  `ids` are the REAL journal run ids so coverage cells align with the rows. */
function payload(
	withGolden: boolean,
	ids: [string, string],
	parallelReps?: number,
): StabilityReportPayload {
	const alpha = toStabilityItem({ name: "alpha", kind: "zone", group: "g1" });
	const beta = toStabilityItem({ name: "beta", kind: "zone", group: "g1" });
	const gamma = toStabilityItem({ name: "gamma", kind: "zone", group: "g2" });
	const cells = (present1: boolean, present2: boolean, item: typeof alpha) => [
		{
			runId: ids[0],
			state: present1 ? ("present" as const) : ("absent" as const),
			...(present1 ? { item } : {}),
		},
		{
			runId: ids[1],
			state: present2 ? ("present" as const) : ("absent" as const),
			...(present2 ? { item } : {}),
		},
	];
	const flakyAlpha = {
		id: alpha.id,
		text: "alpha",
		kind: "flaky" as const,
		target: alpha,
		present: 2,
		runs: 2,
		cells: cells(true, true, alpha),
	};
	const flakyBeta = {
		id: beta.id,
		text: "beta",
		kind: "flaky" as const,
		target: beta,
		present: 1,
		runs: 2,
		cells: cells(true, false, beta),
		nearestScore: 0.7,
		problemField: "name",
		threshold: 0.85,
	};
	const blind = withGolden
		? [
				{
					id: alpha.id,
					text: "alpha",
					kind: "blind" as const,
					target: alpha,
					present: 2,
					runs: 2,
					cells: cells(true, true, alpha),
				},
				{
					id: beta.id,
					text: "beta",
					kind: "blind" as const,
					target: beta,
					present: 1,
					runs: 2,
					cells: cells(true, false, beta),
					nearestScore: 0.7,
					problemField: "name",
					threshold: 0.85,
				},
				{
					id: gamma.id,
					text: "gamma",
					kind: "blind" as const,
					target: gamma,
					present: 0,
					runs: 2,
					cells: cells(false, false, gamma),
					nearestScore: 0.4,
					problemField: "name",
					threshold: 0.85,
				},
			]
		: [];
	return {
		schemaVersion: 1,
		...(parallelReps ? { parallelReps } : {}),
		report: {
			passAt1: 0.75,
			passAtM: 0.5,
			gap: 0.25,
			itemsTotal: 3,
			stableCount: 1,
			flakyCount: 2,
			// Distinct from the blind-derived «never» (1): verifies the mapper
			// returns the true blind-golden never count (1), not rep.neverCount (7).
			neverCount: 7,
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
		...(withGolden
			? {
					goldenReport: {
						items: [
							{ id: alpha.id, text: "alpha", present: 2, runs: 2 },
							{ id: beta.id, text: "beta", present: 1, runs: 2 },
							{ id: gamma.id, text: "gamma", present: 0, runs: 2 },
						],
						allRunsRate: 0.5,
						meanCoverage: 0.75,
						minCoverage: 0.5,
						maxCoverage: 1,
						flaky: [{ id: beta.id, text: "beta", present: 1, runs: 2 }],
					},
				}
			: {}),
		itemsByRun: { [ids[0]]: [alpha, beta], [ids[1]]: [alpha] },
		goldenItems: withGolden ? [alpha, beta, gamma] : [],
		itemAnalysis: [...blind, flakyAlpha, flakyBeta],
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

interface Fixture {
	ctx: ApiContext;
	app: ReturnType<typeof createApiApp>;
	close: () => void;
}

async function fixture(): Promise<Fixture> {
	const root = mkdtempSync(path.join(tmpdir(), "matrix-ng-"));
	const dbPath = path.join(root, "platform.db");
	const goldenFile = path.join(root, "golden.json");
	const probeDir = path.join(root, "probes");
	mkdirSync(path.join(probeDir, "ng"), { recursive: true });
	mkdirSync(path.join(probeDir, "g"), { recursive: true });
	writeFileSync(
		path.join(probeDir, "ng", "probe.ts"),
		"export const probe = {};",
	);
	writeFileSync(
		path.join(probeDir, "g", "probe.ts"),
		"export const probe = {};",
	);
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
	const writer = await createPlatformDb(`file:${dbPath}`);
	const ngDef: ProbeDefinition = {
		id: NG_PROBE,
		version: 1,
		description: "no golden",
		stability: spec(),
	};
	const gDef: ProbeDefinition = {
		id: G_PROBE,
		version: 1,
		description: "with golden",
		golden: { file: goldenFile },
		stability: spec(),
	};
	for (const [probeId, matrixId, hash] of [
		[NG_PROBE, NG_MATRIX, "ng-hash"],
		[G_PROBE, G_MATRIX, "g-hash"],
		[G_PROBE, P_MATRIX, "g-hash"],
	] as const) {
		await writer.execute({
			sql: "INSERT OR IGNORE INTO definitions (hash, kind, id, version, content_json, created_at) VALUES (?, 'probe', ?, '1', '{}', '2026-11-23T21:00:00.000Z')",
			args: [hash, probeId],
		});
		for (const [runId, startedAt] of [
			["r1", "2026-11-23T21:25:20.977Z"],
			["r2", "2026-11-23T21:23:53.430Z"],
		] as const) {
			const rid = `${matrixId}:${runId}`;
			await writer.execute({
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, matrix_id, variant_json, input_hash, model_requested, resolved_policy_json, started_at, finished_at)
				      VALUES (?, ?, ?, 'full', 'done', 'datasets/test.json', ?, ?, 'input-hash', 'model-v1', '{"concurrency":"max","concurrencyLimit":64,"maxRetries":3,"retry":"standard"}', ?, '2026-11-23T21:26:19.575Z')`,
				args: [
					rid,
					hash,
					probeId,
					matrixId,
					JSON.stringify({ rep: runId === "r1" ? 1 : 2 }),
					startedAt,
				],
			});
			await writer.execute({
				sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
				args: [
					rid,
					JSON.stringify({
						items: [{ name: "alpha", kind: "zone", group: "g1" }],
					}),
				],
			});
			await writer.execute({
				sql: "INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at, finished_at) VALUES (?, ?, 's1', 'func', 'success', ?, '2026-11-23T21:25:21.000Z')",
				args: [`${rid}-s1`, rid, startedAt],
			});
			await writer.execute({
				sql: "INSERT INTO attempts (attempt_id, run_id, step_row_id, stage, agent_name, model_requested, attempt_seq, status, finish_reason, usage_json, duration_ms, started_at) VALUES (?, ?, NULL, 's1', 'agent-v1', 'model-v1', 1, 'ok', 'stop', '{\"inputTokens\":100,\"outputTokens\":10,\"raw\":{\"cost\":0.005}}', 30000, ?)",
				args: [`${rid}-a1`, rid, startedAt],
			});
			await writer.execute({
				sql: "INSERT INTO metrics (run_id, name, value_json) VALUES (?, 'counts', '{\"zones\":2}')",
				args: [rid],
			});
			await writer.execute({
				sql: "INSERT INTO checks (check_id, run_id, name, status, details_json) VALUES (?, ?, 'c1', 'passed', '{\"ok\":true}')",
				args: [`${rid}-c1`, rid],
			});
		}
	}
	writer.close();

	const client = await createPlatformReadDb(`file:${dbPath}`);
	const ctx: ApiContext = {
		client,
		probes: new Map([
			[NG_PROBE, { definition: ngDef, dir: "ng" }],
			[G_PROBE, { definition: gDef, dir: "g" }],
		]),
		probeErrors: [],
		config: undefined,
		probeDir,
		dbUrl: `file:${dbPath}`,
		cwd: root,
	};
	// Persist controlled matrix payloads, then pin the fingerprint to the
	// platform's OWN current computation so the read is fresh (no stale noise).
	const writer2 = await createPlatformDb(`file:${dbPath}`);
	for (const [matrixId, probeId, withGolden, parallelReps] of [
		[NG_MATRIX, NG_PROBE, false, undefined],
		[G_MATRIX, G_PROBE, true, undefined],
		[P_MATRIX, G_PROBE, true, 3],
	] as const) {
		await writer2.execute({
			sql: "INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at) VALUES (?, 'matrix', ?, 'pending', ?, '2026-11-24T10:00:00.000Z')",
			args: [
				matrixId,
				probeId,
				JSON.stringify(
					payload(
						withGolden,
						[`${matrixId}:r1`, `${matrixId}:r2`],
						parallelReps,
					),
				),
			],
		});
		const meta = await readStabilityReportMeta(matrixId, lifecycleCtx(ctx));
		assert.ok(meta.state !== "not_computed", "stored report must be readable");
		await writer2.execute({
			sql: "UPDATE stability_reports SET fingerprint = ?, fingerprint_inputs_json = ? WHERE scope_id = ? AND report_kind = 'matrix'",
			args: [
				meta.currentFingerprint,
				JSON.stringify(meta.currentInputs),
				matrixId,
			],
		});
	}
	writer2.close();
	return { ctx, app: createApiApp(ctx), close: () => client.close() };
}

async function getMatrix(
	app: Fixture["app"],
	id: string,
): Promise<StabilityReport> {
	const res = await app.request(`/api/matrix/${id}`);
	assert.equal(res.status, 200);
	return (await res.json()) as StabilityReport;
}

test("no-golden matrix: reference measurements are null/n/a, never fake zeros", async () => {
	const f = await fixture();
	try {
		const r = await getMatrix(f.app, NG_MATRIX);
		assert.equal(r.freshness.state, "fresh");
		// Mutant target: zero-fill {allRunsRate:0,...} instead of null.
		assert.equal(r.goldenRepeatability, null);
		// Mutant target: {matched:0,total:0} per run instead of null.
		assert.ok(r.runs.length > 0);
		for (const run of r.runs) assert.equal(run.coverage, null);
		// Mutant target: neverCount 0 instead of null.
		assert.equal(r.neverCount, null);
		// Headline carries NO reference-side clause, and says so plainly.
		assert.ok(!r.headline.sentence.includes("blind"));
		assert.ok(!r.headline.sentence.includes("reference items never found"));
		assert.ok(!r.headline.sentence.includes("Reference repeatability"));
		assert.ok(
			r.headline.sentence.includes(
				"No reference bound — between-run stability only",
			),
		);
		assert.ok(r.headline.sentence.includes("flaky"));
		assert.equal(r.headline.links?.[0]?.label, "Review issues");
		// Issues are between-run flaky only — no blind (reference) side.
		assert.ok(r.issues.length > 0);
		assert.ok(r.issues.every((i) => i.kind === "flaky"));
		// Between-run stability itself IS measured (not n/a).
		// R85 canonical run universe: alpha stable + beta diagnosed flaky.
		assert.equal(r.itemsTotal, 2);
		assert.equal(r.flakyCount, 1);
		assert.equal(typeof r.passAtM, "number");
	} finally {
		f.close();
	}
});

test("with-golden matrix: reference output preserved; R85 counts use canonical issues", async () => {
	const f = await fixture();
	try {
		const r = await getMatrix(f.app, G_MATRIX);
		assert.deepEqual(r.goldenRepeatability, {
			allRunsRate: 0.5,
			meanCoverage: 0.75,
			minCoverage: 0.5,
			maxCoverage: 1,
		});
		// coverage derived from blind present cells: r1 finds alpha+beta (2/3),
		// r2 finds alpha only (1/3). Mutant target: nulling these breaks it.
		const byRep = [...r.runs].sort((a, b) => a.rep - b.rep);
		assert.deepEqual(byRep[0]?.coverage, { matched: 2, total: 3 });
		assert.deepEqual(byRep[1]?.coverage, { matched: 1, total: 3 });
		// neverCount returns the true blind-golden never count (1), not stale rep.neverCount (7).
		assert.equal(r.neverCount, 1);
		assert.equal(
			r.headline.sentence,
			"Moderate stability: 1 of 2 items appear in only some runs; 3 issues (2 blind + 1 flaky), 1 reference items never found. Mean presence 75.0%. Reference repeatability 50.0%.",
		);
		assert.equal(r.headline.links?.[0]?.label, "Review blind spots");
		assert.ok(r.issues.some((i) => i.kind === "blind"));
	} finally {
		f.close();
	}
});

/* ---------- owner @148: Fields tab works WITHOUT a golden reference ---------- */

test("no-golden matrix: Fields populated from run clusters, agreement between runs", async () => {
	const f = await fixture();
	try {
		const r = await getMatrix(f.app, NG_MATRIX);
		// Fault target (original mapper): byItem/rawValues EMPTY without golden
		// («Fields 0»). The universe must come from the matcher-aligned runs.
		assert.equal(r.fieldsData.byItem.length, 2);
		assert.equal(r.fieldsData.rawValues.length, 2);
		const alpha = r.fieldsData.rawValues.find((row) => row.name === "alpha");
		const beta = r.fieldsData.rawValues.find((row) => row.name === "beta");
		assert.ok(alpha && beta, "both run clusters are raw-value rows");
		// alpha present in both reps with the same name → 2/2 agree → fraction 1.
		assert.deepEqual(
			alpha?.cells.map((c) => c.value),
			["alpha", "alpha"],
		);
		for (const c of alpha?.cells ?? []) assert.equal(c.passedFraction, 1);
		// beta present in rep 1 only → majority «beta» held by 1 of 2 reps → 0.5.
		// Mutant target: passedFraction = present?1:0 (golden-gate) gives [1,0].
		assert.deepEqual(
			beta?.cells.map((c) => c.value),
			["beta", null],
		);
		for (const c of beta?.cells ?? []) assert.equal(c.passedFraction, 0.5);
		// No reference → no per-cell golden gate key (honest, not invented).
		for (const row of r.fieldsData.rawValues)
			for (const c of row.cells)
				assert.equal(Object.hasOwn(c, "golden"), false);
		// byItem: alpha stable (2/2 agree), beta flaky (1/2 present).
		const byAlpha = r.fieldsData.byItem.find((row) => row.name === "alpha");
		const byBeta = r.fieldsData.byItem.find((row) => row.name === "beta");
		assert.equal(byAlpha?.state, "stable");
		assert.equal(byAlpha?.present, 2);
		assert.equal(byBeta?.state, "flaky");
		assert.equal(byBeta?.present, 1);
		assert.deepEqual(
			byBeta?.cells.map((c) => c.value),
			["beta", null],
		);
	} finally {
		f.close();
	}
});

test("with-golden matrix: rawValues keyed by blind targets; byItem shares canonical issues", async () => {
	const f = await fixture();
	try {
		const r = await getMatrix(f.app, G_MATRIX);
		// rawValues still come from the BLIND (golden) targets — 3 rows, not the
		// 2 run clusters; presence-gate fraction (1/0), never agreement fractions.
		assert.deepEqual(
			r.fieldsData.rawValues.map((row) => row.name),
			["alpha", "beta", "gamma"],
		);
		const beta = r.fieldsData.rawValues.find((row) => row.name === "beta");
		assert.deepEqual(
			beta?.cells.map((c) => [c.value, c.passedFraction]),
			[
				["beta", 1],
				[null, 0],
			],
		);
		const gamma = r.fieldsData.rawValues.find((row) => row.name === "gamma");
		for (const c of gamma?.cells ?? []) assert.equal(c.passedFraction, 0);
		// R85: byItem is the same canonical run universe with/without golden.
		assert.deepEqual(
			r.fieldsData.byItem.map((row) => [row.name, row.state]),
			[
				["alpha", "stable"],
				["beta", "flaky"],
			],
		);
	} finally {
		f.close();
	}
});

test("parallelReps mapper passthrough: K>1 served, K=1/absent stays absent", async () => {
	const f = await fixture();
	try {
		// Additive passthrough (owner @101): the pool launch profile reaches the DTO.
		assert.equal((await getMatrix(f.app, P_MATRIX)).parallelReps, 3);
		// Sequential / pre-pool payloads carry no field → DTO absent (badge hidden,
		// byte-identical showcases). Mutant target: always emitting parallelReps:1.
		assert.equal((await getMatrix(f.app, G_MATRIX)).parallelReps, undefined);
		assert.equal((await getMatrix(f.app, NG_MATRIX)).parallelReps, undefined);
	} finally {
		f.close();
	}
});

test("buildFieldsData no-golden: passedFraction = majority share even when names differ", () => {
	// A single matcher-aligned cluster whose per-rep display names DIFFER:
	// rep1/rep2 «_pool», rep3 «_pool (closed)». Majority «_pool» = 2 of 3 reps.
	const item = (name: string) => toStabilityItem({ name });
	const a = item("_pool");
	const b = item("_pool (closed)");
	const payload: StabilityReportPayload = {
		schemaVersion: 1,
		report: {
			passAt1: 1,
			passAtM: 1,
			gap: 0,
			itemsTotal: 1,
			stableCount: 0,
			flakyCount: 1,
			neverCount: 0,
			flaky: [],
			meanPairwiseSimilarity: 1,
			identicalPairs: 0,
			totalPairs: 1,
			infra: {
				done: 3,
				error: 0,
				retries: 0,
				errorAttempts: 0,
				runawayAttempts: 0,
				totalCost: 0,
				durationMs: null,
			},
		},
		itemsByRun: { r1: [a], r2: [a], r3: [b] },
		goldenItems: [],
		itemAnalysis: [
			{
				id: a.id,
				text: "_pool",
				kind: "flaky",
				target: a,
				present: 3,
				runs: 3,
				cells: [
					{ runId: "r1", state: "present", item: a },
					{ runId: "r2", state: "present", item: a },
					{ runId: "r3", state: "present", item: b },
				],
			},
		],
		display: {
			fieldDescriptions: {},
			fieldRules: {},
			fieldThresholds: {},
			itemSetup: { item: "items", id: "name" },
			comparisonRule: "AND",
			customMatch: false,
		},
	};
	const fields = buildFieldsData(payload);
	const row = fields.rawValues[0];
	assert.ok(row, "no-golden rawValues must not be empty");
	assert.deepEqual(
		row?.cells.map((c) => c.value),
		["_pool", "_pool", "_pool (closed)"],
	);
	// Mutant target: present?1:0 would give [1,1,1]; agreement gives 2/3 everywhere.
	for (const c of row?.cells ?? []) assert.equal(c.passedFraction, 2 / 3);
	// byItem reflects the value disagreement: present 3/3 but NOT all agree → flaky.
	assert.equal(fields.byItem[0]?.present, 3);
	assert.equal(fields.byItem[0]?.state, "flaky");
});

test("matrix error/running reps report coverage: null and durationMs reflects completed runs only", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "matrix-m8-"));
	const dbPath = path.join(root, "platform.db");
	const goldenFile = path.join(root, "golden.json");
	const probeDir = path.join(root, "probes");
	mkdirSync(path.join(probeDir, "m8"), { recursive: true });
	writeFileSync(
		path.join(probeDir, "m8", "probe.ts"),
		"export const probe = {};",
	);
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
	const writer = await createPlatformDb(`file:${dbPath}`);
	const probeId = "probe.m8";
	const matrixId = "matrix-m8";
	const def: ProbeDefinition = {
		id: probeId,
		version: 1,
		golden: { file: goldenFile },
		stability: spec(),
	};
	await writer.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json, created_at) VALUES ('h-m8', 'probe', ?, '1', '{}', '2026-11-23T21:00:00.000Z')",
		args: [probeId],
	});
	// r1 = done (10s), r2 = error (600s), r3 = running (null finished_at)
	await writer.execute({
		sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, matrix_id, variant_json, input_hash, resolved_policy_json, started_at, finished_at)
		      VALUES
		      ('m8:r1', 'h-m8', ?, 'full', 'done', 'd', ?, '{"rep":1}', 'ih', '{}', '2026-11-23T21:00:00.000Z', '2026-11-23T21:00:10.000Z'),
		      ('m8:r2', 'h-m8', ?, 'full', 'error', 'd', ?, '{"rep":2}', 'ih', '{}', '2026-11-23T21:00:00.000Z', '2026-11-23T21:10:00.000Z'),
		      ('m8:r3', 'h-m8', ?, 'full', 'running', 'd', ?, '{"rep":3}', 'ih', '{}', '2026-11-23T21:00:00.000Z', NULL)`,
		args: [probeId, matrixId, probeId, matrixId, probeId, matrixId],
	});
	const client = await createPlatformReadDb(`file:${dbPath}`);
	const ctx: ApiContext = {
		client,
		probes: new Map([[probeId, { definition: def, dir: "m8" }]]),
		probeErrors: [],
		config: undefined,
		probeDir,
		dbUrl: `file:${dbPath}`,
		cwd: root,
	};
	const writer2 = await createPlatformDb(`file:${dbPath}`);
	const p = payload(true, ["m8:r1", "m8:r2"]);
	// Pretend partition had runIds only for completed rep1, while stale stored durationMs included error run.
	p.report.infra.durationMs = { min: 10000, max: 600000, avg: 305000 };
	await writer2.execute({
		sql: "INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at) VALUES (?, 'matrix', ?, 'pending', ?, '2026-11-24T10:00:00.000Z')",
		args: [matrixId, probeId, JSON.stringify(p)],
	});
	const meta = await readStabilityReportMeta(matrixId, lifecycleCtx(ctx));
	assert.ok(meta.state !== "not_computed");
	await writer2.execute({
		sql: "UPDATE stability_reports SET fingerprint = ?, fingerprint_inputs_json = ? WHERE scope_id = ? AND report_kind = 'matrix'",
		args: [
			meta.currentFingerprint,
			JSON.stringify(meta.currentInputs),
			matrixId,
		],
	});
	writer2.close();
	writer.close();
	try {
		const report = await getMatrix(createApiApp(ctx), matrixId);
		const byRep = new Map(report.runs.map((r) => [r.rep, r]));
		assert.deepEqual(byRep.get(1)?.coverage, { matched: 2, total: 3 });
		assert.equal(byRep.get(2)?.coverage, null);
		assert.equal(byRep.get(3)?.coverage, null);
		assert.deepEqual(report.infra.durationMs, {
			total: 10000,
			avg: 10000,
			min: 10000,
			max: 10000,
		});
	} finally {
		client.close();
	}
});
