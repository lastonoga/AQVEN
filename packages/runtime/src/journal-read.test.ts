import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import { createClient } from "@libsql/client";
import {
	type JournalCommand,
	type JournalCommandArgs,
	executeJournalCommand,
	resolveJournalId,
} from "./journal-read";
import { diffDefinitionContent } from "./journal-read/diff";
import type { StepDetailDto } from "./journal-read/dto";

function tempPath(name = "journal.db"): {
	dir: string;
	file: string;
	url: string;
} {
	const dir = mkdtempSync(path.join(tmpdir(), "journal-read-test-"));
	const file = path.join(dir, name);
	return { dir, file, url: `file:${file}` };
}

function args(
	positionals: string[] = [],
	flags: Record<string, string> = {},
): JournalCommandArgs {
	return { positionals, flags: new Map(Object.entries(flags)) };
}

async function invoke(
	command: JournalCommand,
	parsed: JournalCommandArgs,
	dbUrl: string,
	cwd?: string,
): Promise<{ code: number; output: string; errors: string[] }> {
	const output: string[] = [];
	const errors: string[] = [];
	const code = await executeJournalCommand(command, parsed, {
		dbUrl,
		cwd,
		log: (line) => output.push(line),
		error: (line) => errors.push(line),
	});
	return { code, output: output.join("\n"), errors };
}

type TestData = TestData[] & {
	[key: string]: unknown;
	runId?: string;
	attempts?: { items: TestData[] };
	reportState?: string;
	infra?: { totalCost: number };
	items?: TestData[];
	recomputeCommand?: string;
	golden?: TestData;
	wouldUpdate?: { attemptIds: string[]; stepIds: string[] };
	applied?: boolean;
	out?: { path: string; bytes: number; sha256: string };
};

async function jsonResult(
	command: JournalCommand,
	parsed: JournalCommandArgs,
	dbUrl: string,
	cwd?: string,
) {
	const result = await invoke(command, parsed, dbUrl, cwd);
	assert.equal(result.code, 0, result.errors.join("\n"));
	return JSON.parse(result.output) as {
		schemaVersion: 1;
		data: TestData;
		page: unknown;
	};
}

async function tableCounts(dbUrl: string): Promise<Record<string, number>> {
	const client = await createPlatformReadDb(dbUrl);
	try {
		const tables = await client.execute(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
		);
		const counts: Record<string, number> = {};
		for (const row of tables.rows) {
			const name = String(row.name);
			const result = await client.execute(
				`SELECT COUNT(*) AS n FROM "${name.replaceAll('"', '""')}"`,
			);
			counts[name] = Number(result.rows[0]?.n);
		}
		return counts;
	} finally {
		client.close();
	}
}

async function seedDatabase(dbUrl: string): Promise<void> {
	const client = await createPlatformDb(dbUrl);
	try {
		await client.execute({
			sql: `INSERT INTO definitions (hash, kind, id, version, content_json, graph_json, created_at)
			      VALUES ('hash-alpha', 'probe', 'probe.alpha', '1', ?, ?,
			              '2026-11-20T09:00:00.000Z'),
			             ('hash-beta', 'probe', 'probe.beta', '2', ?, NULL,
			              '2026-11-21T09:00:00.000Z')`,
			args: [
				JSON.stringify({
					agents: [{ name: "extractor", model: "model/old" }],
					items: [{ itemKey: "x", value: 1 }],
				}),
				JSON.stringify({ nodes: [{ id: "extract" }] }),
				JSON.stringify({
					agents: [{ name: "extractor", model: "model/new" }],
					items: [
						{ itemKey: "y", value: 2 },
						{ itemKey: "x", value: 3 },
					],
				}),
			],
		});
		const runs = [
			{
				id: "run-alpha-0001",
				hash: "hash-alpha",
				probe: "probe.alpha",
				status: "running",
				matrix: "matrix-one",
				started: "2026-11-20T10:00:00.000Z",
				finished: null,
			},
			{
				id: "run-alpha-0002",
				hash: "hash-alpha",
				probe: "probe.alpha",
				status: "done",
				matrix: "matrix-one",
				started: "2026-11-20T10:00:00.000Z",
				finished: "2026-11-20T10:01:00.000Z",
			},
			{
				id: "run-beta-0001",
				hash: "hash-beta",
				probe: "probe.beta",
				status: "done",
				matrix: "matrix-two",
				started: "2026-11-21T10:00:00.000Z",
				finished: "2026-11-21T10:01:00.000Z",
			},
		];
		for (const run of runs) {
			await client.execute({
				sql: `INSERT INTO runs
				      (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
				       matrix_id, variant_json, model_requested, resolved_policy_json,
				       stats_json, error, started_at, finished_at)
				      VALUES (?, ?, ?, 'smoke', ?, 'dataset.json', 'input-hash', ?, '{"rep":1}',
				              'model/test', '{"concurrencyLimit":2}', '{"attempts":{"total":1}}',
				              NULL, ?, ?)`,
				args: [
					run.id,
					run.hash,
					run.probe,
					run.status,
					run.matrix,
					run.started,
					run.finished,
				],
			});
			await client.execute({
				sql: "INSERT INTO run_inputs (run_id, input_json) VALUES (?, '{\"items\":[1]}')",
				args: [run.id],
			});
		}
		await client.execute({
			sql: `INSERT INTO steps
			      (step_row_id, run_id, step_id, step_type, name, status, input_json,
			       output_json, started_at)
			      VALUES ('step-running', 'run-alpha-0001', 'extract', 'batch', 'Extract',
			              'running', '{"keep":"input"}', '{"keep":"output"}',
			              '2026-11-20T10:00:01.000Z')`,
		});
		await client.execute({
			sql: `INSERT INTO attempts
			      (attempt_id, run_id, step_row_id, stage, item_key, agent_name,
			       model_requested, model_observed, provider_observed, attempt_seq, status,
			       input_json, prompt, model_messages, raw_output, parsed_output,
			       finish_reason, usage_json, started_at)
			      VALUES ('attempt-0001', 'run-alpha-0001', 'step-running', 'extract', 'item-1',
			              'agent', 'model/test', 'model/test-v1', 'provider', 1, 'running',
			              '{"keep":"attempt-input"}', 'prompt body', '[{"role":"user"}]',
			              'raw-secret-body', '{"keep":"parsed"}', 'stop',
			              '{"inputTokens":10}', '2026-11-20T10:00:02.000Z'),
			             ('attempt-0002', 'run-alpha-0002', NULL, 'extract', 'item-2',
			              'agent', 'model/test', 'model/test-v1', 'provider', 1, 'ok',
			              NULL, NULL, NULL, 'done raw', '{"ok":true}', 'stop',
			              '{"inputTokens":5}', '2026-11-20T10:00:02.000Z')`,
		});
		await client.execute({
			sql: `INSERT INTO artifacts (run_id, name, json, created_at)
			      VALUES ('run-alpha-0001', 'result', '{"items":[1]}',
			              '2026-11-20T10:00:03.000Z')`,
		});
		const projectDir = path.dirname(dbUrl.slice("file:".length));
		const externalDir = path.join(
			projectDir,
			".aqven",
			"runs",
			"probe.alpha",
			"run-alpha-0001.steps",
		);
		mkdirSync(externalDir, { recursive: true });
		const externalPath = path.join(externalDir, "step-external.input.json");
		writeFileSync(externalPath, '{"full":"external step input"}');
		await client.execute({
			sql: `INSERT INTO steps
			      (step_row_id, run_id, step_id, step_type, status, input_json, started_at)
			      VALUES ('step-external', 'run-alpha-0001', 'external', 'transform', 'success', ?,
			              '2026-11-20T10:00:04.000Z')`,
			args: [
				JSON.stringify({
					truncated: true,
					sizeBytes: 28,
					head: '{"full":',
					file: "run-alpha-0001.steps/step-external.input.json",
				}),
			],
		});
		await client.execute({
			sql: `INSERT INTO verdicts
			      (verdict_id, target_kind, target_key, run_id, verdict, candidate_json,
			       correction_json, rationale, created_at)
			      VALUES ('verdict-keep', 'item', 'batch-1', 'run-alpha-0002', 'keep',
			              '{"name":"A"}', NULL, 'keep it', '2026-11-20T12:00:00.000Z'),
			             ('verdict-fix', 'item', 'batch-2', 'run-alpha-0001', 'fix',
			              '{"name":"B"}', '{"name":"B fixed"}', 'fix it',
			              '2026-11-20T12:01:00.000Z'),
			             ('verdict-zone', 'zone', 'zone-1', 'run-alpha-0002', 'drop',
			              '{"zoneId":"zone-1"}', NULL, NULL, '2026-11-20T12:02:00.000Z')`,
		});
		await client.execute({
			sql: `INSERT INTO golden_sets (golden_id, name, version, status, created_at)
			      VALUES ('golden-0001', 'golden.demo', 1, 'approved', '2026-11-20T13:00:00.000Z'),
			             ('golden-0002', 'golden.demo', 2, 'draft', '2026-11-21T13:00:00.000Z')`,
		});
		await client.execute({
			sql: `INSERT INTO golden_items (golden_id, item_key, payload_json, source_verdict_id)
			      VALUES ('golden-0001', 'item-a', '{"name":"A"}', 'verdict-keep'),
			             ('golden-0001', 'item-b', '{"name":"B fixed"}', 'verdict-fix'),
			             ('golden-0002', 'item-c', '{"name":"C"}', NULL)`,
		});
		await client.execute({
			sql: `INSERT INTO stability_reports
			      (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at)
			      VALUES ('matrix-one', 'matrix', 'probe.alpha', 'stored-fingerprint', ?,
			              '2026-11-20T11:00:00.000Z')`,
			args: [
				JSON.stringify({
					schemaVersion: 1,
					report: {
						passAt1: 0.5,
						passAtM: 0.25,
						partitionReport: {
							status: "ok",
							runIds: ["run-a", "run-b"],
							universeSize: 4,
							pairCount: 1,
							ari: { mean: 0.738, min: 0.586, max: 0.946 },
							exactPairs: 1,
							exactPairRate: 1,
							degeneratePairs: 0,
						},
						infra: {
							done: 1,
							error: 0,
							retries: 2,
							errorAttempts: 0,
							runawayAttempts: 0,
							totalCost: 0.125,
							durationMs: null,
						},
					},
					itemsByRun: {},
					goldenItems: [],
					itemAnalysis: [
						{
							id: "item",
							text: "Stored item",
							kind: "flaky",
							present: 1,
							runs: 2,
						},
					],
					display: {},
				}),
			],
		});
	} finally {
		client.close();
	}
}

