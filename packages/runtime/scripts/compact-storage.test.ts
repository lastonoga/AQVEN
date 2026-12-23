import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import { createDbEmbeddingCache } from "../src/embedding-cache";
import { readFullStepBody } from "../src/journal-read/inspection";
import { isZstdFrame } from "../src/step-io-file";
import {
	compactEmbeddingCache,
	compactSettledBatchPayloads,
	compactTruncatedStepHeads,
	compressSettledStepFiles,
} from "./compact-storage";

test("compressSettledStepFiles: compresses settled *.steps/*.json to .json.zst, protects active runs and leaves *.input.json/*.result.json untouched", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-compact-files-"));
	const dbPath = path.join(dir, ".aqven", "platform.db");
	const runsDir = path.join(dir, ".aqven", "runs");
	mkdirSync(path.dirname(dbPath), { recursive: true });
	const client = await createPlatformDb(`file:${dbPath}`);
	try {
		await client.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h1', 'pipeline', 'catalog.extract', '1', '{}')",
		);
		await client.execute(`
			INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json)
			VALUES
			  ('run-settled', 'h1', 'catalog.extract', 'full', 'done', 'ds', 'ih', '{}'),
			  ('run-active', 'h1', 'catalog.extract', 'full', 'running', 'ds', 'ih', '{}')
		`);

		const probeRunsDir = path.join(runsDir, "catalog.extract");
		const settledStepsDir = path.join(probeRunsDir, "run-settled.steps");
		const activeStepsDir = path.join(probeRunsDir, "run-active.steps");
		mkdirSync(settledStepsDir, { recursive: true });
		mkdirSync(activeStepsDir, { recursive: true });

		const bigJson = JSON.stringify({
			pages: Array.from({ length: 300 }, (_, i) => ({
				id: `p-${i}`,
				text: "Automated multi-stage document extraction and verification ".repeat(
					10,
				),
			})),
		});
		const settledStepFile = path.join(settledStepsDir, "s1.output.json");
		const activeStepFile = path.join(activeStepsDir, "s2.output.json");
		const topInputFile = path.join(probeRunsDir, "run-settled.input.json");
		const topResultFile = path.join(probeRunsDir, "run-settled.result.json");

		for (const f of [
			settledStepFile,
			activeStepFile,
			topInputFile,
			topResultFile,
		]) {
			writeFileSync(f, bigJson, "utf8");
			const oldTime = new Date(Date.now() - 120_000);
			utimesSync(f, oldTime, oldTime);
		}

		// 1. Dry-run mutates nothing
		const dry = await compressSettledStepFiles(client, {
			runsDir,
			dryRun: true,
		});
		assert.equal(dry.candidateFiles, 1);
		assert.equal(dry.protectedActiveFiles, 1);
		assert.equal(dry.compressedFiles, 0);
		assert.ok(existsSync(settledStepFile));
		assert.ok(!existsSync(`${settledStepFile}.zst`));

		// 2. Apply compresses ONLY settled *.steps/*.json
		const applied = await compressSettledStepFiles(client, {
			runsDir,
			dryRun: false,
		});
		assert.equal(applied.compressedFiles, 1);
		assert.ok(applied.bytesSaved > 0);
		assert.ok(!existsSync(settledStepFile));
		assert.ok(existsSync(`${settledStepFile}.zst`));
		assert.ok(isZstdFrame(readFileSync(`${settledStepFile}.zst`)));

		// Protected active step file and top-level input/result JSON remain plain .json
		assert.ok(existsSync(activeStepFile));
		assert.ok(!existsSync(`${activeStepFile}.zst`));
		assert.ok(existsSync(topInputFile));
		assert.ok(existsSync(topResultFile));

		// Journal reader still resolves full body from original .json DB marker!
		const marker = JSON.stringify({
			truncated: true,
			sizeBytes: bigJson.length,
			head: bigJson.slice(0, 128),
			file: "run-settled.steps/s1.output.json",
		});
		const body = await readFullStepBody("s1", marker, "catalog.extract", dir);
		assert.equal(Buffer.from(body as Buffer).toString("utf8"), bigJson);
	} finally {
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("DB compactor: shrinks 256KB step heads, clears done batch_job_items payloads, and converts legacy embedding_cache bit-identically", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-compact-db-"));
	const dbPath = path.join(dir, "platform.db");
	const client = await createPlatformDb(`file:${dbPath}`);
	try {
		await client.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h1', 'pipeline', 'catalog.extract', '1', '{}')",
		);
		await client.execute(`
			INSERT INTO pipeline_runs (pipeline_run_id, pipeline_hash, pipeline_id, kind, status, dataset_ref, mode, on_check_fail, concurrency, items_total)
			VALUES
			  ('pr-done', 'h1', 'catalog.extract', 'full', 'done', 'ds', 'settle', 'block', 4, 1),
			  ('pr-waiting', 'h1', 'catalog.extract', 'full', 'waiting_batch', 'ds', 'settle', 'block', 4, 1)
		`);
		await client.execute(`
			INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, pipeline_run_id, resolved_policy_json)
			VALUES
			  ('r-done', 'h1', 'catalog.extract', 'full', 'done', 'ds', 'ih', 'pr-done', '{}'),
			  ('r-waiting', 'h1', 'catalog.extract', 'full', 'suspended', 'ds', 'ih', 'pr-waiting', '{}')
		`);

		// 1. Seed a bloated 200KB truncated step marker + an inline non-truncated 20KB step
		const hugeHead = "x".repeat(200_000);
		const bloatedMarker = JSON.stringify({
			truncated: true,
			sizeBytes: 900_000,
			head: hugeHead,
			file: "r-done.steps/st-1.output.json",
		});
		const inlineStepJson = JSON.stringify({ normal: "y".repeat(20_000) });
		await client.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, input_json, output_json)
			      VALUES ('st-1', 'r-done', 'stage-1', 'probe', 'success', ?, ?)`,
			args: [inlineStepJson, bloatedMarker],
		});

		const headsRes = await compactTruncatedStepHeads(client, {
			dryRun: false,
			headCapChars: 4096,
		});
		assert.equal(headsRes.candidates, 1);
		assert.equal(headsRes.updated, 1);

		const stepAfter = (
			await client.execute(
				"SELECT input_json, output_json, json_valid(output_json) AS valid FROM steps WHERE step_row_id = 'st-1'",
			)
		).rows[0];
		assert.equal(String(stepAfter?.input_json), inlineStepJson);
		assert.equal(Number(stepAfter?.valid), 1);
		const parsedMarker = JSON.parse(String(stepAfter?.output_json));
		assert.equal(parsedMarker.truncated, true);
		assert.equal(parsedMarker.sizeBytes, 900_000);
		assert.equal(parsedMarker.file, "r-done.steps/st-1.output.json");
		assert.equal(parsedMarker.head.length, 4096);

		// 2. Seed batch_job_items & batch_sync_calls on done vs waiting_batch campaigns
		await client.execute(`
			INSERT INTO batch_jobs (batch_job_id, pipeline_run_id, pipeline_id, stage_id, transport_id, endpoint, model_requested, batch_model_id, status, total_requests)
			VALUES
			  ('bj-done', 'pr-done', 'catalog.extract', 's1', 't', 'chat', 'm', 'm', 'completed', 1),
			  ('bj-wait', 'pr-waiting', 'catalog.extract', 's1', 't', 'chat', 'm', 'm', 'completed', 1)
		`);
		const bigReq = JSON.stringify({ messages: ["huge-prompt".repeat(500)] });
		const bigResp = JSON.stringify({ choices: ["huge-answer".repeat(500)] });
		await client.execute({
			sql: `INSERT INTO batch_job_items (batch_job_id, custom_id, pipeline_run_id, run_id, item_key, stage_id, request_hash, model_requested, status, request_json, response_json)
			      VALUES
			        ('bj-done', 'c1', 'pr-done', 'r-done', 'k1', 's1', 'rh1', 'm', 'completed', ?, ?),
			        ('bj-wait', 'c2', 'pr-waiting', 'r-waiting', 'k2', 's1', 'rh2', 'm', 'completed', ?, ?)`,
			args: [bigReq, bigResp, bigReq, bigResp],
		});
		await client.execute({
			sql: `INSERT INTO batch_sync_calls (run_id, stage_id, call_hash, pipeline_run_id, item_key, model_requested, result_json)
			      VALUES
			        ('r-done', 's1', 'ch1', 'pr-done', 'k1', 'm', '{"ok":true}'),
			        ('r-waiting', 's1', 'ch2', 'pr-waiting', 'k2', 'm', '{"ok":true}')`,
		});

		const batchRes = await compactSettledBatchPayloads(client, {
			dryRun: false,
		});
		assert.equal(batchRes.itemsCompacted, 1);
		assert.equal(batchRes.syncCallsDeleted, 1);

		const bjiRows = (
			await client.execute(
				"SELECT batch_job_id, request_json, response_json, request_hash, status FROM batch_job_items ORDER BY batch_job_id",
			)
		).rows;
		assert.equal(String(bjiRows[0]?.request_json), "{}");
		assert.equal(bjiRows[0]?.response_json, null);
		assert.equal(String(bjiRows[0]?.request_hash), "rh1");
		// Waiting campaign's batch_job_items MUST remain intact!
		assert.equal(String(bjiRows[1]?.request_json), bigReq);
		assert.equal(String(bjiRows[1]?.response_json), bigResp);

		// 3. Seed legacy JSON TEXT embedding_cache and convert to zstd Float64 BLOB
		const dummyEmbedder = Object.assign(
			async (texts: string[]) => texts.map(() => [0]),
			{ model: "embed-compact-v1" },
		);
		const { embedderIdentityKey } = await import("../src/embedding-cache");
		const { contentHash } = await import("@aqven/core");
		const origVec = Array.from(
			{ length: 1536 },
			(_, i) => Math.sin(i * 0.19) * 0.1234567890123456,
		);
		await client.execute({
			sql: "INSERT INTO embedding_cache (embedder_key, text_hash, vector_json) VALUES (?, ?, ?)",
			args: [
				embedderIdentityKey(dummyEmbedder),
				contentHash("enterprise-invoice-line-item"),
				JSON.stringify(origVec),
			],
		});

		const embRes = await compactEmbeddingCache(client, { dryRun: false });
		assert.equal(embRes.convertedRows, 1);
		assert.ok(embRes.bytesAfter < embRes.bytesBefore / 2);

		const cache = createDbEmbeddingCache(client, dummyEmbedder);
		const loaded = await cache.load(["enterprise-invoice-line-item"]);
		assert.deepEqual(loaded.get("enterprise-invoice-line-item"), origVec);
	} finally {
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
