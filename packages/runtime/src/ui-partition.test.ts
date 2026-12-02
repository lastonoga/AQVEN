import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import type { StabilityReportPayload } from "./lifecycle";
import { startUiServer } from "./ui";

async function availablePort(): Promise<number> {
	const server = createNetServer();
	server.listen(0);
	await once(server, "listening");
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	const closed = once(server, "close");
	server.close();
	await closed;
	return port;
}

test("partition UI reads the stored report: KPI, heatmap, co-membership and drawers", async () => {
	const previousCwd = process.cwd();
	const dir = mkdtempSync(path.join(tmpdir(), "ui-partition-test-"));
	const client = await createPlatformDb(
		`file:${path.join(dir, ".aqven", "platform.db")}`,
	);
	let ui: { close: () => void } | undefined;
	try {
		await client.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-partition', 'probe', 'probe.partition', '1', '{}')",
		);
		for (const [index, runId] of ["run-a", "run-b"].entries()) {
			await client.execute({
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, matrix_id, model_requested, resolved_policy_json, started_at, finished_at)
				      VALUES (?, 'hash-partition', 'probe.partition', 'full', 'done', 'dataset', 'input', 'matrix-partition', 'model', '{}', ?, ?)`,
				args: [
					runId,
					`2026-11-23T10:0${index}:00.000Z`,
					`2026-11-23T10:0${index}:10.000Z`,
				],
			});
		}
		// Two runs of the legacy matrix (old-shape snapshot without memberships).
		for (const [index, runId] of ["run-a2", "run-b2"].entries()) {
			await client.execute({
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, matrix_id, model_requested, resolved_policy_json, started_at, finished_at)
				      VALUES (?, 'hash-partition', 'probe.partition', 'full', 'done', 'dataset', 'input', 'matrix-partition-legacy', 'model', '{}', ?, ?)`,
				args: [
					runId,
					`2026-11-23T11:0${index}:00.000Z`,
					`2026-11-23T11:0${index}:10.000Z`,
				],
			});
		}
		const payload: StabilityReportPayload = {
			schemaVersion: 1,
			report: {
				passAt1: 1,
				passAtM: 1,
				gap: 0,
				itemsTotal: 2,
				stableCount: 2,
				flakyCount: 0,
				neverCount: 0,
				flaky: [],
				meanPairwiseSimilarity: 1,
				identicalPairs: 1,
				totalPairs: 1,
				infra: {
					done: 2,
					error: 0,
					retries: 0,
					errorAttempts: 0,
					runawayAttempts: 0,
					totalCost: 0,
					durationMs: null,
				},
				partitionReport: {
					status: "ok",
					runIds: ["run-a", "run-b"],
					runs: [
						{
							runId: "run-a",
							itemCount: 2,
							clusterCount: 1,
							degenerate: true,
						},
						{
							runId: "run-b",
							itemCount: 2,
							clusterCount: 2,
							degenerate: true,
						},
					],
					universeSize: 2,
					pairCount: 1,
					ari: { mean: 0.5, min: 0.5, max: 0.5 },
					f1: { mean: 0.5, min: 0.5, max: 0.5 },
					exactPairs: 0,
					exactPairRate: 0,
					degeneratePairs: 1,
					pairs: [
						{
							aRunId: "run-a",
							bRunId: "run-b",
							ari: 0.5,
							f1: 0.5,
							intersectionSize: 2,
							degenerate: true,
						},
					],
					heatmap: {
						runIds: ["run-a", "run-b"],
						values: [
							[1, 0.5],
							[0.5, 1],
						],
					},
					entities: [
						{
							entityId: "entity-a",
							meanJaccard: 0.5,
							minJaccard: 0.5,
							exactNeighborhoodAllRuns: false,
							worstPair: {
								aRunId: "run-a",
								bRunId: "run-b",
								jaccard: 0.5,
								added: ["entity-b"],
								removed: [],
							},
						},
						{
							entityId: "entity-b",
							meanJaccard: 1,
							minJaccard: 1,
							exactNeighborhoodAllRuns: true,
							worstPair: {
								aRunId: "run-a",
								bRunId: "run-b",
								jaccard: 1,
								added: [],
								removed: [],
							},
						},
					],
					memberships: [
						// entity-a matched across runs but sits in another group.
						{
							entityId: "entity-a",
							fields: { kind: "zone", name: "entity-a", group: "First group" },
							clusters: ["First group", "Second group"],
						},
						// entity-b is absent from run-b.
						{
							entityId: "entity-b",
							fields: { kind: "zone", name: "entity-b", group: "First group" },
							clusters: ["First group", null],
						},
					],
				},
			},
			itemsByRun: {},
			goldenItems: [],
			itemAnalysis: [],
			display: {
				fieldDescriptions: {},
				fieldRules: {},
				fieldThresholds: {},
				itemSetup: { item: "test", id: "test" },
				comparisonRule: "id equality",
				customMatch: false,
			},
		};
		await client.execute({
			sql: "INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json) VALUES ('matrix-partition', 'matrix', 'probe.partition', 'stored', ?)",
			args: [JSON.stringify(payload)],
		});
		// Legacy snapshot: same report minus the memberships/fields schema —
		// the UI must fall back honestly, never crash (owner 2026-11-24).
		const legacyPayload = JSON.parse(
			JSON.stringify(payload),
		) as StabilityReportPayload;
		const legacyPartition = legacyPayload.report.partitionReport;
		if (legacyPartition?.status === "ok") {
			const { memberships: _memberships, ...restPartition } = legacyPartition;
			restPartition.entities = restPartition.entities.map(
				({ fields: _fields, ...entity }) => entity,
			);
			legacyPayload.report.partitionReport = restPartition;
		}
		await client.execute({
			sql: "INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json) VALUES ('matrix-partition-legacy', 'matrix', 'probe.partition', 'stored', ?)",
			args: [JSON.stringify(legacyPayload)],
		});
		client.close();
		process.chdir(dir);
		const port = await availablePort();
		ui = await startUiServer({ port, probes: new Map() });
		const get = async (route: string): Promise<string> => {
			const response = await fetch(`http://127.0.0.1:${port}${route}`);
			const body = await response.text();
			assert.equal(response.status, 200, `${route}: ${body.slice(0, 300)}`);
			return body;
		};
		const matrix = await get("/matrix/matrix-partition");
		assert.match(matrix, /Partition agreement/);
		assert.match(matrix, /0\.500/);
		assert.match(matrix, /1 degenerate pairs/);
		const tab = await get("/matrix/matrix-partition?tab=partition");
		assert.match(tab, /Worst pairs/);
		assert.match(tab, /matrix-ari-heatmap/);
		assert.match(
			tab,
			/data-drawer-url="\/matrix\/matrix-partition\/pair\/run-a\/run-b\/fragment"/,
		);
		// The headline questions: which entities moved groups, which are missing.
		assert.match(tab, /Matched entities in different groups/);
		assert.match(tab, /First group/);
		assert.match(tab, /Second group/);
		assert.match(tab, /Missing from runs/);
		// Entity renders as an object (shared fields render), not a raw id.
		assert.match(tab, /partition-entity-fields/);
		assert.match(
			tab,
			/<span class="kv">kind<\/span> <span class="mono">zone<\/span>/,
		);
		const clusters = await get("/matrix/matrix-partition/fields?view=clusters");
		assert.match(clusters, /Co-membership/);
		assert.match(clusters, /entity-a/);
		assert.match(clusters, /0\.500/);
		const pair = await get(
			"/matrix/matrix-partition/pair/run-a/run-b/fragment",
		);
		assert.match(pair, /Pair #1 × #2/);
		assert.match(pair, /entity-a/);
		assert.match(pair, /First group/);
		assert.match(pair, /Second group/);
		const entity = await get(
			"/matrix/matrix-partition/entity/entity-a/fragment",
		);
		assert.match(entity, /mean J 0\.500/);
		assert.match(entity, /entity-b/);
		// Legacy snapshot without memberships: explicit fallback, no crash.
		const legacy = await get("/matrix/matrix-partition-legacy?tab=partition");
		assert.match(legacy, /before per-run group membership was persisted/);
		assert.doesNotMatch(legacy, /Matched entities in different groups · /);
	} finally {
		ui?.close();
		client.close();
		process.chdir(previousCwd);
		rmSync(dir, { recursive: true, force: true });
	}
});