test("dispatcher lets a probe named finalize use the normal --dataset execution path", () => {
	const emptyProbes = tempPath();
	const result = spawnSync(
		process.execPath,
		[
			path.resolve("node_modules/tsx/dist/cli.mjs"),
			"--conditions=@aqven/source",
			path.resolve("packages/runtime/src/cli.ts"),
			"run",
			"finalize",
			"--dataset",
			"dataset.json",
		],
		{
			cwd: path.resolve("."),
			env: { ...process.env, PROBE_DIR: emptyProbes.dir },
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Unknown probe "finalize"/);
	assert.doesNotMatch(result.stderr, /run finalize requires a run id/);
});

test("read-only connector: missing DB is not created; writes fail and bytes stay unchanged", async () => {
	const missing = tempPath("missing.db");
	await assert.rejects(createPlatformReadDb(missing.url));
	assert.equal(existsSync(missing.file), false, "mode=ro must not create a DB");

	const existing = tempPath();
	await seedDatabase(existing.url);
	const before = readFileSync(existing.file);
	const client = await createPlatformReadDb(existing.url);
	try {
		const queryOnly = await client.execute("PRAGMA query_only");
		assert.equal(Number(queryOnly.rows[0]?.query_only), 1);
		const busy = await client.execute("PRAGMA busy_timeout");
		assert.ok(
			Number(busy.rows[0]?.timeout) > 0,
			"a reader must wait out a transient lock, not fail at busy_timeout=0 (owner WRITE-perf)",
		);
		const rows = await client.execute("SELECT COUNT(*) AS n FROM runs");
		assert.equal(Number(rows.rows[0]?.n), 3);
		await assert.rejects(
			client.execute(
				"INSERT INTO run_notes (note_id, run_id, kind, text) VALUES ('n', 'run-alpha-0001', 'human', 'forbidden')",
			),
			/readonly|query_only/i,
		);
		await client.execute("PRAGMA query_only = OFF");
		await assert.rejects(
			client.execute(
				"INSERT INTO run_notes (note_id, run_id, kind, text) VALUES ('n2', 'run-alpha-0001', 'human', 'forbidden even without query_only')",
			),
			/readonly/i,
			"SQLite mode=ro must still deny writes when the connection guard is removed",
		);
	} finally {
		client.close();
	}
	assert.deepEqual(readFileSync(existing.file), before);
});

test("prefix resolver: exact id wins; ambiguous prefix reports deterministic candidates", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const exact = await jsonResult(
		"run",
		args(["run-alpha-0001"], { "--json": "true" }),
		db.url,
	);
	assert.equal(exact.data.runId, "run-alpha-0001");

	await assert.rejects(
		executeJournalCommand("run", args(["run-alpha"], { "--json": "true" }), {
			dbUrl: db.url,
		}),
		(error: unknown) => {
			const candidate = error as {
				code?: string;
				candidates?: string[];
				message?: string;
			};
			assert.equal(candidate.code, "ambiguous_id");
			assert.deepEqual(candidate.candidates, [
				"run-alpha-0001",
				"run-alpha-0002",
			]);
			assert.match(candidate.message ?? "", /run-alpha-0001/);
			return true;
		},
	);
});

test("prefix matching is binary and candidate truncation is reported only when needed", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const writer = await createPlatformDb(db.url);
	try {
		for (const id of ["AB-1", "ab-2"]) {
			await writer.execute({
				sql: `INSERT INTO attempts (attempt_id, run_id, attempt_seq, status, started_at)
				      VALUES (?, 'run-alpha-0001', 1, 'ok', '2026-11-20T10:00:00.000Z')`,
				args: [id],
			});
		}
	} finally {
		writer.close();
	}
	const client = await createPlatformReadDb(db.url);
	try {
		assert.equal(await resolveJournalId(client, "attempt", "ab"), "ab-2");
	} finally {
		client.close();
	}

	const six = tempPath();
	await seedDatabase(six.url);
	const sixWriter = await createPlatformDb(six.url);
	try {
		for (let index = 0; index < 6; index += 1) {
			await sixWriter.execute({
				sql: `INSERT INTO attempts (attempt_id, run_id, attempt_seq, status, started_at)
				      VALUES (?, 'run-alpha-0001', 1, 'ok', '2026-11-20T10:00:00.000Z')`,
				args: [`shared-${index}`],
			});
		}
	} finally {
		sixWriter.close();
	}
	const sixReader = await createPlatformReadDb(six.url);
	try {
		await assert.rejects(
			resolveJournalId(sixReader, "attempt", "shared"),
			(error: unknown) => {
				const candidate = error as { candidates?: string[]; message?: string };
				assert.equal(candidate.candidates?.length, 6);
				assert.doesNotMatch(candidate.message ?? "", /showing first 6/);
				return true;
			},
		);
	} finally {
		sixReader.close();
	}
});

test("--json has a stable DTO envelope, deterministic total order, and bounded page metadata", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const result = await jsonResult(
		"runs",
		args([], { "--json": "true", "--limit": "1" }),
		db.url,
	);
	assert.deepEqual(Object.keys(result), ["schemaVersion", "data", "page"]);
	assert.equal(result.schemaVersion, 1);
	assert.deepEqual(result.page, { limit: 1, returned: 1, hasMore: true });
	assert.equal(result.data[0].runId, "run-beta-0001");
	assert.equal("run_id" in result.data[0], false);
	assert.deepEqual(Object.keys(result.data[0]), [
		"runId",
		"probeId",
		"probeHash",
		"kind",
		"status",
		"datasetRef",
		"inputHash",
		"matrixId",
		"variant",
		"modelRequested",
		"startedAt",
		"finishedAt",
	]);

	const ties = await jsonResult(
		"runs",
		args([], { "--json": "true", "--probe": "probe.alpha" }),
		db.url,
	);
	assert.deepEqual(
		ties.data.map((run) => run.runId),
		["run-alpha-0002", "run-alpha-0001"],
	);
});

