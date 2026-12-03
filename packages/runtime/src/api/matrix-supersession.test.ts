/**
 * Supersession mapper tests (owner @245): the API keeps superseded runs in
 * the Runs rows (MatrixRunRow.supersededBy → badge) but every aggregate —
 * rollup, byRunCharts, stepStatuses, issues presence, infra — is computed
 * over the ACTIVE runs only. Fixture = the real matrix 0801 lineage.
 * The no-replay control is the approved snapshot of this exact fixture through
 * the real mapper. Only the intentional generic-headline contract migration
 * changed its run/chart shape; every other drift still turns it RED.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import { recomputeStabilityReport } from "../lifecycle";
import type { ProbeDefinition } from "../runtime";
import type { ApiContext } from "./context";
import { loadRunIndex } from "./journal";
import { stabilityReportOf } from "./matrix";

const PROBE_ID = "test.supersession";
const HASH = "hash-supersession-v1";
const COMPUTED_AT = "2026-11-25T09:00:00.000Z";

const R1 = "e90f6e33-1423-4858-9a7a-8e23be639867";
const R2 = "05c260c9-6ec8-4e84-99ae-288c1eb91423";
const R3 = "d61f0571-6ac4-48c8-8415-49cca5bef0eb";
const R4 = "000a7b92-8785-450e-9cd9-049993b303e2";
const MATRIX = "stab-zone.clean-dedup-2026-11-250801";

function definition(): ProbeDefinition {
	return {
		id: PROBE_ID,
		version: 1,
		sourceHash: "source-supersession-v1",
		stability: {
			items: (result) =>
				(result as { ids: string[] }).ids.map((name) => ({ name })),
			fields: { name: "exact" },
		},
	};
}

interface SeedRun {
	id: string;
	rep: number;
	status: string;
	startedAt: string;
	finishedAt: string;
	ids?: string[];
	metricName?: string;
	metricValue?: unknown;
	resumedFrom?: string;
	cost: number;
}

async function seed(
	writer: Client,
	runs: SeedRun[],
	options: { withSecondStep?: boolean; matrixId?: string } = {},
): Promise<void> {
	const matrixId = options.matrixId ?? MATRIX;
	await writer.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES (?, 'probe', ?, '1', '{}')",
		args: [HASH, PROBE_ID],
	});
	for (const run of runs) {
		await writer.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			      matrix_id, model_requested, resolved_policy_json, variant_json, started_at, finished_at, resumed_from)
			      VALUES (?, ?, ?, 'full', ?, 'dataset', 'input', ?, 'model-v1', '{}', ?, ?, ?, ?)`,
			args: [
				run.id,
				HASH,
				PROBE_ID,
				run.status,
				matrixId,
				JSON.stringify({ rep: run.rep }),
				run.startedAt,
				run.finishedAt,
				run.resumedFrom ?? null,
			],
		});
		if (run.ids !== undefined) {
			await writer.execute({
				sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
				args: [run.id, JSON.stringify({ ids: run.ids })],
			});
			await writer.execute({
				sql: "INSERT INTO metrics (run_id, name, value_json) VALUES (?, ?, ?)",
				args: [
					run.id,
					run.metricName ?? "counts",
					JSON.stringify(run.metricValue ?? { zones: run.ids.length }),
				],
			});
		}
		await writer.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, input_json, output_json, started_at, finished_at)
			      VALUES (?, ?, 's1', 'func', 'success', '{}', '{}', ?, ?)`,
			args: [`${run.id}-s1`, run.id, run.startedAt, run.finishedAt],
		});
		if (options.withSecondStep !== false) {
			await writer.execute({
				sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, input_json, output_json, started_at, finished_at)
				      VALUES (?, ?, 's2', 'func', ?, '{}', '{}', ?, ?)`,
				args: [
					`${run.id}-s2`,
					run.id,
					run.status === "error" ? "error" : "success",
					run.startedAt,
					run.finishedAt,
				],
			});
		}
		await writer.execute({
			sql: `INSERT INTO attempts (attempt_id, run_id, step_row_id, stage, agent_name, model_requested,
			      attempt_seq, status, finish_reason, prompt, raw_output, parsed_output, usage_json, duration_ms, started_at)
			      VALUES (?, ?, NULL, 's1', 'agent-v1', 'model-v1', 1, ?, 'stop', 'P', '{}', '{}', ?, 60000, ?)`,
			args: [
				`${run.id}-a1`,
				run.id,
				run.status === "error" ? "error" : "ok",
				JSON.stringify({
					inputTokens: 10,
					outputTokens: 5,
					raw: { cost: run.cost },
				}),
				run.startedAt,
			],
		});
	}
}

function realLineage(): SeedRun[] {
	return [
		{
			id: R3,
			rep: 3,
			status: "error",
			startedAt: "2026-11-25T08:01:56.634Z",
			finishedAt: "2026-11-25T08:04:01.885Z",
			cost: 0.05,
		},
		{
			id: R1,
			rep: 1,
			status: "done",
			startedAt: "2026-11-25T08:01:56.661Z",
			finishedAt: "2026-11-25T08:03:33.593Z",
			ids: ["alpha", "beta"],
			cost: 0.005,
		},
		{
			id: R2,
			rep: 2,
			status: "done",
			startedAt: "2026-11-25T08:01:56.685Z",
			finishedAt: "2026-11-25T08:03:45.576Z",
			ids: ["alpha", "beta"],
			cost: 0.005,
		},
		{
			id: R4,
			rep: 3,
			status: "done",
			startedAt: "2026-11-25T08:49:54.728Z",
			finishedAt: "2026-11-25T08:51:20.203Z",
			ids: ["alpha", "beta", "gamma"],
			resumedFrom: R3,
			cost: 0.005,
		},
	];
}

async function fixture(
	runs: SeedRun[],
	matrixId: string,
	options: { withSecondStep?: boolean } = {},
) {
	const root = mkdtempSync(path.join(tmpdir(), "api-supersession-"));
	const dbPath = path.join(root, "platform.db");
	const writer = await createPlatformDb(`file:${dbPath}`);
	await seed(writer, runs, { ...options, matrixId });
	await recomputeStabilityReport(matrixId, {
		client: writer,
		probes: new Map([[PROBE_ID, { definition: definition() }]]),
	});
	await writer.execute({
		sql: "UPDATE stability_reports SET computed_at = ? WHERE scope_id = ?",
		args: [COMPUTED_AT, matrixId],
	});
	writer.close();
	const client = await createPlatformReadDb(`file:${dbPath}`);
	const ctx: ApiContext = {
		client,
		probes: new Map([
			[PROBE_ID, { definition: definition(), dir: "test-supersession" }],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl: `file:${dbPath}`,
		cwd: root,
	};
	return { ctx, client, close: () => client.close() };
}

test("mapper: superseded row stays listed with supersededBy; aggregates exclude it", async () => {
	const f = await fixture(realLineage(), MATRIX);
	try {
		const report = await stabilityReportOf(
			f.ctx,
			MATRIX,
			await loadRunIndex(f.client),
		);
		assert.ok(report);
		// Rows keep ALL four runs; the superseded one points at its successor.
		assert.equal(report.runs.length, 4);
		const supersededRow = report.runs.find((row) => row.runId === R3);
		assert.equal(supersededRow?.supersededBy, R4);
		assert.equal(supersededRow?.status, "error");
		for (const row of report.runs.filter((row) => row.runId !== R3)) {
			assert.ok(!("supersededBy" in row), `${row.runId} must carry no badge`);
		}
		// Mutant target: without exclusion rollup reads 4 runs / 1 error,
		// charts and step columns carry the superseded rep, issues pad to 4.
		assert.deepEqual(report.rollup, { runs: 3, done: 3, running: 0, error: 0 });
		assert.deepEqual(
			report.byRunCharts.headline.map((headline) => headline.value),
			[2, 2, 3],
		);
		assert.equal(report.byRunCharts.durationS.length, 3);
		assert.equal(report.byRunCharts.costUsd.length, 3);
		for (const step of report.stepStatuses) {
			assert.equal(step.states.length, 3);
			assert.ok(!step.states.includes("error"));
		}
		for (const issue of report.issues) {
			assert.equal(issue.presence.length, 3);
		}
		assert.ok(Math.abs(report.infra.costUsd - 0.015) < 1e-9);
		assert.equal(report.repeatsPlanned, 3);
		assert.equal(report.freshness.state, "fresh");
		assert.equal(report.freshness.staleReasons, undefined);
		// Honest 3-done-rep metrics (same as the derive-level control).
		assert.equal(report.itemsTotal, 3);
		assert.ok(Math.abs(report.passAt1 - 7 / 9) < 1e-9);
		assert.ok(Math.abs(report.passAtM - 2 / 3) < 1e-9);
		assert.equal(report.totalPairs, 3);
	} finally {
		f.close();
	}
});

test("mapper: generic headline label, value and source survive rows and charts", async () => {
	const runs = realLineage().map((run) => ({
		...run,
		metricName: "outputStats",
		metricValue: { accepted: 91, rejected: 3 },
	}));
	const f = await fixture(runs, "matrix-generic-headline");
	try {
		const report = await stabilityReportOf(
			f.ctx,
			"matrix-generic-headline",
			await loadRunIndex(f.client),
		);
		assert.ok(report);
		const active = report.runs.filter((row) => row.supersededBy === undefined);
		for (const row of active) {
			assert.deepEqual(row.headline, {
				label: "Accepted",
				value: 91,
				source: "outputStats.accepted",
			});
			assert.ok(
				!("zones" in row),
				"a generic metric must not be renamed zones",
			);
		}
		assert.deepEqual(report.runs.find((row) => row.runId === R3)?.headline, {
			label: "No metric",
			value: null,
			source: "no metric",
		});
		assert.deepEqual(
			report.byRunCharts.headline,
			active.map((row) => row.headline),
		);
		assert.ok(!("zones" in report.byRunCharts));
	} finally {
		f.close();
	}
});

test("mapper: nested stored JSON gets an honest unsupported headline", async () => {
	const runs = realLineage().map((run) => ({
		...run,
		metricName: "workflow-result",
		metricValue: {
			payload: {
				summaries: [
					{ acceptedRecords: 3 },
					{ acceptedRecords: 91, rejectedRecords: 2 },
				],
			},
		},
	}));
	const f = await fixture(runs, "matrix-changed-headline-shape");
	try {
		const report = await stabilityReportOf(
			f.ctx,
			"matrix-changed-headline-shape",
			await loadRunIndex(f.client),
		);
		assert.ok(report);
		const active = report.runs.filter((row) => row.supersededBy === undefined);
		const expected = { label: "No metric", value: null, source: "no metric" };
		for (const row of active) assert.deepEqual(row.headline, expected);
		assert.deepEqual(
			report.byRunCharts.headline,
			active.map(() => expected),
		);
	} finally {
		f.close();
	}
});

test("mapper: not_computed matrix also badges superseded rows and excludes them from rollup", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "api-supersession-nc-"));
	const dbPath = path.join(root, "platform.db");
	const writer = await createPlatformDb(`file:${dbPath}`);
	await seed(writer, realLineage());
	writer.close();
	const client = await createPlatformReadDb(`file:${dbPath}`);
	try {
		const ctx: ApiContext = {
			client,
			probes: new Map([
				[PROBE_ID, { definition: definition(), dir: "test-supersession" }],
			]),
			probeErrors: [],
			config: undefined,
			probeDir: path.join(root, "probes"),
			dbUrl: `file:${dbPath}`,
			cwd: root,
		};
		const report = await stabilityReportOf(
			ctx,
			MATRIX,
			await loadRunIndex(client),
		);
		assert.ok(report);
		assert.equal(report.freshness.state, "not_computed");
		assert.equal(report.runs.length, 4);
		assert.equal(report.runs.find((row) => row.runId === R3)?.supersededBy, R4);
		assert.deepEqual(report.rollup, { runs: 3, done: 3, running: 0, error: 0 });
		assert.equal(report.byRunCharts.headline.length, 3);
	} finally {
		client.close();
	}
});

/* Approved no-replay control snapshot through the real mapper. The generic
 * headline fields replace the old domain-bound zones fields deliberately;
 * replay-free matrices must otherwise remain byte-identical. */
