import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createPlatformMcpServer } from "./server";

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous MCP JSON envelope assertions
type TestJson = any;

function parseEnvelope(result: Awaited<ReturnType<Client["callTool"]>>) {
	const first = (result.content as Array<{ type: string; text?: string }>)[0];
	assert.equal(first?.type, "text");
	return JSON.parse(first.text ?? "{}") as {
		schemaVersion: 1;
		data?: TestJson;
		page?: TestJson;
		error?: { code: string; message: string };
	};
}

async function seedAnalyticsDb() {
	const dir = mkdtempSync(path.join(tmpdir(), "mcp-analytics-"));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const db = await createPlatformDb(dbUrl);
	try {
		await db.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-v1', 'probe', 'demo.classify', '1', '{}')",
		);
		await db.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-v2', 'probe', 'demo.classify', '2', '{}')",
		);

		// Run A (baseline, v1) & Run B (improved, v2) + Run C (matrix rep 2)
		const runs = [
			{
				id: "run-a-0001",
				hash: "hash-v1",
				matrix: "mx-100",
				start: "2026-12-01T10:00:00.000Z",
				end: "2026-12-01T10:00:10.000Z",
				cost: 0.02,
				score: 0.8,
				checkStatus: "failed",
			},
			{
				id: "run-b-0002",
				hash: "hash-v2",
				matrix: "mx-100",
				start: "2026-12-01T10:05:00.000Z",
				end: "2026-12-01T10:05:06.000Z",
				cost: 0.015,
				score: 0.95,
				checkStatus: "passed",
			},
		];

		for (const r of runs) {
			await db.execute({
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, matrix_id, resolved_policy_json, started_at, finished_at)
				      VALUES (?, ?, 'demo.classify', 'full', 'done', 'ds.json', 'in-1', ?, '{}', ?, ?)`,
				args: [r.id, r.hash, r.matrix, r.start, r.end],
			});
			await db.execute({
				sql: `INSERT INTO checks (run_id, name, status, details_json)
				      VALUES (?, 'id-conservation', ?, '{}')`,
				args: [r.id, r.checkStatus],
			});
			await db.execute({
				sql: `INSERT INTO metrics (run_id, name, value_json)
				      VALUES (?, 'quality-score', ?)`,
				args: [r.id, JSON.stringify({ value: r.score })],
			});
			await db.execute({
				sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, name, status, input_json, output_json, started_at, finished_at)
				      VALUES (?, ?, 'classify', 'agent', 'Classify', 'success', ?, ?, ?, ?)`,
				args: [
					`step-${r.id}`,
					r.id,
					JSON.stringify({ items: [{ id: "it-1" }, { id: "it-2" }] }),
					JSON.stringify({
						decisions: [
							{ id: "it-1", action: "keep", label: "Alpha" },
							{
								id: "it-2",
								action: r.id === "run-a-0001" ? "drop" : "keep",
								label: "Beta",
							},
						],
					}),
					r.start,
					r.end,
				],
			});
			await db.execute({
				sql: `INSERT INTO attempts (attempt_id, run_id, step_row_id, attempt_seq, stage, item_key, status, model_requested, model_observed, prompt, raw_output, parsed_output, usage_json, duration_ms)
				      VALUES (?, ?, ?, 1, 'classify', 'batch-1', ?, 'model/x', 'model/x', 'Classify items', '{"ok":true}', '{"decisions":[{"id":"it-1","action":"keep"}]}', ?, 1200)`,
				args: [
					`att-${r.id}`,
					r.id,
					`step-${r.id}`,
					r.id === "run-a-0001" ? "retried" : "ok",
					JSON.stringify({
						inputTokens: 100,
						outputTokens: 50,
						finishReason: r.id === "run-a-0001" ? "length" : "stop",
						raw: { cost: r.cost, provider: "ProviderA" },
					}),
				],
			});
		}

		// Persisted run_golden reports for A and B
		const goldenA = {
			goldenTarget: "golden.json",
			embeddingModel: "embed/v1",
			totals: {
				golden: 2,
				runItems: 2,
				matched: 1,
				missing: 1,
				precision: 0.5,
				recall: 0.5,
				f1: 0.5,
				runOnlyClusters: 1,
				runOnlyLinked: 0,
				unlinkedRunOnly: 1,
			},
			fields: [{ field: "label", passed: 1, missing: 1 }],
			confusionMatrices: [
				{
					field: "action",
					labels: ["keep", "drop"],
					matrix: [
						[1, 0],
						[0, 0],
					],
				},
			],
			rows: [
				{ goldenId: "g-1", goldenText: "Alpha", matched: true },
				{
					goldenId: "g-2",
					goldenText: "Beta",
					matched: false,
					failedFields: ["action"],
				},
			],
			runOnly: [{ text: "Phantom", nearestOf: [] }],
			partition: {
				status: "ok",
				ari: 0.5,
				f1: 0.6,
				degenerate: false,
				runClusters: 2,
				goldenClusters: 2,
				moved: [{ entityId: "g-2", runCluster: "C1", goldenCluster: "C2" }],
				missing: [],
			},
		};
		const goldenB = {
			...goldenA,
			totals: {
				golden: 2,
				runItems: 2,
				matched: 2,
				missing: 0,
				precision: 1,
				recall: 1,
				f1: 1,
				runOnlyClusters: 0,
				runOnlyLinked: 0,
				unlinkedRunOnly: 0,
			},
			rows: [
				{ goldenId: "g-1", goldenText: "Alpha", matched: true },
				{ goldenId: "g-2", goldenText: "Beta", matched: true },
			],
			runOnly: [],
			partition: {
				...goldenA.partition,
				ari: 1,
				f1: 1,
				moved: [],
			},
		};
		await db.execute({
			sql: `INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at)
			      VALUES ('run-a-0001', 'run_golden', 'demo.classify', 'fp-a', ?, '2026-12-01T10:00:12.000Z')`,
			args: [JSON.stringify(goldenA)],
		});
		await db.execute({
			sql: `INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at)
			      VALUES ('run-b-0002', 'run_golden', 'demo.classify', 'fp-b', ?, '2026-12-01T10:05:12.000Z')`,
			args: [JSON.stringify(goldenB)],
		});

		// Persisted matrix stability report for mx-100
		const matrixReport = {
			report: {
				runsTotal: 2,
				passAt1: 0.75,
				passAtM: 0.5,
				gap: 0.25,
				itemsTotal: 2,
				stableCount: 1,
				flakyCount: 1,
				neverCount: 0,
				meanPairwiseSimilarity: 0.85,
				flaky: [{ id: "g-2", text: "Beta", present: 1, runs: 2 }],
				intraRunSplits: [
					{
						entityId: "g-1",
						text: "Alpha",
						runsWithDuplicates: 1,
						totalRuns: 2,
						examples: [["Alpha", "Alpha dup"]],
					},
				],
				fieldStability: [{ field: "label", type: "embedding", mean: 0.96 }],
				infra: {
					done: 2,
					error: 0,
					retries: 1,
					runawayAttempts: 1,
					totalCost: 0.035,
				},
				partition: { status: "ok", ari: { mean: 0.75 }, f1: { mean: 0.8 } },
			},
			goldenReport: {
				meanCoverage: 0.75,
				minCoverage: 0.5,
				maxCoverage: 1.0,
				allRunsRate: 0.5,
				flaky: [{ goldenId: "g-2" }],
			},
			itemAnalysis: [],
			betweenValues: {},
			itemsByRun: {},
			goldenItems: [],
		};
		await db.execute({
			sql: `INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at)
			      VALUES ('mx-100', 'matrix', 'demo.classify', 'fp-mx', ?, '2026-12-01T10:06:00.000Z')`,
			args: [JSON.stringify(matrixReport)],
		});

		return { dir, dbUrl };
	} finally {
		db.close();
	}
}