test("enum filters use DB domains and never silently discard extra kind values", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	await assert.rejects(
		executeJournalCommand("runs", args([], { "--status": "done,deleted" }), {
			dbUrl: db.url,
		}),
		(error: unknown) =>
			(error as { code?: string }).code === "invalid_argument",
	);
	await assert.rejects(
		executeJournalCommand("runs", args([], { "--kind": "smoke,full" }), {
			dbUrl: db.url,
		}),
		(error: unknown) =>
			(error as { code?: string }).code === "invalid_argument",
	);
});

test("unknown stored status is preserved as the raw value", async () => {
	const db = tempPath();
	const client = createClient({ url: db.url });
	try {
		await client.execute(`CREATE TABLE runs (
			run_id TEXT PRIMARY KEY, probe_hash TEXT, probe_id TEXT, kind TEXT,
			status TEXT, dataset_ref TEXT, input_hash TEXT, matrix_id TEXT,
			variant_json TEXT, model_requested TEXT, started_at TEXT, finished_at TEXT
		)`);
		await client.execute(`INSERT INTO runs VALUES (
			'future-run', 'hash', 'probe', 'future-kind', 'future-status', 'dataset',
			'input', NULL, NULL, NULL, '2026-11-21T00:00:00.000Z', NULL
		)`);
	} finally {
		client.close();
	}
	const result = await jsonResult(
		"runs",
		args([], { "--json": "true" }),
		db.url,
	);
	assert.equal(result.data[0].status, "future-status");
	assert.equal(result.data[0].kind, "future-kind");
});

test("run attempt list exposes metadata and body sizes, never raw or parsed bodies", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const result = await jsonResult(
		"run",
		args(["run-alpha-0001"], { "--json": "true", "--attempts": "true" }),
		db.url,
	);
	const attempt = result.data.attempts?.items[0];
	assert.ok(attempt);
	assert.equal(attempt.attemptId, "attempt-0001");
	assert.equal(attempt.status, "running");
	assert.deepEqual(attempt.raw, { absent: false, bytes: 15, jsonValid: null });
	assert.deepEqual(attempt.parsed, {
		absent: false,
		bytes: 17,
		jsonValid: true,
	});
	assert.equal(JSON.stringify(result.data).includes("raw-secret-body"), false);
	assert.equal(JSON.stringify(result.data).includes("attempt-input"), false);
});

test("attempt --raw --out writes exact bytes and reports path, bytes and sha256", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const out = path.join(db.dir, "raw.txt");
	const result = await jsonResult(
		"attempt",
		args(["attempt-0001"], { "--json": "true", "--raw": "true", "--out": out }),
		db.url,
	);
	assert.equal(readFileSync(out, "utf8"), "raw-secret-body");
	assert.deepEqual(result.data.out, {
		path: out,
		bytes: 15,
		sha256: createHash("sha256").update("raw-secret-body").digest("hex"),
	});
	assert.equal(
		"rawBody" in result.data,
		false,
		"body is not repeated in the envelope",
	);
	assert.equal(JSON.stringify(result.data).includes("raw-secret-body"), false);
});

test("binary legacy bodies keep byte descriptors and --out exports exact stored bytes", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const writer = await createPlatformDb(db.url);
	try {
		await writer.execute(
			"UPDATE attempts SET parsed_output = CAST(x'FF' AS BLOB), prompt = CAST(x'FF' AS BLOB) WHERE attempt_id = 'attempt-0001'",
		);
	} finally {
		writer.close();
	}
	const listed = await jsonResult(
		"run",
		args(["run-alpha-0001"], { "--json": "true", "--attempts": "true" }),
		db.url,
	);
	assert.equal(
		listed.data.attempts?.items[0]?.parsed &&
			(listed.data.attempts.items[0].parsed as { jsonValid?: boolean })
				.jsonValid,
		false,
	);
	const out = path.join(db.dir, "prompt.bin");
	const exported = await jsonResult(
		"attempt",
		args(["attempt-0001"], {
			"--json": "true",
			"--prompt": "true",
			"--out": out,
		}),
		db.url,
	);
	assert.deepEqual(readFileSync(out), Buffer.from([0xff]));
	assert.deepEqual(exported.data.out, {
		path: out,
		bytes: 1,
		sha256: createHash("sha256")
			.update(Buffer.from([0xff]))
			.digest("hex"),
	});
});

test("matrix reads only the stored report and surfaces stale/not_computed with a recompute hint", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const stale = await jsonResult(
		"matrix",
		args(["matrix-one"], {
			"--json": "true",
			"--infra": "true",
			"--items": "true",
		}),
		db.url,
	);
	assert.equal(stale.data.reportState, "stale");
	assert.equal(stale.data.infra?.totalCost, 0.125);
	assert.equal(stale.data.items?.[0]?.text, "Stored item");
	assert.equal(
		stale.data.recomputeCommand,
		"aqven stability recompute matrix-one",
	);

	const missing = await jsonResult(
		"matrix",
		args(["matrix-two"], { "--json": "true", "--report": "true" }),
		db.url,
	);
	assert.equal(missing.data.reportState, "not_computed");
	assert.equal("report" in missing.data, false);
	assert.equal(
		missing.data.recomputeCommand,
		"aqven stability recompute matrix-two",
	);
});

test("run --golden reads the persisted report (state + recompute hint); --recompute refreshes it", async () => {
	const db = tempPath();
	const client = await createPlatformDb(db.url);
	try {
		await client.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-golden', 'probe', 'probe.golden', '1', '{}')",
		);
		await client.execute(
			"INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json) VALUES ('run-golden-0001', 'hash-golden', 'probe.golden', 'smoke', 'done', 'dataset', 'input', '{}')",
		);
		await client.execute(
			"INSERT INTO artifacts (run_id, name, json) VALUES ('run-golden-0001', 'result', '{\"names\":[\"alpha\"]}')",
		);
		await client.execute(
			"INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('golden-v1', 'gold', 1, 'approved')",
		);
		await client.execute(
			"INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-v1', 'item-0', '{\"name\":\"alpha\"}')",
		);
	} finally {
		client.close();
	}
	const probesDir = path.join(db.dir, "probes");
	mkdirSync(path.join(probesDir, "golden"), { recursive: true });
	writeFileSync(
		path.join(probesDir, "golden", "probe.ts"),
		`export const probe = {
			id: "probe.golden", version: 1, build: () => { throw new Error("not run"); },
			golden: { set: "gold" },
			stability: {
				items: (result: { names: string[] }) => result.names.map((name) => ({ name })),
				identity: "name",
				fields: { name: "exact" },
			}
		};`,
	);
	const previousProbeDir = process.env.PROBE_DIR;
	process.env.PROBE_DIR = probesDir;
	try {
		const missing = await jsonResult(
			"run",
			args(["run-golden-0001"], { "--json": "true", "--golden": "true" }),
			db.url,
		);
		assert.equal(missing.data.golden?.state, "not_computed");
		assert.equal(
			missing.data.golden?.recomputeCommand,
			"aqven run run-golden-0001 --golden --recompute",
		);
		assert.equal(
			"comparison" in (missing.data.golden ?? {}),
			false,
			"a read never computes the comparison",
		);

		const recomputed = await jsonResult(
			"run",
			args(["run-golden-0001"], {
				"--json": "true",
				"--golden": "true",
				"--recompute": "true",
			}),
			db.url,
		);
		assert.equal(recomputed.data.golden?.state, "fresh");
		const comparison = recomputed.data.golden?.comparison as
			| { totals?: { golden?: number; matched?: number } }
			| undefined;
		assert.equal(comparison?.totals?.golden, 1);
		assert.equal(comparison?.totals?.matched, 1);

		const fresh = await jsonResult(
			"run",
			args(["run-golden-0001"], { "--json": "true", "--golden": "true" }),
			db.url,
		);
		assert.equal(fresh.data.golden?.state, "fresh");

		const writer = await createPlatformDb(db.url);
		try {
			await writer.execute(
				"INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('golden-v2', 'gold', 2, 'approved')",
			);
			await writer.execute(
				"INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-v2', 'item-0', '{\"name\":\"alpha\"}'), ('golden-v2', 'item-1', '{\"name\":\"beta\"}')",
			);
		} finally {
			writer.close();
		}
		const stale = await invoke(
			"run",
			args(["run-golden-0001"], { "--golden": "true" }),
			db.url,
		);
		assert.equal(stale.code, 0, stale.errors.join("\n"));
		assert.match(stale.output, /GOLDEN state=stale/);
		assert.match(stale.output, /--golden --recompute/);
	} finally {
		if (previousProbeDir === undefined)
			Reflect.deleteProperty(process.env, "PROBE_DIR");
		else process.env.PROBE_DIR = previousProbeDir;
	}
});

