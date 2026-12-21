import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import type { ApiPulseSnapshot } from "@aqven/shared";
import { type Client, createClient } from "@libsql/client";
import type { ProbeDefinition } from "../runtime";
import type { ApiContext } from "./context";
import { datasetDetailOf, readDatasetPreview } from "./datasets";
import { loadRunIndex, resolveRunHeader } from "./journal";
import {
	isAllowedStudioOrigin,
	readApiPulse,
	startBackgroundBatchPoller,
} from "./pulse";
import { createApiApp, studioOrigins } from "./routes";

function makeTempFixture() {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-pulse-cors-"));
	const dbPath = path.join(dir, "platform.db");
	const dbUrl = `file:${dbPath}`;
	const probeDir = path.join(dir, "probes");
	const pipelineDir = path.join(dir, "pipelines");
	mkdirSync(probeDir, { recursive: true });
	mkdirSync(pipelineDir, { recursive: true });
	return { dir, dbPath, dbUrl, probeDir, pipelineDir };
}

function createSqlSpyClient(base: Client): {
	client: Client;
	queries: string[];
	clear: () => void;
} {
	const queries: string[] = [];
	const proxy = new Proxy(base, {
		get(target, prop, receiver) {
			if (prop === "execute") {
				return async (stmt: string | { sql: string; args?: unknown }) => {
					const sql = typeof stmt === "string" ? stmt : stmt.sql;
					queries.push(sql.replace(/\s+/g, " ").trim());
					return target.execute(stmt as Parameters<Client["execute"]>[0]);
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return {
		client: proxy,
		queries,
		clear: () => {
			queries.length = 0;
		},
	};
}

function sampleProbeDefinition(
	id = "alpha.extract",
	sourceHash = "hash-alpha-v1",
): ProbeDefinition {
	return {
		id,
		version: 1,
		sourceHash,
		stability: {
			items: (res) =>
				Array.isArray((res as { items?: unknown[] })?.items)
					? ((res as { items: Array<{ id: string }> }).items ?? [])
					: [],
			fields: { id: "exact" },
		},
	};
}

test("isAllowedStudioOrigin: allows loopback on any port and RFC 6761 *.localhost while blocking arbitrary origins", () => {
	const prev = process.env.STUDIO_ORIGINS;
	Reflect.deleteProperty(process.env, "STUDIO_ORIGINS");
	try {
		// Standard loopback hosts on arbitrary ephemeral/dev ports
		assert.equal(isAllowedStudioOrigin("http://localhost:5173"), true);
		assert.equal(isAllowedStudioOrigin("http://localhost:4174"), true);
		assert.equal(isAllowedStudioOrigin("http://localhost:61423"), true);
		assert.equal(isAllowedStudioOrigin("https://localhost:8443"), true);
		assert.equal(isAllowedStudioOrigin("http://127.0.0.1:3000"), true);
		assert.equal(isAllowedStudioOrigin("http://127.0.0.1:59999"), true);
		assert.equal(isAllowedStudioOrigin("http://[::1]:5173"), true);
		assert.equal(isAllowedStudioOrigin("https://[::1]:9443"), true);
		assert.equal(isAllowedStudioOrigin("http://studio.localhost:4174"), true);
		assert.equal(
			isAllowedStudioOrigin("https://workspace.team.localhost"),
			true,
		);

		// Blocked untrusted / malformed / non-http origins
		assert.equal(isAllowedStudioOrigin(""), false);
		assert.equal(isAllowedStudioOrigin("*"), false);
		assert.equal(isAllowedStudioOrigin("null"), false);
		assert.equal(isAllowedStudioOrigin("https://evil.example.com"), false);
		assert.equal(isAllowedStudioOrigin("http://localhost.evil.com"), false);
		assert.equal(isAllowedStudioOrigin("http://evillocalhost:5173"), false);
		assert.equal(isAllowedStudioOrigin("ftp://localhost:21"), false);
		assert.equal(isAllowedStudioOrigin("http://localhost:5173/path"), false);
		assert.equal(isAllowedStudioOrigin("http://localhost:5173/"), false);
		assert.equal(isAllowedStudioOrigin("http://user@localhost:5173"), false);

		// Explicit STUDIO_ORIGINS exact + subdomain wildcard matching
		process.env.STUDIO_ORIGINS =
			"https://studio.internal.example, https://*.preview.example.org, https://*.custom.dev:8443, *";
		assert.equal(
			isAllowedStudioOrigin("https://studio.internal.example"),
			true,
		);
		assert.equal(
			isAllowedStudioOrigin("http://studio.internal.example"),
			false,
		);
		assert.equal(
			isAllowedStudioOrigin("https://pr-42.preview.example.org"),
			true,
		);
		assert.equal(
			isAllowedStudioOrigin("https://a.b.preview.example.org"),
			true,
		);
		// Apex & lookalike domain must NOT match `*.preview.example.org`
		assert.equal(isAllowedStudioOrigin("https://preview.example.org"), false);
		assert.equal(
			isAllowedStudioOrigin("https://bad-preview.example.org"),
			false,
		);
		// Port-scoped wildcard
		assert.equal(isAllowedStudioOrigin("https://app.custom.dev:8443"), true);
		assert.equal(isAllowedStudioOrigin("https://app.custom.dev:9443"), false);
		// Wildcard `*` in STUDIO_ORIGINS must never enable open CORS
		assert.equal(isAllowedStudioOrigin("https://untrusted.site"), false);

		// Backward-compatible studioOrigins() export remains available
		assert.ok(Array.isArray(studioOrigins()));
	} finally {
		if (prev === undefined)
			Reflect.deleteProperty(process.env, "STUDIO_ORIGINS");
		else process.env.STUDIO_ORIGINS = prev;
	}
});

test("Hono CORS middleware + GET /api/pulse: ETag, 304 Not Modified, 0 table reads on idle fast path, and isolated domain stamps", async () => {
	const fx = makeTempFixture();
	const writer = await createPlatformDb(fx.dbUrl);
	const rawReader = await createPlatformReadDb(fx.dbUrl);
	const spy = createSqlSpyClient(rawReader);

	const ctx: ApiContext = {
		client: spy.client,
		probes: new Map([
			[
				"alpha.extract",
				{ definition: sampleProbeDefinition(), dir: "alpha-extract" },
			],
		]),
		probeErrors: [],
		pipelines: new Map(),
		pipelineErrors: [],
		pipelineDir: fx.pipelineDir,
		config: undefined,
		probeDir: fx.probeDir,
		dbUrl: fx.dbUrl,
		cwd: fx.dir,
	};
	const app = createApiApp(ctx);

	try {
		// 1. Dynamic port loopback CORS header check + cold /api/pulse
		const res1 = await app.request("http://localhost/api/pulse", {
			headers: { Origin: "http://localhost:58321" },
		});
		assert.equal(res1.status, 200);
		assert.equal(
			res1.headers.get("access-control-allow-origin"),
			"http://localhost:58321",
		);
		assert.match(
			res1.headers.get("access-control-expose-headers") ?? "",
			/ETag/,
		);
		assert.equal(res1.headers.get("cache-control"), "no-cache");
		const etag1 = res1.headers.get("etag");
		assert.ok(etag1 && etag1.length > 0);
		const pulse1 = (await res1.json()) as ApiPulseSnapshot;
		assert.equal(pulse1.ok, true);
		assert.deepEqual(pulse1.active, {
			runningRuns: 0,
			runningPipelines: 0,
			waitingBatchPipelines: 0,
			activeBatches: 0,
			suspendedHitl: 0,
			criticalAlerts: 0,
			warningAlerts: 0,
			controllerHealth: "stopped",
		});
		assert.equal(typeof pulse1.stamps.incidents, "string");

		// Cross-site evil origin receives no Access-Control-Allow-Origin
		const evilRes = await app.request("http://localhost/api/pulse", {
			headers: { Origin: "https://evil.example.com" },
		});
		assert.equal(evilRes.headers.get("access-control-allow-origin"), null);

		// 2. Idle fast path: 0 table reads (ONLY PRAGMA data_version) + 304 Not Modified
		spy.clear();
		const res304 = await app.request("http://localhost/api/pulse", {
			headers: { "If-None-Match": etag1 },
		});
		assert.equal(res304.status, 304);
		assert.equal(res304.headers.get("etag"), etag1);
		assert.equal(await res304.text(), "");
		assert.deepEqual(spy.queries, ["PRAGMA data_version"]);

		// 3. External writer inserts definition + active run -> data_version increments, runs stamp advances
		await writer.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES (?, 'probe', ?, '1', '{}')",
			args: ["hash-alpha-v1", "alpha.extract"],
		});
		await writer.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json, started_at)
			      VALUES (?, ?, ?, 'smoke', 'running', 'datasets/sample.json', 'in-1', '{}', '2026-12-08T05:00:00.000Z')`,
			args: ["run-live-001", "hash-alpha-v1", "alpha.extract"],
		});

		const res2 = await app.request("http://localhost/api/pulse", {
			headers: { "If-None-Match": etag1 },
		});
		assert.equal(res2.status, 200);
		const etag2 = res2.headers.get("etag");
		assert.ok(etag2 && etag2 !== etag1);
		const pulse2 = (await res2.json()) as ApiPulseSnapshot;
		assert.ok(pulse2.dataVersion > pulse1.dataVersion);
		assert.equal(pulse2.active.runningRuns, 1);
		assert.notEqual(pulse2.stamps.runs, pulse1.stamps.runs);
		assert.notEqual(pulse2.stamps.definitions, pulse1.stamps.definitions);
		// Unrelated domains remain completely stable
		assert.equal(pulse2.stamps.pipelines, pulse1.stamps.pipelines);
		assert.equal(pulse2.stamps.batches, pulse1.stamps.batches);
		assert.equal(pulse2.stamps.hitl, pulse1.stamps.hitl);

		// 4. Step, attempt, and note inserts advance stamps.runs during an active run
		await writer.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at)
			      VALUES ('sr-1', 'run-live-001', 'extract', 'agent', 'running', '2026-12-08T05:00:01.000Z')`,
		});
		const afterStep = (await readApiPulse(ctx)).snapshot;
		assert.notEqual(afterStep.stamps.runs, pulse2.stamps.runs);

		await writer.execute({
			sql: `INSERT INTO attempts (attempt_id, run_id, step_row_id, stage, attempt_seq, status, started_at, duration_ms)
			      VALUES ('att-1', 'run-live-001', 'sr-1', 'extract', 1, 'ok', '2026-12-08T05:00:02.000Z', 120)`,
		});
		const afterAttempt = (await readApiPulse(ctx)).snapshot;
		assert.notEqual(afterAttempt.stamps.runs, afterStep.stamps.runs);

		await writer.execute({
			sql: `INSERT INTO run_notes (note_id, run_id, kind, text, created_at)
			      VALUES ('note-1', 'run-live-001', 'human', 'Hypothesis verified', '2026-12-08T05:00:03.000Z')`,
		});
		const afterNote = (await readApiPulse(ctx)).snapshot;
		assert.notEqual(afterNote.stamps.runs, afterAttempt.stamps.runs);

		// 5. HITL suspension vs waiting_batch pipeline + active batch job separation
		await writer.execute({
			sql: `UPDATE runs SET status = 'suspended', suspend_json = '{"reason":"Needs review","reasonCode":"low_confidence"}' WHERE run_id = 'run-live-001'`,
		});
		const afterHitl = (await readApiPulse(ctx)).snapshot;
		assert.equal(afterHitl.active.runningRuns, 0);
		assert.equal(afterHitl.active.suspendedHitl, 1);
		assert.notEqual(afterHitl.stamps.hitl, afterNote.stamps.hitl);

		// Add waiting_batch pipeline campaign + waiting_batch item run + active batch job
		await writer.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-pipe-v1', 'pipeline', 'pipe.main', '1', '{}')",
		});
		await writer.execute({
			sql: `INSERT INTO pipeline_runs (pipeline_run_id, pipeline_hash, pipeline_id, kind, status, dataset_ref, mode, on_check_fail, concurrency, items_total, started_at)
			      VALUES ('pr-batch-1', 'hash-pipe-v1', 'pipe.main', 'full', 'waiting_batch', 'datasets/sample.json', 'settle', 'block', 4, 10, '2026-12-08T05:01:00.000Z')`,
		});
		await writer.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, pipeline_run_id, pipeline_id, item_key, suspend_json, resolved_policy_json, started_at)
			      VALUES ('run-wb-1', 'hash-pipe-v1', 'pipe.main', 'full', 'suspended', 'datasets/sample.json', 'in-wb', 'pr-batch-1', 'pipe.main', 'item-1', '{"reasonCode":"waiting_batch"}', '{}', '2026-12-08T05:01:01.000Z')`,
		});
		await writer.execute({
			sql: `INSERT INTO pipeline_stage_results (pipeline_run_id, run_id, item_key, stage_id, node_kind, probe_id, status, started_at)
			      VALUES ('pr-batch-1', 'run-wb-1', 'item-1', 's1', 'probe', 'alpha.extract', 'waiting_batch', '2026-12-08T05:01:01.000Z')`,
		});
		await writer.execute({
			sql: `INSERT INTO batch_jobs (batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index, transport_id, endpoint, model_requested, batch_model_id, status, total_requests, completed_requests, created_at)
			      VALUES ('bj-1', 'pr-batch-1', 'pipe.main', 's1', 1, 'mock-batch', '/v1/batches', 'model-a', 'model-a', 'in_progress', 10, 4, '2026-12-08T05:01:02.000Z')`,
		});

		const afterBatch = (await readApiPulse(ctx)).snapshot;
		assert.equal(afterBatch.active.waitingBatchPipelines, 1);
		assert.equal(afterBatch.active.activeBatches, 1);
		// waiting_batch suspended item run must NOT inflate suspendedHitl!
		assert.equal(afterBatch.active.suspendedHitl, 1);
		assert.notEqual(afterBatch.stamps.pipelines, afterHitl.stamps.pipelines);
		assert.notEqual(afterBatch.stamps.batches, afterHitl.stamps.batches);
	} finally {
		rawReader.close();
		writer.close();
	}
});

test("readApiPulse: live filesystem definition mtime watermark refreshes probe sourceHash after 2,500ms throttle", async () => {
	const fx = makeTempFixture();
	const writer = await createPlatformDb(fx.dbUrl);
	const reader = await createPlatformReadDb(fx.dbUrl);

	const itemProbeDir = path.join(fx.probeDir, "beta-probe");
	mkdirSync(itemProbeDir, { recursive: true });
	const probeFile = path.join(itemProbeDir, "probe.ts");
	writeFileSync(
		probeFile,
		'export const probe = { id: "beta.probe", version: 1, workflow: {} };\n',
		"utf8",
	);
	const promptFile = path.join(itemProbeDir, "prompts.ts");
	writeFileSync(promptFile, 'export const PROMPT = "v1";\n', "utf8");

	const ctx: ApiContext = {
		client: reader,
		probes: new Map([
			[
				"beta.probe",
				{
					definition: sampleProbeDefinition("beta.probe", "initial-hash"),
					dir: "beta-probe",
				},
			],
		]),
		probeErrors: [],
		pipelines: new Map(),
		pipelineErrors: [],
		pipelineDir: fx.pipelineDir,
		config: undefined,
		probeDir: fx.probeDir,
		dbUrl: fx.dbUrl,
		cwd: fx.dir,
	};

	try {
		const t0 = 1_700_000_000_000;
		const first = await readApiPulse(ctx, { nowMs: t0 });

		// Update file on disk with a newer mtime
		writeFileSync(promptFile, 'export const PROMPT = "v2-updated";\n', "utf8");
		const futureSec = new Date(Date.now() + 10_000);
		utimesSync(promptFile, futureSec, futureSec);

		// Within 2,500ms throttle window: skips filesystem walk and keeps cached stamp
		const throttled = await readApiPulse(ctx, { nowMs: t0 + 1_000 });
		assert.equal(throttled.etag, first.etag);
		assert.equal(
			ctx.probes.get("beta.probe")?.definition.sourceHash,
			"initial-hash",
		);

		// Past 2,500ms window: detects mtime change, refreshes probe sourceHash, and advances stamps.definitions
		const refreshed = await readApiPulse(ctx, { nowMs: t0 + 3_000 });
		assert.notEqual(refreshed.etag, first.etag);
		assert.notEqual(
			refreshed.snapshot.stamps.definitions,
			first.snapshot.stamps.definitions,
		);
		const updatedHash = ctx.probes.get("beta.probe")?.definition.sourceHash;
		assert.ok(updatedHash && updatedHash !== "initial-hash");
	} finally {
		reader.close();
		writer.close();
	}
});

test("readApiPulse: degrades cleanly on minimal legacy SQLite DB lacking optional pipeline and batch tables", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-pulse-legacy-"));
	const dbUrl = `file:${path.join(dir, "legacy.db")}`;
	const client = createClient({ url: dbUrl });
	try {
		await client.execute(
			"CREATE TABLE runs (run_id TEXT PRIMARY KEY, probe_hash TEXT, probe_id TEXT, kind TEXT, status TEXT, dataset_ref TEXT, started_at TEXT, finished_at TEXT)",
		);
		const ctx: ApiContext = {
			client,
			probes: new Map(),
			probeErrors: [],
			config: undefined,
			probeDir: dir,
			dbUrl,
		};
		const { snapshot } = await readApiPulse(ctx);
		assert.equal(snapshot.ok, true);
		assert.equal(snapshot.active.runningPipelines, 0);
		assert.equal(snapshot.active.activeBatches, 0);
	} finally {
		client.close();
	}
});

test("resolveRunHeader + lazy single-run routes: exact & prefix resolution without calling loadRunIndex", async () => {
	const fx = makeTempFixture();
	const writer = await createPlatformDb(fx.dbUrl);
	const rawReader = await createPlatformReadDb(fx.dbUrl);
	const spy = createSqlSpyClient(rawReader);

	const runA = "a1b2c3d4-0001-4000-8000-000000000001";
	const runB = "a1b2c3d4-0002-4000-8000-000000000002";
	const runC = "f9e8d7c6-0003-4000-8000-000000000003";

	try {
		await writer.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h1', 'probe', 'alpha.extract', '1', '{}')",
		});
		for (const id of [runA, runB, runC]) {
			await writer.execute({
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json, started_at, finished_at)
				      VALUES (?, 'h1', 'alpha.extract', 'smoke', 'done', 'datasets/in.json', 'ih', '{}', '2026-12-08T05:00:00.000Z', '2026-12-08T05:00:05.000Z')`,
				args: [id],
			});
		}
		await writer.execute({
			sql: "INSERT INTO run_inputs (run_id, input_json) VALUES (?, ?)",
			args: [runC, JSON.stringify({ items: [1, 2, 3] })],
		});
		await writer.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
			args: [runC, JSON.stringify({ extracted: ["item-a"] })],
		});
		await writer.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, input_json, output_json, started_at, finished_at)
			      VALUES ('srow-c1', ?, 'step-one', 'agent', 'success', '{"q":1}', '{"ans":2}', '2026-12-08T05:00:01.000Z', '2026-12-08T05:00:02.000Z')`,
			args: [runC],
		});
		await writer.execute({
			sql: `INSERT INTO attempts (attempt_id, run_id, step_row_id, stage, attempt_seq, status, prompt, raw_output, parsed_output, started_at)
			      VALUES ('att-c1', ?, 'srow-c1', 'step-one', 1, 'ok', '"hello"', '{"ans":2}', '{"ans":2}', '2026-12-08T05:00:01.000Z')`,
			args: [runC],
		});

		// Direct resolveRunHeader unit checks
		const exact = await resolveRunHeader(rawReader, runC);
		assert.equal(exact.kind, "found");
		assert.equal(exact.run.id, runC);

		const uniquePrefix = await resolveRunHeader(rawReader, "f9e8d7c6");
		assert.equal(uniquePrefix.kind, "found");
		assert.equal(uniquePrefix.run.id, runC);

		const ambiguous = await resolveRunHeader(rawReader, "a1b2c3d4");
		assert.deepEqual(ambiguous, {
			kind: "ambiguous",
			id: "a1b2c3d4",
			matches: 2,
		});

		const missing = await resolveRunHeader(rawReader, "deadbeef");
		assert.deepEqual(missing, { kind: "not_found", id: "deadbeef" });

		// Route-level verification: lazy routes never scan checks/metrics/stability_reports
		const ctx: ApiContext = {
			client: spy.client,
			probes: new Map([
				[
					"alpha.extract",
					{ definition: sampleProbeDefinition(), dir: "alpha-extract" },
				],
			]),
			probeErrors: [],
			config: undefined,
			probeDir: fx.probeDir,
			dbUrl: fx.dbUrl,
			cwd: fx.dir,
		};
		const app = createApiApp(ctx);

		spy.clear();
		const resResult = await app.request(
			"http://localhost/api/runs/f9e8d7c6/result",
		);
		assert.equal(resResult.status, 200);
		assert.deepEqual(await resResult.json(), { extracted: ["item-a"] });

		const resInput = await app.request(
			"http://localhost/api/runs/f9e8d7c6/input",
		);
		assert.equal(resInput.status, 200);
		assert.deepEqual(await resInput.json(), { items: [1, 2, 3] });

		const resStep = await app.request(
			"http://localhost/api/runs/f9e8d7c6/steps/step-one/io",
		);
		assert.equal(resStep.status, 200);
		assert.deepEqual(await resStep.json(), {
			stepId: "step-one",
			stepRowId: "srow-c1",
			input: { q: 1 },
			output: { ans: 2 },
		});

		const resAtt = await app.request(
			"http://localhost/api/runs/f9e8d7c6/attempts/att-c1/io",
		);
		assert.equal(resAtt.status, 200);
		const attBody = (await resAtt.json()) as Record<string, unknown>;
		assert.equal(attBody.attemptId, "att-c1");
		assert.deepEqual(attBody.parsedJson, { ans: 2 });

		// None of the lazy endpoints triggered loadRunIndex bulk scans
		for (const sql of spy.queries) {
			assert.equal(
				sql.includes("FROM checks") || sql.includes("FROM metrics"),
				false,
				`Unexpected loadRunIndex bulk query on lazy route: ${sql}`,
			);
		}

		// Ambiguous prefix -> 400; missing -> 404
		const ambRes = await app.request(
			"http://localhost/api/runs/a1b2c3d4/result",
		);
		assert.equal(ambRes.status, 400);
		const ambJson = (await ambRes.json()) as { error: string };
		assert.match(ambJson.error, /ambiguous \(2 matches\)/);

		const missRes = await app.request(
			"http://localhost/api/runs/deadbeef/result",
		);
		assert.equal(missRes.status, 404);
	} finally {
		rawReader.close();
		writer.close();
	}
});

test("loadRunIndex: invariant memoization skips bulk reads when unchanged and detects same-connection writes with zero stale reads", async () => {
	const fx = makeTempFixture();
	const rwClient = await createPlatformDb(fx.dbUrl);
	const spy = createSqlSpyClient(rwClient);
	const probes = new Map([
		["alpha.extract", { definition: sampleProbeDefinition() }],
	]);

	try {
		await spy.client.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h1', 'probe', 'alpha.extract', '1', '{}')",
		});
		await spy.client.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json, started_at)
			      VALUES ('run-1', 'h1', 'alpha.extract', 'smoke', 'running', 'ds.json', 'ih', '{}', '2026-12-08T05:00:00.000Z')`,
		});

		// First load populates memo
		spy.clear();
		const idx1 = await loadRunIndex(spy.client, probes);
		assert.equal(idx1.length, 1);
		assert.equal(idx1[0]?.status, "running");
		assert.ok(
			spy.queries.some((q) =>
				q.includes("SELECT run_id, name, status FROM checks"),
			),
		);

		// Second load with zero changes hits invariant memo (no bulk table reads!)
		spy.clear();
		const idx2 = await loadRunIndex(spy.client, probes);
		assert.equal(idx2.length, 1);
		assert.equal(idx2[0]?.status, "running");
		assert.equal(
			spy.queries.some((q) =>
				q.includes("SELECT run_id, name, status FROM checks"),
			),
			false,
		);

		// Same-connection write (where SQLite PRAGMA data_version alone would NOT increment!)
		await spy.client.execute({
			sql: "UPDATE runs SET status = 'done', finished_at = '2026-12-08T05:00:09.000Z' WHERE run_id = 'run-1'",
		});
		await spy.client.execute({
			sql: "INSERT INTO metrics (run_id, name, value_json) VALUES ('run-1', 'score', '0.95')",
		});

		const idx3 = await loadRunIndex(spy.client, probes);
		assert.equal(idx3.length, 1);
		assert.equal(idx3[0]?.status, "done");
		assert.equal(idx3[0]?.headline.value, 0.95);
	} finally {
		rwClient.close();
	}
});