const CONTROL_SNAPSHOT = {
	id: "matrix-control",
	probeId: "test.supersession",
	title: "Stability run · 25 Nov 2026, 08:00",
	startedAt: "2026-11-25T08:00:00.000Z",
	freshness: {
		state: "fresh",
		computedAt: "2026-11-25T09:00:00.000Z",
		recompute: { available: true },
	},
	golden: { bound: false, kind: "file", deriveStatus: "no_golden_binding" },
	rollup: { runs: 2, done: 2, running: 0, error: 0 },
	headline: {
		tone: "error",
		sentence:
			"Low stability: 2 of 3 items appear in only some runs; 2 issues (2 flaky). Mean presence 66.7%, weakest field name (mean 0.500). No reference bound — between-run stability only.",
		links: [
			{ label: "Review issues", drawer: "issues" },
			{ label: "Inspect name", drawer: "fields" },
		],
	},
	schemaOlderThanSnapshot: false,
	itemsTotal: 3,
	stableCount: 1,
	flakyCount: 2,
	neverCount: null,
	passAt1: 0.6666666666666666,
	passAtM: 0.3333333333333333,
	gap: 0.3333333333333333,
	goldenRepeatability: null,
	meanPairwiseSimilarity: 0.5,
	identicalPairs: 0,
	totalPairs: 1,
	fieldStability: [
		{
			field: "name",
			mean: 0.5,
			presence: 0.6666666666666666,
			rule: "exact",
			method: "exact",
		},
	],
	infra: {
		costUsd: 0.01,
		durationMs: { total: 149000, avg: 74500, min: 60000, max: 89000 },
		retries: 0,
		errorAttempts: 0,
		runawayAttempts: 0,
		model: "model-v1",
		datasetLabel: "dataset",
	},
	matchingRules: {
		identity: "join of all fields (runtime default)",
		comparison:
			"match = AND across all declared fields; pairwise = mean applicable-field similarity (both-missing = n/a)",
		gates: [
			{
				field: "name",
				type: "exact",
				threshold: 1,
				rule: "exact string equality",
				method: "exact",
			},
		],
	},
	probeMetrics: [
		{
			name: "counts",
			evaluatedRuns: 2,
			recordFields: {
				numeric: [
					{
						key: "zones",
						mean: 2,
						min: 2,
						p50: 2,
						max: 2,
					},
				],
				categorical: [],
			},
		},
	],
	repeatsPlanned: 2,
	runs: [
		{
			runId: "run-1",
			rep: 1,
			status: "done",
			headline: { label: "Zones", value: 2, source: "counts.zones" },
			coverage: null,
			checks: { matched: 0, total: 0 },
			attempts: { ok: 1, total: 1 },
			durationS: 60,
			costUsd: 0.005,
		},
		{
			runId: "run-2",
			rep: 2,
			status: "done",
			headline: { label: "Zones", value: 2, source: "counts.zones" },
			coverage: null,
			checks: { matched: 0, total: 0 },
			attempts: { ok: 1, total: 1 },
			durationS: 89,
			costUsd: 0.005,
		},
	],
	issues: [
		{
			id: "beta",
			text: "beta",
			kind: "flaky",
			present: 1,
			runs: 2,
			problemField: "name",
			nearestScore: 0,
			threshold: 1,
			presence: ["present", "absent"],
		},
		{
			id: "gamma",
			text: "gamma",
			kind: "flaky",
			present: 1,
			runs: 2,
			problemField: "name",
			nearestScore: 0,
			threshold: 1,
			presence: ["absent", "present"],
		},
	],
	byRunCharts: {
		headline: [
			{ label: "Zones", value: 2, source: "counts.zones" },
			{ label: "Zones", value: 2, source: "counts.zones" },
		],
		durationS: [60, 89],
		costUsd: [0.005, 0.005],
	},
	stepStatuses: [{ stepId: "s1", states: ["present", "present"] }],
	fieldsData: {
		byItem: [
			{
				entityId: "alpha",
				name: "alpha",
				state: "stable",
				present: 2,
				cells: [
					{ rep: 1, value: "alpha", fields: { name: "alpha" } },
					{ rep: 2, value: "alpha", fields: { name: "alpha" } },
				],
			},
			{
				entityId: "beta",
				name: "beta",
				state: "flaky",
				present: 1,
				cells: [
					{ rep: 1, value: "beta", fields: { name: "beta" } },
					{ rep: 2, value: null },
				],
			},
			{
				entityId: "gamma",
				name: "gamma",
				state: "flaky",
				present: 1,
				cells: [
					{ rep: 1, value: null },
					{ rep: 2, value: "gamma", fields: { name: "gamma" } },
				],
			},
		],
		rawValues: [
			{
				goldenId: "alpha",
				name: "alpha",
				cells: [
					{ rep: 1, value: "alpha", passedFraction: 1 },
					{ rep: 2, value: "alpha", passedFraction: 1 },
				],
			},
			{
				goldenId: "beta",
				name: "beta",
				cells: [
					{ rep: 1, value: "beta", passedFraction: 0.5 },
					{ rep: 2, value: null, passedFraction: 0.5 },
				],
			},
			{
				goldenId: "gamma",
				name: "gamma",
				cells: [
					{ rep: 1, value: null, passedFraction: 0.5 },
					{ rep: 2, value: "gamma", passedFraction: 0.5 },
				],
			},
		],
		constantFields: [
			{ field: "name", values: ["alpha", "beta", "gamma"], agreement: 1 },
		],
		runOnlyValues: [
			{ value: "alpha" },
			{ value: "beta", score: 0 },
			{ value: "gamma", score: 0 },
		],
		/* R80 (owner @310): additive between-runs value universe from the
		   derive (exact name field here). Every pre-existing key above stays
		   byte-identical — the control still guards the supersession fix. */
		betweenValues: {
			name: [
				{
					value: "alpha",
					cells: [
						{ rep: 1, value: "alpha" },
						{ rep: 2, value: "alpha" },
					],
				},
				{
					value: "beta",
					cells: [
						{ rep: 1, value: "beta" },
						{ rep: 2, value: null },
					],
				},
				{
					value: "gamma",
					cells: [
						{ rep: 1, value: null },
						{ rep: 2, value: "gamma" },
					],
				},
			],
		},
	},
	partitionReport: null,
};

test("mapper: replay-free control matches the approved generic-headline snapshot", async () => {
	const control: SeedRun[] = [
		{
			id: "run-1",
			rep: 1,
			status: "done",
			startedAt: "2026-11-25T08:00:00.000Z",
			finishedAt: "2026-11-25T08:01:00.000Z",
			ids: ["alpha", "beta"],
			cost: 0.005,
		},
		{
			id: "run-2",
			rep: 2,
			status: "done",
			startedAt: "2026-11-25T08:00:01.000Z",
			finishedAt: "2026-11-25T08:01:30.000Z",
			ids: ["alpha", "gamma"],
			cost: 0.005,
		},
	];
	const f = await fixture(control, "matrix-control", { withSecondStep: false });
	try {
		const report = await stabilityReportOf(
			f.ctx,
			"matrix-control",
			await loadRunIndex(f.client),
		);
		assert.deepEqual(report, CONTROL_SNAPSHOT);
	} finally {
		f.close();
	}
});