test("matrices preserve comma-containing probe ids", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const client = await createPlatformDb(db.url);
	try {
		await client.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-comma', 'probe', 'probe,comma', '1', '{}')",
		);
		await client.execute(`INSERT INTO runs
			(run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			 matrix_id, resolved_policy_json, started_at)
			VALUES ('run-comma', 'hash-comma', 'probe,comma', 'smoke', 'done', 'd', 'i',
			        'matrix-comma', '{}', '2026-11-21T11:00:00.000Z')`);
	} finally {
		client.close();
	}
	const result = await jsonResult(
		"matrices",
		args([], { "--json": "true" }),
		db.url,
	);
	const matrix = result.data.find((entry) => entry.matrixId === "matrix-comma");
	assert.deepEqual(matrix?.probeIds, ["probe,comma"]);
});

test("report-only matrix remains readable from its saved report", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const client = await createPlatformDb(db.url);
	try {
		await client.execute(`INSERT INTO stability_reports
			(scope_id, report_kind, probe_id, fingerprint, report_json, computed_at)
			SELECT 'matrix-report-only', report_kind, probe_id, fingerprint, report_json, computed_at
			FROM stability_reports WHERE scope_id = 'matrix-one'`);
	} finally {
		client.close();
	}
	const result = await jsonResult(
		"matrix",
		args(["matrix-report-only"], { "--json": "true", "--report": "true" }),
		db.url,
	);
	assert.equal(result.data.runCount, 0);
	assert.equal(result.data.reportState, "stale");
	assert.equal((result.data.report as { passAt1?: number })?.passAt1, 0.5);
	assert.equal(
		(
			result.data.report as {
				partitionReport?: { ari?: { mean?: number } };
			}
		).partitionReport?.ari?.mean,
		0.738,
		"--report --json exposes the persisted partitionReport",
	);
	const text = await invoke(
		"matrix",
		args(["matrix-report-only"], { "--report": "true" }),
		db.url,
	);
	assert.equal(text.code, 0, text.errors.join("\n"));
	assert.match(
		text.output,
		/PARTITION: status=ok runs=2 universe=4 pairs=1 ARI mean=0\.738 min=0\.586 max=0\.946 exact=100\.0% \(1\/1\) degenerate=0/,
	);
});

test("finalize dry-run changes nothing; --yes atomically finalizes only lifecycle fields and audits", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const readRows = async () => {
		const client = await createPlatformReadDb(db.url);
		try {
			const [run, step, attempt, events] = await Promise.all([
				client.execute("SELECT * FROM runs WHERE run_id = 'run-alpha-0001'"),
				client.execute(
					"SELECT * FROM steps WHERE step_row_id = 'step-running'",
				),
				client.execute(
					"SELECT * FROM attempts WHERE attempt_id = 'attempt-0001'",
				),
				client.execute(
					"SELECT * FROM run_events WHERE run_id = 'run-alpha-0001'",
				),
			]);
			return {
				run: run.rows[0],
				step: step.rows[0],
				attempt: attempt.rows[0],
				events: events.rows,
			};
		} finally {
			client.close();
		}
	};
	const before = await readRows();
	const dry = await jsonResult(
		"finalize",
		args(["finalize", "run-alpha-0001"], {
			"--json": "true",
			"--orphaned": "true",
			"--reason": "worker disappeared",
		}),
		db.url,
	);
	assert.equal(dry.data.applied, false);
	assert.deepEqual(dry.data.wouldUpdate?.attemptIds, ["attempt-0001"]);
	assert.deepEqual(dry.data.wouldUpdate?.stepIds, ["step-running"]);
	assert.deepEqual(await readRows(), before);

	const applied = await jsonResult(
		"finalize",
		args(["finalize", "run-alpha-0001"], {
			"--json": "true",
			"--orphaned": "true",
			"--reason": "worker disappeared",
			"--yes": "true",
		}),
		db.url,
	);
	assert.equal(applied.data.applied, true);
	const after = await readRows();
	assert.equal(after.run?.status, "error");
	assert.match(String(after.run?.error), /worker disappeared/);
	assert.ok(after.run?.finished_at);
	assert.equal(after.run?.stats_json, before.run?.stats_json);
	assert.equal(after.step?.status, "error");
	assert.equal(after.step?.output_json, before.step?.output_json);
	assert.equal(after.attempt?.status, "error");
	assert.equal(after.attempt?.raw_output, before.attempt?.raw_output);
	assert.equal(after.attempt?.parsed_output, before.attempt?.parsed_output);
	assert.equal(after.events.length, 1);
	assert.equal(after.events[0]?.type, "run_orphaned_finalized");
	const payload = JSON.parse(String(after.events[0]?.payload_json));
	assert.equal(payload.reason, "worker disappeared");

	await assert.rejects(
		executeJournalCommand(
			"finalize",
			args(["finalize", "run-alpha-0001"], {
				"--orphaned": "true",
				"--reason": "second attempt",
				"--yes": "true",
			}),
			{ dbUrl: db.url },
		),
		(error: unknown) => (error as { code?: string }).code === "terminal_run",
	);
	assert.equal(
		(await readRows()).events.length,
		1,
		"terminal refusal writes no audit event",
	);
});

test("finalize can close a killed UI run as aborted through the journaled path", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const result = await jsonResult(
		"finalize",
		args(["finalize", "run-alpha-0001"], {
			"--json": "true",
			"--orphaned": "true",
			"--reason": "stopped from UI after SIGKILL",
			"--status": "aborted",
			"--yes": "true",
		}),
		db.url,
	);
	assert.equal(result.data.applied, true);
	const client = await createPlatformReadDb(db.url);
	try {
		const run = await client.execute(
			"SELECT status, error FROM runs WHERE run_id = 'run-alpha-0001'",
		);
		assert.equal(run.rows[0]?.status, "aborted");
		assert.match(String(run.rows[0]?.error), /stopped from UI/);
		const events = await client.execute(
			"SELECT type FROM run_events WHERE run_id = 'run-alpha-0001'",
		);
		assert.deepEqual(
			events.rows.map((row) => row.type),
			["run_orphaned_finalized"],
		);
	} finally {
		client.close();
	}
});

test("aborted finalization closes orphaned lifecycle rows left by graceful SIGTERM", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const setup = await createPlatformDb(db.url);
	await setup.execute(
		"UPDATE runs SET status = 'aborted' WHERE run_id = 'run-alpha-0001'",
	);
	setup.close();
	await jsonResult(
		"finalize",
		args(["finalize", "run-alpha-0001"], {
			"--json": "true",
			"--orphaned": "true",
			"--reason": "graceful UI stop left running rows",
			"--status": "aborted",
			"--yes": "true",
		}),
		db.url,
	);
	const client = await createPlatformReadDb(db.url);
	try {
		const run = await client.execute(
			"SELECT status FROM runs WHERE run_id = 'run-alpha-0001'",
		);
		assert.equal(run.rows[0]?.status, "aborted");
		const step = await client.execute(
			"SELECT status FROM steps WHERE step_row_id = 'step-running'",
		);
		assert.equal(step.rows[0]?.status, "error");
		const attempt = await client.execute(
			"SELECT status FROM attempts WHERE attempt_id = 'attempt-0001'",
		);
		assert.equal(attempt.rows[0]?.status, "error");
	} finally {
		client.close();
	}
});

