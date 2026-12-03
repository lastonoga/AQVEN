import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createPlatformMcpServer } from "./server";

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous MCP envelope assertions in test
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

async function seedPaginationDb() {
	const dir = mkdtempSync(path.join(tmpdir(), "mcp-page-"));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const writer = await createPlatformDb(dbUrl);
	try {
		await writer.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-p1', 'probe', 'probe.p', '1', '{}')",
		);
		for (let i = 1; i <= 4; i++) {
			const matrixId = i <= 3 ? "matrix-alpha" : "matrix-beta";
			const runId = `run-page-000${i}`;
			await writer.execute({
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, matrix_id, resolved_policy_json, started_at, finished_at)
				      VALUES (?, 'hash-p1', 'probe.p', 'smoke', 'done', 'ds.json', 'in-hash', ?, '{}', ?, ?)`,
				args: [
					runId,
					matrixId,
					`2026-12-01T10:0${i}:00.000Z`,
					`2026-12-01T10:0${i}:05.000Z`,
				],
			});
		}
		for (let s = 1; s <= 4; s++) {
			await writer.execute({
				sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, name, status, input_json, output_json, started_at, finished_at)
				      VALUES (?, 'run-page-0001', ?, 'func', ?, 'success', '{"x":1}', '{"y":2}', ?, ?)`,
				args: [
					`step-p-${s}`,
					`stage-${s}`,
					`Stage ${s}`,
					`2026-12-01T10:01:0${s}.000Z`,
					`2026-12-01T10:01:0${s}.500Z`,
				],
			});
			await writer.execute({
				sql: `INSERT INTO run_notes (note_id, run_id, kind, text, created_at)
				      VALUES (?, 'run-page-0001', 'human', ?, ?)`,
				args: [`note-p-${s}`, `note ${s}`, `2026-12-01T10:01:0${s}.000Z`],
			});
		}
		const storedPayload = {
			report: {
				runsTotal: 3,
				passAt1: 0.9,
				passAtM: 0.8,
				gap: 0.1,
				itemsTotal: 3,
				stableCount: 2,
				flakyCount: 1,
				neverCount: 0,
				identicalPairs: 2,
				totalPairs: 3,
				meanPairwiseSimilarity: 0.92,
				flaky: [],
				infra: {
					done: 3,
					error: 0,
					retries: 0,
					runawayAttempts: 0,
					totalCost: 0.03,
				},
			},
			goldenReport: {
				meanCoverage: 1,
				minCoverage: 1,
				maxCoverage: 1,
				allRunsRate: 1,
				flaky: [],
			},
			itemAnalysis: [
				{
					id: "it-1",
					text: "Alpha item",
					kind: "flaky",
					present: 2,
					runs: 3,
					cells: [],
				},
				{
					id: "it-2",
					text: "Beta item",
					kind: "flaky",
					present: 3,
					runs: 3,
					cells: [],
				},
				{
					id: "it-3",
					text: "Gamma item",
					kind: "flaky",
					present: 3,
					runs: 3,
					cells: [],
				},
			],
			betweenValues: { summary: [{ field: "category", distinctCount: 2 }] },
			itemsByRun: {},
			goldenItems: [],
			display: { fieldRules: {}, fieldDescriptions: {}, fieldThresholds: {} },
		};
		const rawReportJson = JSON.stringify(storedPayload);
		await writer.execute({
			sql: `INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at)
			      VALUES ('matrix-alpha', 'matrix', 'probe.p', 'fp-alpha', ?, '2026-12-01T10:05:00.000Z')`,
			args: [rawReportJson],
		});
		return { dir, dbUrl, rawReportJson, storedPayload };
	} finally {
		writer.close();
	}
}