test("readDatasetPreview & datasetDetailOf: memoizes by mtimeMs:size and invalidates on file edit or delete", async () => {
	const fx = makeTempFixture();
	const writer = await createPlatformDb(fx.dbUrl);
	const datasetPath = path.join(fx.dir, "items.json");
	writeFileSync(
		datasetPath,
		JSON.stringify([{ id: "1", title: "First" }]),
		"utf8",
	);

	try {
		await writer.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h1', 'probe', 'alpha.extract', '1', '{}')",
		});
		await writer.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json, started_at)
			      VALUES ('run-ds-1', 'h1', 'alpha.extract', 'smoke', 'done', ?, 'ih', '{}', '2026-12-08T05:00:00.000Z')`,
			args: [datasetPath],
		});

		const p1 = await readDatasetPreview(datasetPath);
		assert.equal(p1.fromCache, false);
		assert.equal(p1.preview.exists, true);
		assert.equal(p1.preview.structure?.items, 1);

		const p2 = await readDatasetPreview(datasetPath);
		assert.equal(p2.fromCache, true);
		assert.equal(p2.preview.structure?.items, 1);

		// Modify file size + mtime -> cache invalidates immediately
		writeFileSync(
			datasetPath,
			JSON.stringify([
				{ id: "1", title: "First" },
				{ id: "2", title: "Second" },
			]),
			"utf8",
		);
		const future = new Date(Date.now() + 5_000);
		utimesSync(datasetPath, future, future);

		const p3 = await readDatasetPreview(datasetPath);
		assert.equal(p3.fromCache, false);
		assert.equal(p3.preview.structure?.items, 2);

		const index = await loadRunIndex(writer);
		const detail = await datasetDetailOf(writer, datasetPath, index);
		assert.equal(detail?.preview.structure?.items, 2);

		// Delete file -> returns exists:false honestly
		unlinkSync(datasetPath);
		const p4 = await readDatasetPreview(datasetPath);
		assert.equal(p4.fromCache, false);
		assert.deepEqual(p4.preview, { exists: false });
	} finally {
		writer.close();
	}
});

test("startBackgroundBatchPoller: starts and stops cleanly and skips in-process sync when live controller PID exists", async () => {
	const fx = makeTempFixture();
	const writer = await createPlatformDb(fx.dbUrl);
	const reader = await createPlatformReadDb(fx.dbUrl);
	const aqvenDir = path.join(fx.dir, ".aqven");
	mkdirSync(aqvenDir, { recursive: true });
	writeFileSync(
		path.join(aqvenDir, "controller.json"),
		JSON.stringify({
			controllerId: "ctl-live-test",
			epoch: 1,
			pid: process.pid,
			transport: "unix",
			endpoint: path.join(aqvenDir, "controller.sock"),
			authToken: "secret",
			workspaceRoot: fx.dir,
			aqvenDir,
			dbUrl: fx.dbUrl,
			startedAt: new Date().toISOString(),
		}),
		"utf8",
	);
	const spy = createSqlSpyClient(reader);
	const ctx: ApiContext = {
		client: spy.client,
		probes: new Map(),
		probeErrors: [],
		config: undefined,
		probeDir: fx.probeDir,
		dbUrl: fx.dbUrl,
		cwd: fx.dir,
	};
	const poller = startBackgroundBatchPoller(ctx, {
		label: "[test]",
		pollIntervalMs: 2_000,
		initialDelayMs: 50,
	});
	await new Promise((r) => setTimeout(r, 120));
	poller.stop();
	// Live controller PID prevented in-process batch poller from even querying batch_jobs!
	assert.equal(spy.queries.length, 0);
	reader.close();
	writer.close();
});

test("readApiPulse: 30s active watchdog bucket fires time-elapsed stall alerts without any DB write", async () => {
	const fx = makeTempFixture();
	const writer = await createPlatformDb(fx.dbUrl);
	const reader = await createPlatformReadDb(fx.dbUrl);
	const ctx: ApiContext = {
		client: reader,
		probes: new Map(),
		probeErrors: [],
		config: undefined,
		probeDir: fx.probeDir,
		pipelineDir: fx.pipelineDir,
		dbUrl: fx.dbUrl,
		cwd: fx.dir,
	};
	try {
		const t0 = 1_710_000_000_000;
		const createdIso = new Date(t0).toISOString();
		await writer.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hp-1', 'pipeline', 'pipe.stall', '1', '{}')",
		);
		await writer.execute({
			sql: `INSERT INTO pipeline_runs (pipeline_run_id, pipeline_hash, pipeline_id, kind, status, dataset_ref, mode, on_check_fail, concurrency, items_total, started_at)
			      VALUES ('pr-stall-1', 'hp-1', 'pipe.stall', 'full', 'waiting_batch', 'ds.json', 'settle', 'block', 2, 2, ?)`,
			args: [createdIso],
		});
		await writer.execute({
			sql: `INSERT INTO batch_jobs (batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index, transport_id, endpoint, model_requested, batch_model_id, status, total_requests, created_at)
			      VALUES ('bj-sub-1', 'pr-stall-1', 'pipe.stall', 's1', 1, 'mock', '/v1/batches', 'm1', 'm1', 'submitting', 2, ?)`,
			args: [createdIso],
		});

		// At t0 + 10s (< 180s stale threshold): 0 critical alerts
		const pEarly = await readApiPulse(ctx, { nowMs: t0 + 10_000 });
		assert.equal(pEarly.snapshot.active.criticalAlerts, 0);

		// At t0 + 240s (> 180s stale threshold, new 30s bucket, ZERO DB writes so PRAGMA data_version is unchanged!):
		const pStalled = await readApiPulse(ctx, { nowMs: t0 + 240_000 });
		assert.ok((pStalled.snapshot.active.criticalAlerts ?? 0) >= 1);
		assert.equal(pStalled.snapshot.active.controllerHealth, "critical");
		assert.notEqual(
			pStalled.snapshot.stamps.incidents,
			pEarly.snapshot.stamps.incidents,
		);
		assert.notEqual(pStalled.etag, pEarly.etag);
	} finally {
		reader.close();
		writer.close();
	}
});

test("covering read indexes satisfy pulse & active journal queries without overflow table scans and loadRunIndex aggregates active pipeline runs from pipeline_stage_results", async () => {
	const fx = makeTempFixture();
	const writer = await createPlatformDb(fx.dbUrl);
	const reader = await createPlatformReadDb(fx.dbUrl);
	try {
		for (const sql of [
			"EXPLAIN QUERY PLAN SELECT COUNT(*), SUM(status = 'success') FROM steps WHERE run_id IN (SELECT run_id FROM runs WHERE status IN ('running', 'suspended'))",
			"EXPLAIN QUERY PLAN SELECT COUNT(*), SUM(status = 'ok') FROM attempts WHERE run_id IN (SELECT run_id FROM runs WHERE status IN ('running', 'suspended'))",
		]) {
			const plan = await reader.execute(sql);
			const details = plan.rows.map((r) => String(r.detail)).join(" | ");
			assert.match(details, /USING COVERING INDEX/);
		}

		await writer.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hp-fast', 'pipeline', 'pipe.fast', '1', '{}')",
		);
		await writer.execute(
			`INSERT INTO pipeline_runs (pipeline_run_id, pipeline_hash, pipeline_id, kind, status, dataset_ref, mode, on_check_fail, concurrency, items_total, started_at)
			 VALUES ('pr-fast-1', 'hp-fast', 'pipe.fast', 'full', 'waiting_batch', 'ds.json', 'settle', 'block', 4, 2, '2026-12-21T00:00:00.000Z')`,
		);
		await writer.execute(
			`INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, pipeline_run_id, pipeline_id, item_key, suspend_json, resolved_policy_json, started_at)
			 VALUES ('run-fast-1', 'hp-fast', 'pipe.fast', 'full', 'suspended', 'ds.json', 'ih-1', 'pr-fast-1', 'pipe.fast', 'item-1', '{"reasonCode":"waiting_batch"}', '{}', '2026-12-21T00:00:01.000Z')`,
		);
		await writer.execute(
			`INSERT INTO pipeline_stage_results (pipeline_run_id, run_id, item_key, stage_id, node_kind, status, input_tokens, output_tokens, cost_usd, started_at, finished_at)
			 VALUES ('pr-fast-1', 'run-fast-1', 'item-1', 's1', 'probe', 'done', 1200, 300, 0.0125, '2026-12-21T00:00:01.000Z', '2026-12-21T00:00:02.000Z')`,
		);
		await writer.execute(
			`INSERT INTO attempts (attempt_id, run_id, stage_id, attempt_seq, status, usage_json, started_at)
			 VALUES ('att-s1', 'run-fast-1', 's1', 1, 'ok', '{"inputTokens":1200,"outputTokens":300,"raw":{"cost":0.0125}}', '2026-12-21T00:00:01.000Z')`,
		);
		await writer.execute(
			`INSERT INTO attempts (attempt_id, run_id, stage_id, attempt_seq, status, usage_json, started_at)
			 VALUES ('att-s2', 'run-fast-1', 's2', 2, 'ok', '{"inputTokens":400,"outputTokens":100,"raw":{"cost":0.005}}', '2026-12-21T00:00:03.000Z')`,
		);

		const index = await loadRunIndex(reader);
		const rec = index.find((r) => r.id === "run-fast-1");
		assert.ok(rec);
		assert.deepEqual(rec.attempts, { ok: 2, total: 2 });
		assert.equal(Math.round(rec.costUsd * 10000) / 10000, 0.0175);
		assert.equal(rec.tokensIn, 1600);
		assert.equal(rec.tokensOut, 400);
	} finally {
		reader.close();
		writer.close();
	}
});