test("finalize rejects explicit false safety flags without writing", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	await assert.rejects(
		executeJournalCommand(
			"finalize",
			args(["finalize", "run-alpha-0001"], {
				"--orphaned": "false",
				"--reason": "false is not consent",
			}),
			{ dbUrl: db.url },
		),
		(error: unknown) =>
			(error as { code?: string }).code === "invalid_argument",
	);
	await assert.rejects(
		executeJournalCommand(
			"finalize",
			args(["finalize", "run-alpha-0001"], {
				"--orphaned": "true",
				"--reason": "false is not apply consent",
				"--yes": "false",
			}),
			{ dbUrl: db.url },
		),
		(error: unknown) =>
			(error as { code?: string }).code === "invalid_argument",
	);
	const client = await createPlatformReadDb(db.url);
	try {
		const run = await client.execute(
			"SELECT status, error FROM runs WHERE run_id = 'run-alpha-0001'",
		);
		assert.deepEqual(run.rows[0], { status: "running", error: null });
	} finally {
		client.close();
	}
});

test("terminal finalize is refused even in read-only dry-run", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	await assert.rejects(
		executeJournalCommand(
			"finalize",
			args(["finalize", "run-alpha-0002"], {
				"--orphaned": "true",
				"--reason": "must not plan a terminal run",
			}),
			{ dbUrl: db.url },
		),
		(error: unknown) => (error as { code?: string }).code === "terminal_run",
	);
	const client = await createPlatformReadDb(db.url);
	try {
		const events = await client.execute(
			"SELECT COUNT(*) AS n FROM run_events WHERE run_id = 'run-alpha-0002'",
		);
		assert.equal(Number(events.rows[0]?.n), 0);
	} finally {
		client.close();
	}
});

test("finalize rolls back every lifecycle update when the audit insert fails", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const setup = await createPlatformDb(db.url);
	try {
		await setup.execute(`CREATE TRIGGER reject_finalize_audit
			BEFORE INSERT ON run_events WHEN NEW.type = 'run_orphaned_finalized'
			BEGIN SELECT RAISE(ABORT, 'audit blocked'); END`);
	} finally {
		setup.close();
	}
	await assert.rejects(
		executeJournalCommand(
			"finalize",
			args(["finalize", "run-alpha-0001"], {
				"--orphaned": "true",
				"--reason": "must roll back",
				"--yes": "true",
			}),
			{ dbUrl: db.url },
		),
		/audit blocked/,
	);
	const client = await createPlatformReadDb(db.url);
	try {
		const run = await client.execute(
			"SELECT status, finished_at FROM runs WHERE run_id = 'run-alpha-0001'",
		);
		const step = await client.execute(
			"SELECT status FROM steps WHERE step_row_id = 'step-running'",
		);
		const attempt = await client.execute(
			"SELECT status FROM attempts WHERE attempt_id = 'attempt-0001'",
		);
		assert.deepEqual(run.rows[0], { status: "running", finished_at: null });
		assert.equal(step.rows[0]?.status, "running");
		assert.equal(attempt.rows[0]?.status, "running");
	} finally {
		client.close();
	}
});

test("golden list/show expose versions, counts, provenance, verdict filters and --out", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const listed = await jsonResult(
		"golden-list",
		args([], { "--json": "true" }),
		db.url,
	);
	assert.deepEqual(
		listed.data.map((set) => [set.goldenId, set.itemsCount]),
		[
			["golden-0001", 2],
			["golden-0002", 1],
		],
	);
	const latest = await jsonResult(
		"golden-show",
		args(["golden.demo"], { "--json": "true" }),
		db.url,
	);
	assert.equal(latest.data.goldenId, "golden-0002");
	assert.equal(latest.data.version, 2);
	assert.equal(latest.data.itemsCount, 1);

	const shown = await jsonResult(
		"golden-show",
		args(["golden.demo"], {
			"--json": "true",
			"--version": "1",
			"--items": "true",
		}),
		db.url,
	);
	const shownItems = shown.data.items as { items?: TestData[] };
	assert.equal(shownItems.items?.length, 2);
	assert.equal(shownItems.items?.[0]?.itemKey, "item-a");
	assert.equal(
		(shownItems.items?.[0]?.sourceVerdict as { run?: { runId?: string } })?.run
			?.runId,
		"run-alpha-0002",
	);
	assert.equal(
		(shownItems.items?.[1]?.sourceVerdict as { verdict?: string })?.verdict,
		"fix",
	);

	const filtered = await jsonResult(
		"golden-show",
		args(["golden-0001"], {
			"--json": "true",
			"--items": "true",
			"--verdict": "keep",
		}),
		db.url,
	);
	assert.deepEqual(
		(filtered.data.items as { items?: TestData[] }).items?.map(
			(item) => item.itemKey,
		),
		["item-a"],
	);
	const out = path.join(db.dir, "golden-items.json");
	const exported = await jsonResult(
		"golden-show",
		args(["golden-0001"], {
			"--json": "true",
			"--items": "true",
			"--out": out,
		}),
		db.url,
	);
	assert.equal("items" in exported.data, false);
	assert.deepEqual(exported.page, { limit: 100, returned: 2, hasMore: false });
	assert.equal(exported.data.out?.path, out);
	const items = JSON.parse(readFileSync(out, "utf8")) as Array<{
		itemKey: string;
	}>;
	assert.deepEqual(
		items.map((item) => item.itemKey),
		["item-a", "item-b"],
	);
});

test("golden show missing reports available candidates", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	await assert.rejects(
		executeJournalCommand("golden-show", args(["does-not-exist"]), {
			dbUrl: db.url,
		}),
		(error: unknown) => {
			const candidate = error as { code?: string; candidates?: string[] };
			assert.equal(candidate.code, "not_found");
			assert.ok(candidate.candidates?.includes("golden.demo@1 (golden-0001)"));
			assert.ok(candidate.candidates?.includes("golden.demo@2 (golden-0002)"));
			return true;
		},
	);
});

test("golden exact id with a version mismatch cannot resolve as another set's name", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const client = await createPlatformDb(db.url);
	try {
		await client.execute(
			"UPDATE golden_sets SET name = 'golden-0001' WHERE golden_id = 'golden-0002'",
		);
	} finally {
		client.close();
	}
	await assert.rejects(
		executeJournalCommand(
			"golden-show",
			args(["golden-0001"], { "--version": "2" }),
			{
				dbUrl: db.url,
			},
		),
		(error: unknown) => (error as { code?: string }).code === "not_found",
	);
});

test("golden ambiguous prefix returns six candidates and an explicit truncation marker", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const client = await createPlatformDb(db.url);
	try {
		for (let index = 0; index < 7; index += 1) {
			await client.execute({
				sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES (?, ?, 1, 'draft')",
				args: [`shared-golden-${index}`, `shared-${index}`],
			});
		}
	} finally {
		client.close();
	}
	await assert.rejects(
		executeJournalCommand("golden-show", args(["shared-golden"]), {
			dbUrl: db.url,
		}),
		(error: unknown) => {
			const candidate = error as {
				code?: string;
				candidates?: string[];
				message?: string;
			};
			assert.equal(candidate.code, "ambiguous_id");
			assert.equal(candidate.candidates?.length, 6);
			assert.match(candidate.message ?? "", /showing first 6/);
			return true;
		},
	);
});

test("golden verdicts filters by run prefix, target kind and target key", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const byRun = await jsonResult(
		"golden-verdicts",
		args([], { "--json": "true", "--run": "run-alpha-0002" }),
		db.url,
	);
	assert.deepEqual(
		byRun.data.map((row) => row.verdictId),
		["verdict-keep", "verdict-zone"],
	);
	const byKey = await jsonResult(
		"golden-verdicts",
		args([], { "--json": "true", "--kind": "item", "--key": "batch-2" }),
		db.url,
	);
	assert.equal(byKey.data.length, 1);
	assert.equal(byKey.data[0]?.verdict, "fix");
	assert.equal(
		(byKey.data[0]?.correction as { name?: string })?.name,
		"B fixed",
	);
});