test("MCP offset pagination covers runs_list, matrices_list, run_get, matrix_get, and run_trace", async (t) => {
	const fx = await seedPaginationDb();
	const server = createPlatformMcpServer({ dbUrl: fx.dbUrl, cwd: fx.dir });
	const client = new Client({ name: "mcp-page-test", version: "1.0.0" });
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

	// 1. aqven_runs_list offset pagination (newest first: 0004, 0003, 0002, 0001)
	const runsPage0 = parseEnvelope(
		await client.callTool({
			name: "aqven_runs_list",
			arguments: { limit: 2 },
		}),
	);
	assert.deepEqual(runsPage0.page, { limit: 2, returned: 2, hasMore: true });
	assert.deepEqual(
		runsPage0.data.map((r: { runId: string }) => r.runId),
		["run-page-0004", "run-page-0003"],
	);

	const runsPage1 = parseEnvelope(
		await client.callTool({
			name: "aqven_runs_list",
			arguments: { limit: 2, offset: 2 },
		}),
	);
	assert.deepEqual(runsPage1.page, {
		limit: 2,
		offset: 2,
		returned: 2,
		hasMore: false,
	});
	assert.deepEqual(
		runsPage1.data.map((r: { runId: string }) => r.runId),
		["run-page-0002", "run-page-0001"],
	);

	// 2. aqven_matrices_list offset pagination (newest first: matrix-beta, matrix-alpha)
	const matPage1 = parseEnvelope(
		await client.callTool({
			name: "aqven_matrices_list",
			arguments: { limit: 1, offset: 1 },
		}),
	);
	assert.equal(matPage1.data[0].matrixId, "matrix-alpha");
	assert.deepEqual(matPage1.page, {
		limit: 1,
		offset: 1,
		returned: 1,
		hasMore: false,
	});

	// 3. aqven_run_get selector offset pagination
	const runSlice = parseEnvelope(
		await client.callTool({
			name: "aqven_run_get",
			arguments: {
				runId: "run-page-0001",
				selectors: ["steps", "notes"],
				limit: 2,
				offset: 2,
			},
		}),
	);
	assert.deepEqual(
		runSlice.data.steps.items.map((s: { stepId: string }) => s.stepId),
		["stage-3", "stage-4"],
	);
	assert.deepEqual(runSlice.data.steps.page, {
		limit: 2,
		offset: 2,
		returned: 2,
		hasMore: false,
	});
	assert.deepEqual(
		runSlice.data.notes.items.map((n: { noteId: string }) => n.noteId),
		["note-p-3", "note-p-4"],
	);

	// 4. aqven_matrix_get runs + items offset pagination
	const matDetail = parseEnvelope(
		await client.callTool({
			name: "aqven_matrix_get",
			arguments: {
				matrixId: "matrix-alpha",
				selectors: ["runs", "items"],
				limit: 1,
				offset: 1,
			},
		}),
	);
	assert.equal(matDetail.data.runs.items[0].runId, "run-page-0002");
	assert.deepEqual(matDetail.data.runs.page, {
		limit: 1,
		offset: 1,
		returned: 1,
		hasMore: true,
	});
	assert.equal(matDetail.data.items.length, 1);
	assert.equal(matDetail.data.items[0].id, "it-2");
	assert.deepEqual(matDetail.data.itemsPage, {
		limit: 1,
		offset: 1,
		returned: 1,
		hasMore: true,
	});

	// 5. aqven_run_trace step offset pagination
	const traceSlice = parseEnvelope(
		await client.callTool({
			name: "aqven_run_trace",
			arguments: { runId: "run-page-0001", limit: 2, offset: 2 },
		}),
	);
	assert.deepEqual(
		traceSlice.data.steps.map((s: { stepId: string }) => s.stepId),
		["stage-3", "stage-4"],
	);
	assert.deepEqual(traceSlice.page, {
		limit: 2,
		offset: 2,
		returned: 2,
		hasMore: false,
	});
});

test("aqven_matrix_content streams exact base64 byte ranges of full matrix reports and sub-parts", async (t) => {
	const fx = await seedPaginationDb();
	const server = createPlatformMcpServer({ dbUrl: fx.dbUrl, cwd: fx.dir });
	const client = new Client({ name: "mcp-matrix-content", version: "1.0.0" });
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

	const chunks: Buffer[] = [];
	let byteOffset = 0;
	while (true) {
		const res = parseEnvelope(
			await client.callTool({
				name: "aqven_matrix_content",
				arguments: {
					matrixId: "matrix-alp",
					part: "full",
					byteOffset,
					maxBytes: 120,
				},
			}),
		);
		assert.equal(res.data.matrixId, "matrix-alpha");
		assert.equal(res.data.fingerprint, "fp-alpha");
		assert.equal(
			res.data.body.sha256,
			createHash("sha256").update(fx.rawReportJson).digest("hex"),
		);
		chunks.push(Buffer.from(res.data.chunk.data, "base64"));
		if (!res.page.hasMore) {
			assert.equal(res.data.chunk.nextOffset, null);
			break;
		}
		byteOffset = res.data.chunk.nextOffset;
	}
	assert.ok(chunks.length > 2, "expected multiple chunks");
	assert.deepEqual(
		JSON.parse(Buffer.concat(chunks).toString("utf8")),
		fx.storedPayload,
	);

	// Sub-part slice ("items")
	const itemsSlice = parseEnvelope(
		await client.callTool({
			name: "aqven_matrix_content",
			arguments: {
				matrixId: "matrix-alpha",
				part: "items",
				byteOffset: 0,
				maxBytes: 4096,
			},
		}),
	);
	assert.equal(itemsSlice.data.part, "items");
	assert.deepEqual(
		JSON.parse(
			Buffer.from(itemsSlice.data.chunk.data, "base64").toString("utf8"),
		),
		fx.storedPayload.itemAnalysis,
	);
});