test("MCP analytics tools cover conclude, golden slices, compare, matrix slices, step_query, utf8/jsonPath, history, and note_add", async (t) => {
	const fx = await seedAnalyticsDb();
	const server = createPlatformMcpServer({ dbUrl: fx.dbUrl, cwd: fx.dir });
	const client = new Client({ name: "mcp-analytics-test", version: "1.0.0" });
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair();
	await Promise.all([
		server.connect(serverTransport),
		client.connect(clientTransport),
	]);
	t.after(async () => {
		await client.close();
		await server.close();
	});

	// 1. aqven_note_add + aqven_history
	const noteRes = parseEnvelope(
		await client.callTool({
			name: "aqven_note_add",
			arguments: {
				runId: "run-b",
				text: "Hypothesis: tightened boundary rule fixed Beta drop.",
			},
		}),
	);
	assert.equal(noteRes.data.runId, "run-b-0002");
	assert.equal(noteRes.data.kind, "auto");

	const histRes = parseEnvelope(
		await client.callTool({
			name: "aqven_history",
			arguments: { probeId: "demo.classify", limit: 10 },
		}),
	);
	assert.equal(histRes.data.length, 2);
	assert.equal(histRes.data[0].runId, "run-b-0002");
	assert.equal(histRes.data[0].notes.length, 1);
	assert.equal(histRes.data[0].goldenTotals.f1, 1);

	// 2. aqven_run_conclude (with delta vs previous run & persisted Golden)
	const conc = parseEnvelope(
		await client.callTool({
			name: "aqven_run_conclude",
			arguments: { runId: "run-b-0002" },
		}),
	);
	assert.equal(conc.data.checks.failed, 0);
	assert.equal(conc.data.golden.totals.f1, 1);
	assert.equal(conc.data.deltaVsPrevious.previousRunId, "run-a-0001");
	assert.equal(conc.data.deltaVsPrevious.checkFlips.length, 1);
	assert.equal(conc.data.deltaVsPrevious.metricDeltas[0].delta, 0.15);
	assert.equal(conc.data.stepsRollup[0].stepId, "classify");

	// 3. aqven_run_get with golden selector + missing slice
	const goldenMissing = parseEnvelope(
		await client.callTool({
			name: "aqven_run_get",
			arguments: {
				runId: "run-a-0001",
				selectors: ["golden"],
				goldenSlice: "missing",
				limit: 10,
			},
		}),
	);
	assert.equal(goldenMissing.data.golden.items.length, 1);
	assert.equal(goldenMissing.data.golden.items[0].goldenId, "g-2");

	// 4. aqven_run_compare
	const cmp = parseEnvelope(
		await client.callTool({
			name: "aqven_run_compare",
			arguments: { runA: "run-a-0001", runB: "run-b-0002" },
		}),
	);
	assert.equal(cmp.data.comparability.sameProbe, true);
	assert.equal(cmp.data.checkFlips.length, 1);
	assert.equal(cmp.data.goldenDiff.totals.f1.delta, 0.5);
	assert.equal(cmp.data.goldenDiff.partitionDelta.ari.delta, 0.5);
	assert.equal(cmp.data.goldenDiff.newlyMatchedCount, 1);
	assert.equal(cmp.data.goldenDiff.newlyMatched[0].goldenId, "g-2");

	// 5. aqven_matrix_get multi-dimensional slices (summary + metrics + flaky + intraRunSplits)
	const mx = parseEnvelope(
		await client.callTool({
			name: "aqven_matrix_get",
			arguments: {
				matrixId: "mx-100",
				selectors: ["summary", "metrics", "flaky", "intraRunSplits"],
				match: "Beta",
			},
		}),
	);
	assert.equal(mx.data.summary.repeatability.passAtM, 0.5);
	assert.equal(mx.data.summary.runsSummary.length, 2);
	assert.equal(mx.data.metrics.probeMetrics[0].name, "quality-score");
	assert.equal(mx.data.metrics.probeMetrics[0].stats.mean, 0.875);
	assert.equal(mx.data.metrics.checks[0].passRate, 0.5);
	assert.equal(mx.data.flaky.length, 1);
	assert.equal(mx.data.flaky[0].id, "g-2");
	// intraRunSplits filtered by match="Beta" -> 0 (Alpha does not match)
	assert.equal(mx.data.intraRunSplits.length, 0);

	// 6. aqven_step_query across entire matrix with jsonPath + match + fields
	const sq = parseEnvelope(
		await client.callTool({
			name: "aqven_step_query",
			arguments: {
				matrixId: "mx-100",
				stepId: "classify",
				part: "output",
				jsonPath: "decisions",
				match: "Beta",
				fields: ["id", "action"],
			},
		}),
	);
	assert.equal(sq.data.stepsScanned, 2);
	assert.equal(sq.data.stepsMatched, 2);
	const actions = sq.data.results
		.map((r: { items: Array<{ action: string }> }) => r.items[0].action)
		.sort();
	assert.deepEqual(actions, ["drop", "keep"]);

	// 7. UTF-8 + jsonPath slicing on aqven_step_content & aqven_attempt_content
	const utf8Step = parseEnvelope(
		await client.callTool({
			name: "aqven_step_content",
			arguments: {
				runId: "run-b-0002",
				step: "classify",
				part: "output",
				encoding: "utf8",
				jsonPath: "decisions[1].action",
			},
		}),
	);
	assert.equal(utf8Step.data.chunk.encoding, "utf8");
	assert.equal(JSON.parse(utf8Step.data.chunk.data), "keep");

	const utf8Att = parseEnvelope(
		await client.callTool({
			name: "aqven_attempt_content",
			arguments: {
				attemptId: "att-run-b-0002",
				field: "parsed",
				encoding: "utf8",
				jsonPath: "decisions[0].id",
			},
		}),
	);
	assert.equal(utf8Att.data.chunk.encoding, "utf8");
	assert.equal(JSON.parse(utf8Att.data.chunk.data), "it-1");
});