test("definitions stay compact; definition bodies and graph --out are explicit", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const listed = await jsonResult(
		"definitions",
		args([], { "--json": "true", "--probe": "probe.alpha" }),
		db.url,
	);
	assert.equal(listed.data.length, 1);
	assert.equal(listed.data[0]?.hash, "hash-alpha");
	assert.equal(JSON.stringify(listed.data).includes("model/old"), false);
	const content = await jsonResult(
		"definition",
		args(["hash-al"], { "--json": "true", "--content": "true" }),
		db.url,
	);
	assert.equal(
		(content.data.content as { agents?: Array<{ model?: string }> })
			?.agents?.[0]?.model,
		"model/old",
	);
	const out = path.join(db.dir, "graph.json");
	const graph = await jsonResult(
		"definition",
		args(["hash-alpha"], { "--json": "true", "--graph": "true", "--out": out }),
		db.url,
	);
	assert.equal(graph.data.out?.path, out);
	assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), {
		nodes: [{ id: "extract" }],
	});
});

test("definition diff is key-aligned and does not write any journal table", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const before = await tableCounts(db.url);
	const result = await jsonResult(
		"definition-diff",
		args(["hash-alpha", "hash-beta"], { "--json": "true" }),
		db.url,
	);
	assert.match(String(result.data.text), /\[itemKey=x\]/);
	assert.match(String(result.data.text), /model\/old/);
	assert.match(String(result.data.text), /model\/new/);
	assert.equal((result.data.changes as unknown[]).length > 0, true);
	assert.deepEqual(await tableCounts(db.url), before);
});

test("definition diff caps aligned removals and only reports actual truncation", () => {
	const removed = diffDefinitionContent(
		{ items: Array.from({ length: 5000 }, (_, id) => ({ id })) },
		{ items: [{ id: -1 }] },
	);
	assert.equal(removed.changes.length, 1000);
	assert.equal(removed.truncated, true);
	const exact = diffDefinitionContent(
		{},
		Object.fromEntries(
			Array.from({ length: 1000 }, (_, index) => [`k${index}`, index]),
		),
	);
	assert.equal(exact.changes.length, 1000);
	assert.equal(exact.truncated, false);
});

test("step reads descriptors and exports stored and external bodies in full", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const decoyDir = path.join(db.dir, "run-alpha-0001.steps");
	mkdirSync(decoyDir, { recursive: true });
	writeFileSync(
		path.join(decoyDir, "step-external.input.json"),
		'{"full":"decoy"}',
	);
	const card = await jsonResult(
		"step",
		args(["step-running"], { "--json": "true" }),
		db.url,
	);
	assert.equal(card.data.stepRowId, "step-running");
	assert.equal("outputBody" in card.data, false);
	const out = path.join(db.dir, "step-output.json");
	await jsonResult(
		"step",
		args(["step-running"], {
			"--json": "true",
			"--output": "true",
			"--out": out,
		}),
		db.url,
	);
	assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), { keep: "output" });
	const externalCard = await jsonResult(
		"step",
		args(["step-external"], { "--json": "true", "--input": "true" }),
		db.url,
		db.dir,
	);
	assert.equal(
		(externalCard.data.inputBody as { full?: string })?.full,
		"external step input",
	);
	const externalOut = path.join(db.dir, "step-input.json");
	await jsonResult(
		"step",
		args(["step-external"], {
			"--json": "true",
			"--input": "true",
			"--out": externalOut,
		}),
		db.url,
		db.dir,
	);
	assert.deepEqual(JSON.parse(readFileSync(externalOut, "utf8")), {
		full: "external step input",
	});
});

test("missing external step body raises missing_body with step context", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	await assert.rejects(
		executeJournalCommand(
			"step",
			args(["step-external"], { "--input": "true" }),
			{ dbUrl: db.url, cwd: path.join(db.dir, "empty-project") },
		),
		(error: unknown) => {
			const candidate = error as { code?: string; message?: string };
			assert.equal(candidate.code, "missing_body");
			assert.match(candidate.message ?? "", /step-external/);
			return true;
		},
	);
});

test("db info reports schema version and deterministic table counts without arbitrary SQL", async () => {
	const db = tempPath();
	await seedDatabase(db.url);
	const result = await jsonResult(
		"db-info",
		args([], { "--json": "true", "--counts": "true" }),
		db.url,
	);
	assert.equal(result.data.schemaVersion, 1);
	assert.equal((result.data.counts as Record<string, number>).definitions, 2);
	assert.equal((result.data.counts as Record<string, number>).golden_sets, 2);
	assert.equal((result.data.counts as Record<string, number>).runs, 3);
	const withoutCounts = await jsonResult(
		"db-info",
		args([], { "--json": "true" }),
		db.url,
	);
	assert.equal("counts" in withoutCounts.data, false);
});

async function seedTraceDatabase(dbUrl: string): Promise<void> {
	const client = await createPlatformDb(dbUrl);
	try {
		await client.execute({
			sql: `INSERT INTO definitions (hash, kind, id, version, content_json, created_at)
			      VALUES ('hash-trace', 'probe', 'probe.trace', '1', ?, '2026-12-01T09:00:00.000Z')`,
			args: [
				JSON.stringify({
					graph: {
						nodes: [
							{
								id: "divergent-group",
								children: [{ id: "writer-a" }, { id: "writer-b" }],
							},
							{
								id: "critic-loop",
								children: [{ id: "critic-loop-critic" }],
							},
						],
					},
				}),
			],
		});
		await client.execute({
			sql: `INSERT INTO runs
			      (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			       resolved_policy_json, stats_json, error, started_at, finished_at)
			      VALUES ('run-trace-0001', 'hash-trace', 'probe.trace', 'smoke', 'error',
			              'dataset.json', 'input-hash', '{}', '{}', 'critic failed',
			              '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:10.000Z')`,
		});
		await client.execute({
			sql: `INSERT INTO steps
			      (step_row_id, run_id, step_id, step_type, name, parent_step_row_id, status,
			       input_json, output_json, error, started_at, finished_at)
			      VALUES
			        ('row-prep', 'run-trace-0001', 'pre-pass', 'func', 'Pre-pass', NULL, 'success',
			         '{"raw":1}', '{"clean":1}', NULL, '2026-12-01T10:00:01.000Z', '2026-12-01T10:00:02.000Z'),
			        ('row-writer-a', 'run-trace-0001', 'writer-a', 'inference', 'Writer A', NULL, 'success',
			         '{"item":"a"}', '{"draft":"a"}', NULL, '2026-12-01T10:00:02.500Z', '2026-12-01T10:00:03.500Z'),
			        ('row-loop-1', 'run-trace-0001', 'critic-loop[1]', 'loop-iteration', 'Iter 1', NULL, 'success',
			         '{"round":1}', '{"ok":false}', NULL, '2026-12-01T10:00:04.000Z', '2026-12-01T10:00:06.000Z'),
			        ('row-critic-1', 'run-trace-0001', 'critic-loop-critic', 'inference', 'Critic', 'row-loop-1', 'success',
			         '{"draft":1}', '{"verdict":"revise"}', NULL, '2026-12-01T10:00:04.100Z', '2026-12-01T10:00:05.900Z'),
			        ('row-loop-2', 'run-trace-0001', 'critic-loop[2]', 'loop-iteration', 'Iter 2', NULL, 'error',
			         '{"round":2}', NULL, 'validation failed', '2026-12-01T10:00:06.100Z', '2026-12-01T10:00:09.500Z'),
			        ('row-critic-2', 'run-trace-0001', 'critic-loop-critic', 'inference', 'Critic', 'row-loop-2', 'error',
			         '{"draft":2}', NULL, 'schema error', '2026-12-01T10:00:06.200Z', '2026-12-01T10:00:09.400Z')`,
		});
		await client.execute({
			sql: `INSERT INTO attempts
			      (attempt_id, run_id, step_row_id, stage, item_key, agent_name,
			       model_requested, model_observed, provider_observed, attempt_seq, status,
			       finish_reason, error, error_details_json, usage_json, started_at, duration_ms)
			      VALUES
			        ('att-critic-1', 'run-trace-0001', 'row-critic-1', 'critic-loop-critic', NULL, 'critic',
			         'model/primary', 'model/primary-v1', 'deepinfra/fp4', 1, 'ok',
			         'stop', NULL, NULL, '{"inputTokens":100,"outputTokens":40,"raw":{"cost":0.0025}}',
			         '2026-12-01T10:00:04.200Z', 1200),
			        ('att-critic-2a', 'run-trace-0001', 'row-critic-2', 'critic-loop-critic', NULL, 'critic',
			         'model/primary', 'model/primary-v1', 'deepinfra/fp8', 1, 'retried',
			         'error', '429 rate limited', '{"class":"rate_limited"}', '{"inputTokens":50,"outputTokens":0,"raw":{"cost":0.0005}}',
			         '2026-12-01T10:00:06.300Z', 300),
			        ('att-critic-2b', 'run-trace-0001', 'row-critic-2', 'critic-loop-critic', NULL, 'critic',
			         'model/primary', 'model/fallback-v1', 'openrouter/auto', 2, 'error',
			         'error', 'invalid schema', '{"class":"schema_validation"}', '{"inputTokens":90,"outputTokens":20,"raw":{"cost":0.0015}}',
			         '2026-12-01T10:00:07.000Z', 800),
			        ('att-unassigned', 'run-trace-0001', NULL, 'ghost-stage', 'x', 'ghost',
			         'model/primary', 'model/primary-v1', 'deepinfra/fp4', 1, 'ok',
			         'stop', NULL, NULL, '{"inputTokens":10,"outputTokens":5,"raw":{"cost":0.0001}}',
			         '2026-12-01T10:00:09.600Z', 100)`,
		});
		await client.execute({
			sql: `INSERT INTO run_events (run_id, type, payload_json, created_at)
			      VALUES
			        ('run-trace-0001', 'llm_retry', ?, '2026-12-01T10:00:05.000Z'),
			        ('run-trace-0001', 'llm_retry', ?, '2026-12-01T10:00:07.500Z'),
			        ('run-trace-0001', 'llm_fallback', ?, '2026-12-01T10:00:06.800Z')`,
			args: [
				JSON.stringify({
					stepRowId: "row-critic-1",
					stage: "critic-loop-critic",
					class: "schema_validation",
					message: "round 1 repair",
					details: { repair: true, round: 1, issuesCount: 1 },
				}),
				JSON.stringify({
					stepRowId: "row-critic-2",
					stage: "critic-loop-critic",
					class: "rate_limited",
					attempt: 1,
					maxRetries: 3,
					message: "429 backoff",
				}),
				JSON.stringify({
					stepRowId: "row-critic-2",
					stage: "critic-loop-critic",
					fromModel: "model/primary",
					nextModel: "model/fallback-v1",
					fallbackStage: "primary",
					error: { class: "rate_limited", message: "429 rate limited" },
				}),
			],
		});
	} finally {
		client.close();
	}
}

test("semantic step selector <runId>:<stepId>[#N] and combined --input --output --attempts work together", async () => {
	const db = tempPath();
	await seedTraceDatabase(db.url);

	// Unique semantic selector via run prefix
	const prep = await jsonResult(
		"step",
		args(["run-trace:pre-pass"], {
			"--json": "true",
			"--input": "true",
			"--output": "true",
			"--attempts": "true",
		}),
		db.url,
	);
	assert.equal(prep.data.stepRowId, "row-prep");
	assert.deepEqual(prep.data.inputBody, { raw: 1 });
	assert.deepEqual(prep.data.outputBody, { clean: 1 });
	assert.deepEqual(prep.data.attempts, []);
	assert.equal("retryTrace" in prep.data, false);
	assert.equal("parentStepId" in prep.data, false);

	// Graph parentStepId on divergent child
	const writerA = await jsonResult(
		"step",
		args(["run-trace-0001:writer-a"], { "--json": "true" }),
		db.url,
	);
	assert.equal(writerA.data.parentStepId, "divergent-group");

	// Ambiguous cyclic step without #N fails with candidate list
	await assert.rejects(
		executeJournalCommand("step", args(["run-trace:critic-loop-critic"]), {
			dbUrl: db.url,
		}),
		(error: unknown) => {
			const err = error as {
				code?: string;
				message?: string;
				candidates?: string[];
			};
			assert.equal(err.code, "ambiguous_id");
			assert.deepEqual(err.candidates, [
				"run-trace-0001:critic-loop-critic#1",
				"run-trace-0001:critic-loop-critic#2",
			]);
			assert.match(err.message ?? "", /row-critic-1/);
			assert.match(err.message ?? "", /row-critic-2/);
			return true;
		},
	);

	// #1 and #2 resolve distinct step rows with isolated retryTrace/fallbackEvents and full attempts
	const critic1 = await jsonResult(
		"step",
		args(["run-trace:critic-loop-critic#1"], {
			"--json": "true",
			"--input": "true",
			"--output": "true",
			"--attempts": "true",
		}),
		db.url,
	);
	const critic1Data = critic1.data as unknown as StepDetailDto;
	assert.equal(critic1Data.stepRowId, "row-critic-1");
	assert.equal(critic1Data.parentStepRowId, "row-loop-1");
	assert.equal(critic1Data.parentStepId, "critic-loop[1]");
	assert.equal(critic1Data.retryTrace?.length, 1);
	assert.equal(critic1Data.retryTrace?.[0]?.message, "round 1 repair");
	assert.equal("fallbackEvents" in critic1Data, false);
	assert.equal(critic1Data.attempts?.length, 1);

	const critic2 = await jsonResult(
		"step",
		args(["run-trace-0001:critic-loop-critic#2"], {
			"--json": "true",
			"--input": "true",
			"--attempts": "true",
		}),
		db.url,
	);
	const critic2Data = critic2.data as unknown as StepDetailDto;
	assert.equal(critic2Data.stepRowId, "row-critic-2");
	assert.equal(critic2Data.parentStepRowId, "row-loop-2");
	assert.equal(critic2Data.parentStepId, "critic-loop[2]");
	assert.deepEqual(critic2Data.inputBody, { draft: 2 });
	assert.equal(critic2Data.retryTrace?.[0]?.message, "429 backoff");
	assert.equal(critic2Data.fallbackEvents?.[0]?.nextModel, "model/fallback-v1");
	const attempts2 = critic2Data.attempts ?? [];
	assert.equal(attempts2.length, 2);
	assert.equal(attempts2[0]?.providerObserved, "deepinfra/fp8");
	assert.equal(attempts2[0]?.error?.code, "rate_limited");
	assert.equal(attempts2[1]?.providerObserved, "openrouter/auto");
	assert.equal(attempts2[1]?.error?.code, "schema_validation");

	// Out-of-range #3 reports not_found
	await assert.rejects(
		executeJournalCommand(
			"step",
			args(["run-trace-0001:critic-loop-critic#3"]),
			{ dbUrl: db.url },
		),
		(error: unknown) => (error as { code?: string }).code === "not_found",
	);

	// --out still rejects both --input and --output together
	await assert.rejects(
		executeJournalCommand(
			"step",
			args(["row-prep"], {
				"--input": "true",
				"--output": "true",
				"--out": path.join(db.dir, "x.json"),
			}),
			{ dbUrl: db.url },
		),
		(error: unknown) =>
			(error as { code?: string }).code === "invalid_argument",
	);
});

test("run --trace renders hierarchical tree in JSON and terminal text", async () => {
	const db = tempPath();
	await seedTraceDatabase(db.url);

	const res = await jsonResult(
		"run",
		args(["run-trace"], { "--trace": "true", "--json": "true" }),
		db.url,
	);
	const trace = res.data.trace as {
		runId: string;
		stepCount: number;
		attemptCount: number;
		retryCount: number;
		fallbackCount: number;
		totalCostUsd: number;
		steps: Array<{
			stepRowId: string;
			stepId: string;
			status: string;
			costUsd: number;
			attemptCount: number;
			parentStepId?: string;
			iteration?: number;
			errorCodes: string[];
			children: Array<{
				stepRowId: string;
				stepId: string;
				parentStepRowId: string | null;
				parentStepId?: string;
				iteration?: number;
				retryTrace?: unknown[];
				fallbackEvents?: unknown[];
				children: Array<{
					stepRowId: string;
					parentStepRowId: string | null;
					retryTrace?: unknown[];
					fallbackEvents?: unknown[];
				}>;
			}>;
		}>;
		unassignedAttempts: Array<{ attemptId: string }>;
		keyEvents: Array<{ type: string }>;
	};
	assert.equal(trace.runId, "run-trace-0001");
	assert.equal(trace.stepCount, 6);
	assert.equal(trace.attemptCount, 4);
	assert.equal(trace.retryCount, 2);
	assert.equal(trace.fallbackCount, 1);
	assert.ok(Math.abs(trace.totalCostUsd - 0.0046) < 1e-9);
	assert.equal(trace.unassignedAttempts.length, 1);
	assert.equal(trace.unassignedAttempts[0]?.attemptId, "att-unassigned");

	// Composite containers without DB rows are synthesized virtually to nest children
	const divGroup = trace.steps.find((s) => s.stepId === "divergent-group");
	assert.ok(divGroup);
	assert.equal(divGroup.stepRowId, "virtual:divergent-group");
	assert.equal(divGroup.children[0]?.stepId, "writer-a");

	const criticLoop = trace.steps.find((s) => s.stepId === "critic-loop");
	assert.ok(criticLoop);
	assert.equal(criticLoop.stepRowId, "virtual:critic-loop");
	assert.equal(criticLoop.status, "error");
	assert.equal(criticLoop.attemptCount, 3);
	assert.ok(Math.abs(criticLoop.costUsd - 0.0045) < 1e-9);

	const loop1 = criticLoop.children.find((s) => s.stepId === "critic-loop[1]");
	const loop2 = criticLoop.children.find((s) => s.stepId === "critic-loop[2]");
	assert.equal(loop1?.parentStepId, "critic-loop");
	assert.equal(loop1?.iteration, 1);
	assert.equal(loop1?.children.length, 1);
	assert.equal(loop1?.children[0]?.stepRowId, "row-critic-1");
	assert.equal(loop1?.children[0]?.parentStepRowId, "row-loop-1");
	assert.equal(loop1?.children[0]?.retryTrace?.length, 1);
	assert.equal(loop2?.iteration, 2);
	assert.equal(loop2?.children[0]?.stepRowId, "row-critic-2");
	assert.equal(loop2?.children[0]?.fallbackEvents?.length, 1);
	assert.equal(
		trace.keyEvents.some((event) => event.type === "llm_fallback"),
		true,
	);

	// Terminal text tree view
	const textOut = await invoke(
		"run",
		args(["run-trace"], { "--trace": "true" }),
		db.url,
	);
	assert.equal(textOut.code, 0);
	assert.match(textOut.output, /TRACE run=run-trace-0001/);
	assert.match(textOut.output, /critic-loop \[composite\]/);
	assert.match(textOut.output, /critic-loop\[2\] \[loop-iteration\]\s+iter=2/);
	assert.match(textOut.output, /provider=openrouter\/auto/);
	assert.match(textOut.output, /\[schema_validation\]/);
	assert.match(textOut.output, /fallback model\/primary -> model\/fallback-v1/);
	assert.match(textOut.output, /UNASSIGNED ATTEMPTS \(1\)/);

	// printAttempt renders providerObserved cleanly
	const attemptOut = await invoke("attempt", args(["att-critic-2b"]), db.url);
	assert.equal(attemptOut.code, 0);
	assert.match(attemptOut.output, /provider=openrouter\/auto/);

	// foreach-item step hierarchy + virtual container synthesis
	const writer = await createPlatformDb(db.url);
	try {
		await writer.execute({
			sql: `INSERT INTO steps
			      (step_row_id, run_id, step_id, step_type, name, parent_step_row_id, status,
			       started_at, finished_at)
			      VALUES
			      ('row-fe-1', 'run-trace-0001', 'extract[item-1]', 'foreach-item', 'Item 1', NULL, 'success',
			       '2026-12-01T10:00:09.700Z', '2026-12-01T10:00:09.900Z')`,
		});
	} finally {
		writer.close();
	}
	const feStep = await jsonResult(
		"step",
		args(["run-trace:extract[item-1]"], { "--json": "true" }),
		db.url,
	);
	assert.equal(feStep.data.parentStepId, "extract");
	const feTrace = await jsonResult(
		"run",
		args(["run-trace"], { "--trace": "true", "--json": "true" }),
		db.url,
	);
	const feContainer = (
		feTrace.data.trace as {
			steps: Array<{ stepId: string; children: Array<{ stepId: string }> }>;
		}
	).steps.find((s) => s.stepId === "extract");
	assert.ok(feContainer);
	assert.equal(feContainer.children[0]?.stepId, "extract[item-1]");
});

test("cli probe validate loads aqven.config.ts from probesDir and validates probe", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "cli-probe-validate-"));
	const probesDir = path.join(dir, "probes");
	const probeDir = path.join(probesDir, "demo");
	mkdirSync(probeDir, { recursive: true });
	writeFileSync(
		path.join(probeDir, "probe.ts"),
		`export const probe = {
			id: "demo.valid",
			version: 1,
			build: () => ({}),
			content: () => ({
				agents: [{ instructions: "check", model: "m" }],
				checks: [{ name: "ok" }],
			}),
		};`,
	);
	writeFileSync(
		path.join(dir, "aqven.config.ts"),
		"export default { defaultLimit: { capacity: 2 }, config: { flag: true } };",
	);
	const cli = path.resolve("packages/runtime/src/cli.ts");
	const tsx = path.resolve("node_modules/tsx/dist/cli.mjs");
	const ok = spawnSync(
		process.execPath,
		[tsx, "--conditions=@aqven/source", cli, "probe", "validate", "demo.valid"],
		{
			cwd: dir,
			env: { ...process.env, PROBE_DIR: probesDir },
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	assert.equal(ok.status, 0, ok.stderr);
	assert.match(ok.stdout, /demo\.valid: valid/);
	// allProbes is passed to validateProbeDefinition → undeclared project config key warns
	assert.match(ok.stdout, /WARN no-dead-project-config: .*flag/);

	// When a sibling probe declares `flag` in workflow.config, no-dead-project-config clears
	const siblingDir = path.join(probesDir, "sibling");
	mkdirSync(siblingDir, { recursive: true });
	const zodPath = JSON.stringify(path.resolve("node_modules/zod/index.js"));
	writeFileSync(
		path.join(siblingDir, "probe.ts"),
		`import { z } from ${zodPath};
		export const probe = {
			id: "demo.sibling",
			version: 1,
			workflow: { config: z.object({ flag: z.boolean().default(false) }) },
			build: () => ({}),
			content: () => ({
				agents: [{ instructions: "check", model: "m" }],
				checks: [{ name: "ok" }],
			}),
		};`,
	);
	const withSibling = spawnSync(
		process.execPath,
		[tsx, "--conditions=@aqven/source", cli, "probe", "validate", "demo.valid"],
		{
			cwd: dir,
			env: { ...process.env, PROBE_DIR: probesDir },
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	assert.equal(withSibling.status, 0, withSibling.stderr);
	assert.doesNotMatch(withSibling.stdout, /no-dead-project-config/);

	// Broken aqven.config.ts proves probe validate invokes loadAqvenConfig(probesDir)
	writeFileSync(
		path.join(dir, "aqven.config.ts"),
		`throw new Error("config-sentinel-loaded");`,
	);
	const broken = spawnSync(
		process.execPath,
		[tsx, "--conditions=@aqven/source", cli, "probe", "validate", "demo.valid"],
		{
			cwd: dir,
			env: { ...process.env, PROBE_DIR: probesDir },
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	assert.notEqual(broken.status, 0);
	assert.match(broken.stderr, /config-sentinel-loaded/);
});
