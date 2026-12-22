import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
	StdioClientTransport,
	getDefaultEnvironment,
} from "@modelcontextprotocol/client/stdio";
import { createPlatformMcpServer } from "./mcp";

interface TestDatabase {
	dir: string;
	file: string;
	url: string;
}

function tempDatabase(): TestDatabase {
	const dir = mkdtempSync(path.join(tmpdir(), "platform-mcp-test-"));
	const file = path.join(dir, "journal.db");
	return { dir, file, url: `file:${file}` };
}

async function seedDatabase(db: TestDatabase): Promise<void> {
	const client = await createPlatformDb(db.url);
	try {
		await client.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-mcp', 'probe', 'probe.mcp', '1', '{}')",
		);
		await client.execute({
			sql: `INSERT INTO runs
			      (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			       matrix_id, variant_json, model_requested, resolved_policy_json,
			       stats_json, error, started_at, finished_at)
			      VALUES ('run-mcp-0001', 'hash-mcp', 'probe.mcp', 'smoke', 'running',
			              'dataset.json', 'input-hash', 'matrix-mcp', '{"rep":1}',
			              'model/test', '{}', '{}', NULL, '2026-11-21T10:00:00.000Z', NULL)`,
		});
		await client.execute(
			"INSERT INTO run_inputs (run_id, input_json) VALUES ('run-mcp-0001', '{\"items\":[1]}')",
		);
		await client.execute({
			sql: `INSERT INTO steps
			      (step_row_id, run_id, step_id, step_type, name, status, input_json,
			       output_json, started_at)
			      VALUES ('step-mcp', 'run-mcp-0001', 'extract', 'batch', 'Extract',
			              'running', '{}', NULL, '2026-11-21T10:00:01.000Z')`,
		});
		await client.execute({
			sql: `INSERT INTO attempts
			      (attempt_id, run_id, step_row_id, stage, item_key, agent_name,
			       model_requested, model_observed, provider_observed, attempt_seq, status,
			       input_json, prompt, model_messages, raw_output, parsed_output,
			       finish_reason, usage_json, started_at)
			      VALUES ('attempt-mcp-0001', 'run-mcp-0001', 'step-mcp', 'extract', 'item-1',
			              'agent', 'model/test', 'model/test-v1', 'provider', 1, 'running',
			              '{"keep":"input"}', 'prompt-secret', '[{"role":"user"}]',
			              '0123456789secret', '{"keep":"parsed"}', 'stop',
			              '{"inputTokens":10}', '2026-11-21T10:00:02.000Z')`,
		});
		await client.execute({
			sql: `INSERT INTO artifacts (run_id, name, json, created_at)
			      VALUES ('run-mcp-0001', 'result', '{"items":[1,2,3]}',
			              '2026-11-21T10:00:03.000Z')`,
		});
	} finally {
		client.close();
	}
}

async function connect(
	db: TestDatabase,
	options: {
		enableFinalize?: boolean;
		elicitation?: boolean;
		probesDir?: string;
		cwd?: string;
	} = {},
) {
	const server = createPlatformMcpServer({
		dbUrl: db.url,
		enableFinalize: options.enableFinalize,
		probesDir: options.probesDir,
		cwd: options.cwd,
	});
	const client = new Client(
		{ name: "platform-mcp-test", version: "1.0.0" },
		{
			capabilities:
				options.elicitation === false ? {} : { elicitation: { form: {} } },
		},
	);
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	return { client, server };
}

// biome-ignore lint/suspicious/noExplicitAny: tool-specific JSON test envelopes intentionally have heterogeneous data/page payloads.
type TestJson = any;

function toolJson(result: Awaited<ReturnType<Client["callTool"]>>) {
	const block = result.content?.[0];
	assert.equal(block?.type, "text");
	return JSON.parse(block.text) as {
		schemaVersion: 1;
		data?: TestJson;
		page?: TestJson;
		error?: { code: string; message: string; candidates?: string[] };
	};
}

test("tools/list is read-only by default and runs_list preserves the journal DTO", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const { client, server } = await connect(db);
	t.after(async () => {
		await client.close();
		await server.close();
	});

	const listed = await client.listTools();
	assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [
		"aqven_artifact_get",
		"aqven_attempt_content",
		"aqven_attempt_get",
		"aqven_batch_sync",
		"aqven_batches_list",
		"aqven_history",
		"aqven_matrices_list",
		"aqven_matrix_compare",
		"aqven_matrix_content",
		"aqven_matrix_get",
		"aqven_note_add",
		"aqven_pipeline_export",
		"aqven_pipeline_get",
		"aqven_pipeline_results",
		"aqven_pipeline_run_get",
		"aqven_pipeline_validate",
		"aqven_pipelines_list",
		"aqven_probe_validate",
		"aqven_run_compare",
		"aqven_run_conclude",
		"aqven_run_get",
		"aqven_run_trace",
		"aqven_runs_list",
		"aqven_step_content",
		"aqven_step_get",
		"aqven_step_query",
	]);
	assert.equal(
		listed.tools.some((tool) => tool.name === "aqven_run_finalize_orphaned"),
		false,
	);
	assert.equal(
		JSON.stringify(listed.tools).includes('"sql"'),
		false,
		"no arbitrary SQL input is exposed",
	);

	const result = toolJson(
		await client.callTool({
			name: "aqven_runs_list",
			arguments: { limit: 1 },
		}),
	);
	assert.equal(result.schemaVersion, 1);
	assert.deepEqual(result.page, { limit: 1, returned: 1, hasMore: false });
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
	assert.equal(result.data[0].runId, "run-mcp-0001");
});

test("matrix ids named any and true remain selectable independently from matrixOnly", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const writer = await createPlatformDb(db.url);
	try {
		await writer.execute(`INSERT INTO runs
			(run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			 matrix_id, resolved_policy_json, started_at)
			VALUES ('run-any', 'hash-mcp', 'probe.mcp', 'smoke', 'done', 'd', 'i',
			        'any', '{}', '2026-11-21T11:00:00.000Z'),
			       ('run-true', 'hash-mcp', 'probe.mcp', 'smoke', 'done', 'd', 'i',
			        'true', '{}', '2026-11-21T12:00:00.000Z')`);
	} finally {
		writer.close();
	}
	const { client, server } = await connect(db);
	t.after(async () => {
		await client.close();
		await server.close();
	});
	const exact = toolJson(
		await client.callTool({
			name: "aqven_runs_list",
			arguments: { matrix: "any" },
		}),
	);
	assert.deepEqual(
		exact.data.map((run: { runId: string }) => run.runId),
		["run-any"],
	);
	const allMatrixRuns = toolJson(
		await client.callTool({
			name: "aqven_runs_list",
			arguments: { matrixOnly: true },
		}),
	);
	assert.deepEqual(
		allMatrixRuns.data.map((run: { runId: string }) => run.runId).sort(),
		["run-any", "run-mcp-0001", "run-true"],
	);
	const literalTrue = toolJson(
		await client.callTool({
			name: "aqven_runs_list",
			arguments: { matrix: "true" },
		}),
	);
	assert.deepEqual(
		literalTrue.data.map((run: { runId: string }) => run.runId),
		["run-true"],
	);
});

test("free-text tool arguments have explicit size bounds", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const { client, server } = await connect(db);
	t.after(async () => {
		await client.close();
		await server.close();
	});
	const result = await client.callTool({
		name: "aqven_run_get",
		arguments: { runId: "x".repeat(1025) },
	});
	assert.equal(result.isError, true);
	assert.match(JSON.stringify(result), /1024/);
});

test("detail and matrix selectors stay compact and reuse prefix resolution", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const { client, server } = await connect(db);
	t.after(async () => {
		await client.close();
		await server.close();
	});

	const run = toolJson(
		await client.callTool({
			name: "aqven_run_get",
			arguments: {
				runId: "run-mcp",
				selectors: ["attempts", "artifacts"],
			},
		}),
	);
	assert.equal(run.data.runId, "run-mcp-0001");
	assert.equal(run.data.attempts.items[0].attemptId, "attempt-mcp-0001");
	assert.deepEqual(run.data.attempts.items[0].raw, {
		absent: false,
		bytes: 16,
		jsonValid: null,
	});
	assert.equal(JSON.stringify(run).includes("0123456789secret"), false);
	assert.equal(JSON.stringify(run).includes("prompt-secret"), false);
	assert.equal(
		run.data.artifacts.items[0].body.bytes,
		Buffer.byteLength('{"items":[1,2,3]}', "utf8"),
	);
	assert.equal("value" in run.data.artifacts.items[0], false);

	const attempt = toolJson(
		await client.callTool({
			name: "aqven_attempt_get",
			arguments: { attemptId: "attempt-mcp" },
		}),
	);
	assert.equal(attempt.data.attemptId, "attempt-mcp-0001");
	assert.equal(attempt.data.prompt.bytes, 13);
	assert.equal("rawBody" in attempt.data, false);
	assert.equal("promptBody" in attempt.data, false);

	const matrices = toolJson(
		await client.callTool({
			name: "aqven_matrices_list",
			arguments: {},
		}),
	);
	assert.equal(matrices.data[0].matrixId, "matrix-mcp");
	const matrix = toolJson(
		await client.callTool({
			name: "aqven_matrix_get",
			arguments: { matrixId: "matrix-mcp", selectors: ["runs"] },
		}),
	);
	assert.equal(matrix.data.runs.items[0].runId, "run-mcp-0001");
	assert.equal(matrix.data.reportState, "not_computed");
});

test("attempt_content returns a sha256 descriptor and exact bounded byte ranges", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const { client, server } = await connect(db);
	t.after(async () => {
		await client.close();
		await server.close();
	});
	const raw = "0123456789secret";
	const first = toolJson(
		await client.callTool({
			name: "aqven_attempt_content",
			arguments: {
				attemptId: "attempt-mcp",
				field: "raw",
				offset: 4,
				limit: 5,
			},
		}),
	);
	assert.equal(first.data.attemptId, "attempt-mcp-0001");
	assert.equal(first.data.field, "raw");
	assert.deepEqual(first.data.body, {
		absent: false,
		bytes: Buffer.byteLength(raw),
		sha256: createHash("sha256").update(raw).digest("hex"),
		jsonValid: null,
	});
	assert.deepEqual(first.page, { limit: 5, returned: 5, hasMore: true });
	assert.deepEqual(first.data.chunk, {
		offset: 4,
		nextOffset: 9,
		encoding: "base64",
		data: Buffer.from(raw.slice(4, 9), "utf8").toString("base64"),
	});
	assert.equal(
		Buffer.from(first.data.chunk.data, "base64").toString("utf8"),
		"45678",
	);

	const end = toolJson(
		await client.callTool({
			name: "aqven_attempt_content",
			arguments: {
				attemptId: "attempt-mcp-0001",
				field: "raw",
				offset: raw.length,
				limit: 5,
			},
		}),
	);
	assert.equal(end.data.chunk.data, "");
	assert.equal(end.data.chunk.nextOffset, null);
	assert.deepEqual(end.page, { limit: 5, returned: 0, hasMore: false });

	const beyond = toolJson(
		await client.callTool({
			name: "aqven_attempt_content",
			arguments: {
				attemptId: "attempt-mcp-0001",
				field: "raw",
				offset: raw.length + 1,
				limit: 5,
			},
		}),
	);
	assert.equal(beyond.error?.code, "invalid_argument");
});

test("binary attempt bodies keep exact range and sha256 semantics", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const writer = await createPlatformDb(db.url);
	try {
		await writer.execute(
			"UPDATE attempts SET raw_output = CAST(x'00FF10' AS BLOB), parsed_output = CAST(x'FF' AS BLOB) WHERE attempt_id = 'attempt-mcp-0001'",
		);
	} finally {
		writer.close();
	}
	const { client, server } = await connect(db);
	t.after(async () => {
		await client.close();
		await server.close();
	});
	const expected = Buffer.from([0x00, 0xff, 0x10]);
	const binary = toolJson(
		await client.callTool({
			name: "aqven_attempt_content",
			arguments: {
				attemptId: "attempt-mcp-0001",
				field: "raw",
				offset: 1,
				limit: 2,
			},
		}),
	);
	assert.deepEqual(
		Buffer.from(binary.data.chunk.data, "base64"),
		expected.subarray(1),
	);
	assert.equal(binary.data.body.bytes, 3);
	assert.equal(
		binary.data.body.sha256,
		createHash("sha256").update(expected).digest("hex"),
	);
	const invalidJson = toolJson(
		await client.callTool({
			name: "aqven_attempt_content",
			arguments: {
				attemptId: "attempt-mcp-0001",
				field: "parsed",
				offset: 0,
				limit: 1,
			},
		}),
	);
	assert.equal(invalidJson.data.body.jsonValid, false);
	assert.deepEqual(
		Buffer.from(invalidJson.data.chunk.data, "base64"),
		Buffer.from([0xff]),
	);
});

test("empty attempt bodies return an empty final chunk and a real sha256", async (t) => {
	const emptyDb = tempDatabase();
	await seedDatabase(emptyDb);
	const emptyWriter = await createPlatformDb(emptyDb.url);
	try {
		await emptyWriter.execute(
			"UPDATE attempts SET raw_output = '' WHERE attempt_id = 'attempt-mcp-0001'",
		);
	} finally {
		emptyWriter.close();
	}
	const emptyConnection = await connect(emptyDb);
	t.after(async () => {
		await emptyConnection.client.close();
		await emptyConnection.server.close();
	});
	const empty = toolJson(
		await emptyConnection.client.callTool({
			name: "aqven_attempt_content",
			arguments: {
				attemptId: "attempt-mcp-0001",
				field: "raw",
				offset: 0,
				limit: 1,
			},
		}),
	);
	assert.equal(empty.data.body.bytes, 0);
	assert.equal(
		empty.data.body.sha256,
		createHash("sha256").update(Buffer.alloc(0)).digest("hex"),
	);
	assert.equal(empty.data.chunk.data, "");
	assert.equal(empty.data.chunk.nextOffset, null);
	assert.deepEqual(empty.page, { limit: 1, returned: 0, hasMore: false });
});

test("invalid UTF-8 TEXT stays lossless across MCP and CLI body reads without killing the process", async () => {
	const db = tempDatabase();
	await seedDatabase(db);
	const writer = await createPlatformDb(db.url);
	try {
		for (const sql of [
			"UPDATE attempts SET raw_output = CAST(x'41FF42' AS TEXT), parsed_output = CAST(x'22FF22' AS TEXT) WHERE attempt_id = 'attempt-mcp-0001'",
			"UPDATE artifacts SET json = CAST(x'22FF22' AS TEXT) WHERE run_id = 'run-mcp-0001' AND name = 'result'",
			"UPDATE run_inputs SET input_json = CAST(x'22FF22' AS TEXT) WHERE run_id = 'run-mcp-0001'",
			"UPDATE definitions SET content_json = CAST(x'22FF22' AS TEXT) WHERE hash = 'hash-mcp'",
			"UPDATE steps SET input_json = CAST(x'22FF22' AS TEXT) WHERE step_row_id = 'step-mcp'",
		]) {
			await writer.execute(sql);
		}
	} finally {
		writer.close();
	}
	const child = spawnSync(
		process.execPath,
		[
			path.resolve("node_modules/tsx/dist/cli.mjs"),
			"--conditions=@aqven/source",
			path.resolve("packages/runtime/src/test-support/mcp-utf8-child.ts"),
			db.url,
		],
		{
			cwd: path.resolve("."),
			env: { ...process.env },
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	assert.equal(
		child.status,
		0,
		`child signal=${child.signal ?? "none"} stderr=${child.stderr}`,
	);
	const payload = JSON.parse(child.stdout) as Record<
		string,
		{ data: TestJson }
	>;
	const raw = Buffer.from([0x41, 0xff, 0x42]);
	assert.deepEqual(
		Buffer.from(payload.attemptRaw.data.chunk.data, "base64"),
		raw,
	);
	assert.equal(
		payload.attemptRaw.data.body.sha256,
		createHash("sha256").update(raw).digest("hex"),
	);
	const invalidJson = Buffer.from([0x22, 0xff, 0x22]);
	assert.equal(payload.attemptParsed.data.body.jsonValid, false);
	assert.deepEqual(
		Buffer.from(payload.attemptParsed.data.chunk.data, "base64"),
		invalidJson,
	);
	assert.equal(payload.artifact.data.body.jsonValid, false);
	assert.deepEqual(
		Buffer.from(payload.artifact.data.chunk.data, "base64"),
		invalidJson,
	);
	const lossless = { encoding: "base64", data: invalidJson.toString("base64") };
	assert.deepEqual(payload.runInput.data.input, lossless);
	assert.deepEqual(payload.definition.data.content, lossless);
	assert.deepEqual(payload.step.data.inputBody, lossless);
});

test("invalid UTF-8 in summary JSON and plain text cannot kill the MCP process", async () => {
	async function probe(sql: string | string[], selectors: string[]) {
		const db = tempDatabase();
		await seedDatabase(db);
		const writer = await createPlatformDb(db.url);
		try {
			for (const statement of Array.isArray(sql) ? sql : [sql]) {
				await writer.execute(statement);
			}
		} finally {
			writer.close();
		}
		const child = spawnSync(
			process.execPath,
			[
				path.resolve("node_modules/tsx/dist/cli.mjs"),
				"--conditions=@aqven/source",
				path.resolve(
					"packages/runtime/src/test-support/mcp-residual-utf8-child.ts",
				),
				db.url,
				selectors.length > 0 ? selectors.join(",") : "none",
			],
			{
				cwd: path.resolve("."),
				env: { ...process.env },
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		assert.equal(
			child.status,
			0,
			`selectors=${selectors.join(",")} signal=${child.signal ?? "none"} stderr=${child.stderr}`,
		);
		return JSON.parse(child.stdout) as Awaited<ReturnType<Client["callTool"]>>;
	}

	const invalidJson = Buffer.from([0x41, 0xff, 0x42]);
	const events = toolJson(
		await probe(
			"INSERT INTO run_events (run_id, type, payload_json, created_at) VALUES ('run-mcp-0001', 'corrupt', CAST(x'41FF42' AS TEXT), '2026-11-21T10:00:04.000Z')",
			["events"],
		),
	);
	assert.deepEqual(events.data.events.items[0].payload, {
		jsonValid: false,
		encoding: "base64",
		data: invalidJson.toString("base64"),
	});

	const collections = toolJson(
		await probe(
			[
				`INSERT INTO checks (check_id, run_id, name, status, details_json, created_at)
				 VALUES ('check-corrupt', 'run-mcp-0001', 'corrupt', 'failed', CAST(x'41FF42' AS TEXT), '2026-11-21T10:00:04.000Z')`,
				`INSERT INTO metrics (run_id, name, value_json)
				 VALUES ('run-mcp-0001', 'corrupt', CAST(x'41FF42' AS TEXT))`,
			],
			["checks", "metrics"],
		),
	);
	assert.deepEqual(collections.data.checks.items[0].details, {
		jsonValid: false,
		encoding: "base64",
		data: invalidJson.toString("base64"),
	});
	assert.deepEqual(collections.data.metrics.items[0].value, {
		jsonValid: false,
		encoding: "base64",
		data: invalidJson.toString("base64"),
	});
	const runJson = toolJson(
		await probe(
			"UPDATE runs SET variant_json = CAST(x'41FF42' AS TEXT), resolved_policy_json = CAST(x'41FF42' AS TEXT), stats_json = CAST(x'41FF42' AS TEXT) WHERE run_id = 'run-mcp-0001'",
			[],
		),
	);
	for (const value of [
		runJson.data.variant,
		runJson.data.policy,
		runJson.data.stats,
	]) {
		assert.deepEqual(value, {
			jsonValid: false,
			encoding: "base64",
			data: invalidJson.toString("base64"),
		});
	}

	for (const scenario of [
		{
			sql: "INSERT INTO run_notes (note_id, run_id, kind, text, created_at) VALUES ('note-corrupt', 'run-mcp-0001', 'human', CAST(x'41FF42' AS TEXT), '2026-11-21T10:00:04.000Z')",
			selectors: ["notes"],
		},
		{
			sql: "UPDATE runs SET error = CAST(x'41FF42' AS TEXT) WHERE run_id = 'run-mcp-0001'",
			selectors: [],
		},
		{
			sql: "UPDATE steps SET error = CAST(x'41FF42' AS TEXT) WHERE step_row_id = 'step-mcp'",
			selectors: ["steps"],
		},
		{
			sql: "UPDATE attempts SET error = CAST(x'41FF42' AS TEXT) WHERE attempt_id = 'attempt-mcp-0001'",
			selectors: ["attempts"],
		},
	]) {
		const result = toolJson(await probe(scenario.sql, scenario.selectors));
		assert.equal(result.error?.code, "invalid_encoding");
	}
});

test("artifact_get defaults to descriptor-only and opts into a byte range", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const { client, server } = await connect(db);
	t.after(async () => {
		await client.close();
		await server.close();
	});
	const artifact = '{"items":[1,2,3]}';
	const descriptor = toolJson(
		await client.callTool({
			name: "aqven_artifact_get",
			arguments: { runId: "run-mcp", name: "result" },
		}),
	);
	assert.equal(descriptor.data.runId, "run-mcp-0001");
	assert.equal(descriptor.data.name, "result");
	assert.deepEqual(descriptor.data.body, {
		absent: false,
		bytes: Buffer.byteLength(artifact),
		sha256: createHash("sha256").update(artifact).digest("hex"),
		jsonValid: true,
	});
	assert.equal("chunk" in descriptor.data, false);
	assert.equal("value" in descriptor.data, false);
	assert.equal(descriptor.page, null);
	const ignoredOffset = toolJson(
		await client.callTool({
			name: "aqven_artifact_get",
			arguments: { runId: "run-mcp-0001", name: "result", offset: 2 },
		}),
	);
	assert.equal(ignoredOffset.error?.code, "invalid_argument");

	const ranged = toolJson(
		await client.callTool({
			name: "aqven_artifact_get",
			arguments: {
				runId: "run-mcp-0001",
				name: "result",
				offset: 2,
				limit: 5,
			},
		}),
	);
	assert.equal(
		Buffer.from(ranged.data.chunk.data, "base64").toString("utf8"),
		artifact.slice(2, 7),
	);
	assert.equal(ranged.data.chunk.nextOffset, 7);
	assert.deepEqual(ranged.page, { limit: 5, returned: 5, hasMore: true });
});

test("read-only database access denies writes without changing journal bytes", async () => {
	const db = tempDatabase();
	await seedDatabase(db);
	const before = readFileSync(db.file);
	const client = await createPlatformReadDb(db.url);
	try {
		await assert.rejects(
			client.execute(
				"INSERT INTO run_notes (note_id, run_id, kind, text) VALUES ('forbidden', 'run-mcp-0001', 'human', 'no')",
			),
			/readonly|query_only/i,
		);
	} finally {
		client.close();
	}
	assert.deepEqual(readFileSync(db.file), before);
});

test("malformed JSON fallbacks become descriptors instead of large raw summary bodies", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const malformed = `not-json:${"s".repeat(100_000)}`;
	const writer = await createPlatformDb(db.url);
	try {
		await writer.execute({
			sql: "UPDATE runs SET stats_json = ? WHERE run_id = 'run-mcp-0001'",
			args: [malformed],
		});
	} finally {
		writer.close();
	}
	const { client, server } = await connect(db);
	t.after(async () => {
		await client.close();
		await server.close();
	});
	const result = toolJson(
		await client.callTool({
			name: "aqven_run_get",
			arguments: { runId: "run-mcp-0001" },
		}),
	);
	assert.deepEqual(result.data.stats, {
		jsonValid: false,
		absent: false,
		bytes: Buffer.byteLength(malformed),
		sha256: createHash("sha256").update(malformed).digest("hex"),
	});
	assert.equal(JSON.stringify(result).includes(malformed), false);
	assert.ok(JSON.stringify(result).length < 2_000);
});

test("oversized summary responses fail explicitly instead of truncating DTOs", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const writer = await createPlatformDb(db.url);
	try {
		await writer.execute({
			sql: "INSERT INTO run_notes (note_id, run_id, kind, text) VALUES ('large', 'run-mcp-0001', 'human', ?)",
			args: ["x".repeat(140_000)],
		});
	} finally {
		writer.close();
	}
	const { client, server } = await connect(db);
	t.after(async () => {
		await client.close();
		await server.close();
	});
	const result = await client.callTool({
		name: "aqven_run_get",
		arguments: { runId: "run-mcp-0001", selectors: ["notes"] },
	});
	assert.equal(result.isError, true);
	const parsed = toolJson(result);
	assert.equal(parsed.error?.code, "response_too_large");
	assert.match(parsed.error?.message ?? "", /131072/);
	assert.ok(JSON.stringify(result).length < 2_000);
});

test("aqven mcp serves the same read tools over a real stdio client", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "platform-mcp-stdio-"));
	const file = path.join(dir, ".aqven", "platform.db");
	const db = { dir, file, url: `file:${file}` };
	await seedDatabase(db);
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [
			path.resolve("node_modules/tsx/dist/cli.mjs"),
			"--conditions=@aqven/source",
			path.resolve("packages/runtime/src/cli.ts"),
			"mcp",
		],
		cwd: dir,
		env: getDefaultEnvironment(),
		stderr: "pipe",
	});
	const client = new Client({ name: "platform-stdio-test", version: "1.0.0" });
	await client.connect(transport);
	t.after(async () => {
		await client.close();
	});
	const listed = await client.listTools();
	assert.equal(
		listed.tools.some((tool) => tool.name === "aqven_runs_list"),
		true,
	);
	assert.equal(
		listed.tools.some((tool) => tool.name === "aqven_run_finalize_orphaned"),
		false,
	);
	const result = toolJson(
		await client.callTool({ name: "aqven_runs_list", arguments: {} }),
	);
	assert.equal(result.data[0].runId, "run-mcp-0001");
});

test("finalize is opt-in, dry-run by default, and writes only after human elicitation with audit", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const { client, server } = await connect(db, { enableFinalize: true });
	t.after(async () => {
		await client.close();
		await server.close();
	});
	const listed = await client.listTools();
	const finalize = listed.tools.find(
		(tool) => tool.name === "aqven_run_finalize_orphaned",
	);
	assert.ok(finalize);
	assert.equal(finalize.annotations?.destructiveHint, true);

	let decision: "accept" | "decline" = "decline";
	let approvalRequests = 0;
	let approvalMessage = "";
	client.setRequestHandler("elicitation/create", async (request) => {
		approvalRequests += 1;
		approvalMessage = request.params.message;
		return decision === "accept"
			? { action: "accept", content: { confirm: true } }
			: { action: "decline" };
	});

	const dry = toolJson(
		await client.callTool({
			name: "aqven_run_finalize_orphaned",
			arguments: {
				runId: "run-mcp",
				orphaned: true,
				reason: "worker disappeared",
				apply: false,
			},
		}),
	);
	assert.equal(dry.data.applied, false);
	assert.deepEqual(dry.data.wouldUpdate.attemptIds, ["attempt-mcp-0001"]);
	assert.equal(approvalRequests, 0);

	const declined = toolJson(
		await client.callTool({
			name: "aqven_run_finalize_orphaned",
			arguments: {
				runId: "run-mcp",
				orphaned: true,
				reason: "worker disappeared",
				apply: true,
			},
		}),
	);
	assert.equal(declined.error?.code, "approval_declined");
	assert.equal(approvalRequests, 1);
	assert.match(approvalMessage, /run-mcp-0001/);
	assert.match(approvalMessage, /worker disappeared/);
	const afterDecline = await createPlatformReadDb(db.url);
	try {
		const run = await afterDecline.execute(
			"SELECT status FROM runs WHERE run_id = 'run-mcp-0001'",
		);
		const events = await afterDecline.execute(
			"SELECT COUNT(*) AS n FROM run_events WHERE run_id = 'run-mcp-0001'",
		);
		assert.equal(run.rows[0]?.status, "running");
		assert.equal(Number(events.rows[0]?.n), 0);
	} finally {
		afterDecline.close();
	}

	decision = "accept";
	const applied = toolJson(
		await client.callTool({
			name: "aqven_run_finalize_orphaned",
			arguments: {
				runId: "run-mcp-0001",
				orphaned: true,
				reason: "worker disappeared",
				apply: true,
			},
		}),
	);
	assert.equal(applied.data.applied, true);
	assert.equal(approvalRequests, 2);
	const reader = await createPlatformReadDb(db.url);
	try {
		const run = await reader.execute(
			"SELECT status, error FROM runs WHERE run_id = 'run-mcp-0001'",
		);
		assert.equal(run.rows[0]?.status, "error");
		assert.match(String(run.rows[0]?.error), /worker disappeared/);
		const events = await reader.execute(
			"SELECT type, payload_json FROM run_events WHERE run_id = 'run-mcp-0001'",
		);
		assert.equal(events.rows.length, 1);
		assert.equal(events.rows[0]?.type, "run_orphaned_finalized");
		const payload = JSON.parse(String(events.rows[0]?.payload_json));
		assert.equal(payload.reason, "worker disappeared");
		assert.deepEqual(payload.attemptIds, ["attempt-mcp-0001"]);
	} finally {
		reader.close();
	}
});

test("preseeded approval cannot bypass a fresh server-issued elicitation", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const { client, server } = await connect(db, { enableFinalize: true });
	t.after(async () => {
		await client.close();
		await server.close();
	});
	let approvalRequests = 0;
	client.setRequestHandler("elicitation/create", async () => {
		approvalRequests += 1;
		return { action: "decline" };
	});
	const params = {
		name: "aqven_run_finalize_orphaned",
		arguments: {
			runId: "run-mcp-0001",
			orphaned: true,
			reason: "preseeded approval must not count",
			apply: true,
		},
		inputResponses: {
			finalize_orphaned: {
				action: "accept",
				content: { confirm: true },
			},
		},
	};
	const result = toolJson(
		await client.callTool(params as Parameters<Client["callTool"]>[0]),
	);
	assert.equal(approvalRequests, 1);
	assert.equal(result.error?.code, "approval_declined");
	const reader = await createPlatformReadDb(db.url);
	try {
		const run = await reader.execute(
			"SELECT status FROM runs WHERE run_id = 'run-mcp-0001'",
		);
		assert.equal(run.rows[0]?.status, "running");
	} finally {
		reader.close();
	}
});

test("a plan changed during human approval requires a fresh approval", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const { client, server } = await connect(db, { enableFinalize: true });
	t.after(async () => {
		await client.close();
		await server.close();
	});
	const approvalMessages: string[] = [];
	client.setRequestHandler("elicitation/create", async (request) => {
		approvalMessages.push(request.params.message);
		if (approvalMessages.length === 1) {
			const writer = await createPlatformDb(db.url);
			try {
				await writer.execute(
					"UPDATE attempts SET status = 'ok' WHERE attempt_id = 'attempt-mcp-0001'",
				);
			} finally {
				writer.close();
			}
		}
		return { action: "accept", content: { confirm: true } };
	});
	const result = toolJson(
		await client.callTool({
			name: "aqven_run_finalize_orphaned",
			arguments: {
				runId: "run-mcp-0001",
				orphaned: true,
				reason: "plan changed while the human answered",
				apply: true,
			},
		}),
	);
	assert.equal(result.data.applied, true);
	assert.equal(approvalMessages.length, 2);
	assert.notEqual(approvalMessages[0], approvalMessages[1]);
	assert.match(approvalMessages[0] ?? "", /attempts=1/);
	assert.match(approvalMessages[1] ?? "", /attempts=0/);
});

async function seedTraceMcpDatabase(db: TestDatabase): Promise<void> {
	const writer = await createPlatformDb(db.url);
	try {
		await writer.execute({
			sql: `INSERT INTO definitions (hash, kind, id, version, content_json)
			      VALUES ('hash-trace-mcp', 'probe', 'probe.trace', '1', ?)`,
			args: [
				JSON.stringify({
					graph: {
						nodes: [
							{
								id: "critic-loop",
								children: [{ id: "critic-loop-critic" }],
							},
						],
					},
				}),
			],
		});
		await writer.execute({
			sql: `INSERT INTO runs
			      (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			       resolved_policy_json, stats_json, error, started_at, finished_at)
			      VALUES ('run-trace-mcp', 'hash-trace-mcp', 'probe.trace', 'smoke', 'error',
			              'dataset.json', 'input-hash', '{}', '{}', 'critic failed',
			              '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:08.000Z')`,
		});
		const extDir = path.join(
			db.dir,
			".aqven",
			"runs",
			"probe.trace",
			"run-trace-mcp.steps",
		);
		mkdirSync(extDir, { recursive: true });
		writeFileSync(
			path.join(extDir, "row-c2.output.json"),
			'{"fullOutput":"0123456789abcdef"}',
		);
		await writer.execute({
			sql: `INSERT INTO steps
			      (step_row_id, run_id, step_id, step_type, name, parent_step_row_id, status,
			       input_json, output_json, error, started_at, finished_at)
			      VALUES
			        ('row-l1', 'run-trace-mcp', 'critic-loop[1]', 'loop-iteration', 'Iter 1', NULL, 'success',
			         '{"round":1}', '{"ok":false}', NULL, '2026-12-01T10:00:01.000Z', '2026-12-01T10:00:03.000Z'),
			        ('row-c1', 'run-trace-mcp', 'critic-loop-critic', 'inference', 'Critic', 'row-l1', 'success',
			         '{"draft":"first"}', '{"verdict":"revise"}', NULL, '2026-12-01T10:00:01.100Z', '2026-12-01T10:00:02.900Z'),
			        ('row-l2', 'run-trace-mcp', 'critic-loop[2]', 'loop-iteration', 'Iter 2', NULL, 'error',
			         '{"round":2}', NULL, 'schema fail', '2026-12-01T10:00:03.100Z', '2026-12-01T10:00:07.500Z'),
			        ('row-c2', 'run-trace-mcp', 'critic-loop-critic', 'inference', 'Critic', 'row-l2', 'error',
			         '{"draft":"second"}', ?, 'schema fail', '2026-12-01T10:00:03.200Z', '2026-12-01T10:00:07.400Z')`,
			args: [
				JSON.stringify({
					truncated: true,
					sizeBytes: 35,
					head: '{"fullOutput":"0123',
					file: "run-trace-mcp.steps/row-c2.output.json",
				}),
			],
		});
		await writer.execute({
			sql: `INSERT INTO attempts
			      (attempt_id, run_id, step_row_id, stage, item_key, agent_name,
			       model_requested, model_observed, provider_observed, attempt_seq, status,
			       prompt, model_messages, raw_output, parsed_output,
			       finish_reason, error, error_details_json, usage_json, started_at, duration_ms)
			      VALUES
			        ('att-c1', 'run-trace-mcp', 'row-c1', 'critic-loop-critic', NULL, 'critic',
			         'model/a', 'model/a-v1', 'deepinfra/fp4', 1, 'ok',
			         'prompt-1', '[{"role":"user","content":"hi-1"}]', 'raw-1', '{"ok":true}',
			         'stop', NULL, NULL, '{"inputTokens":10,"outputTokens":5,"raw":{"cost":0.001}}',
			         '2026-12-01T10:00:01.200Z', 500),
			        ('att-c2', 'run-trace-mcp', 'row-c2', 'critic-loop-critic', NULL, 'critic',
			         'model/a', 'model/b-v1', 'openrouter/auto', 1, 'error',
			         'prompt-2', '[{"role":"user","content":"hi-2"}]', 'raw-2', NULL,
			         'error', 'bad json', '{"class":"schema_validation"}', '{"inputTokens":20,"outputTokens":8,"raw":{"cost":0.002}}',
			         '2026-12-01T10:00:03.300Z', 900)`,
		});
		await writer.execute({
			sql: `INSERT INTO run_events (run_id, type, payload_json, created_at)
			      VALUES
			        ('run-trace-mcp', 'llm_retry', ?, '2026-12-01T10:00:04.000Z'),
			        ('run-trace-mcp', 'llm_fallback', ?, '2026-12-01T10:00:03.500Z')`,
			args: [
				JSON.stringify({
					stepRowId: "row-c2",
					stage: "critic-loop-critic",
					class: "schema_validation",
					message: "repair round 1",
					details: { repair: true, round: 1, issuesCount: 1 },
				}),
				JSON.stringify({
					stepRowId: "row-c2",
					stage: "critic-loop-critic",
					fromModel: "model/a",
					nextModel: "model/b-v1",
					fallbackStage: "primary",
					error: { class: "rate_limited", message: "429" },
				}),
			],
		});
	} finally {
		writer.close();
	}
}

test("aqven_step_get and aqven_step_content support semantic selectors, previews, and bounded byte ranges", async (t) => {
	const db = tempDatabase();
	await seedTraceMcpDatabase(db);
	const { client, server } = await connect(db, { cwd: db.dir });
	t.after(async () => {
		await client.close();
		await server.close();
	});

	// Ambiguous without #N
	const ambiguous = toolJson(
		await client.callTool({
			name: "aqven_step_get",
			arguments: { runId: "run-trace-mcp", step: "critic-loop-critic" },
		}),
	);
	assert.equal(ambiguous.error?.code, "ambiguous_id");
	assert.deepEqual(ambiguous.error?.candidates, [
		"run-trace-mcp:critic-loop-critic#1",
		"run-trace-mcp:critic-loop-critic#2",
	]);

	// Semantic #2 with attempts, providerObserved, error.code, retryTrace, fallbackEvents, and previews
	const step2 = toolJson(
		await client.callTool({
			name: "aqven_step_get",
			arguments: {
				step: "run-trace-mcp:critic-loop-critic#2",
				previewBytes: 12,
			},
		}),
	);
	assert.equal(step2.data.stepRowId, "row-c2");
	assert.equal(step2.data.parentStepRowId, "row-l2");
	assert.equal(step2.data.parentStepId, "critic-loop[2]");
	assert.equal(step2.data.attempts[0].providerObserved, "openrouter/auto");
	assert.equal(step2.data.attempts[0].error.code, "schema_validation");
	assert.equal(step2.data.retryTrace.length, 1);
	assert.equal(step2.data.fallbackEvents.length, 1);
	assert.equal(step2.data.inputPreview.preview, '{"draft":"se');
	assert.equal(step2.data.inputPreview.truncated, true);
	assert.equal(
		step2.data.outputPreview.externalFile,
		"run-trace-mcp.steps/row-c2.output.json",
	);

	// Step content: external output with pagination
	const out1 = toolJson(
		await client.callTool({
			name: "aqven_step_content",
			arguments: {
				runId: "run-trace-mcp",
				step: "critic-loop-critic#2",
				part: "output",
				offset: 0,
				limit: 16,
			},
		}),
	);
	assert.equal(out1.data.stepRowId, "row-c2");
	assert.equal(out1.data.part, "output");
	assert.equal(out1.page.hasMore, true);
	const out2 = toolJson(
		await client.callTool({
			name: "aqven_step_content",
			arguments: {
				runId: "run-trace-mcp",
				step: "critic-loop-critic#2",
				part: "output",
				offset: out1.data.chunk.nextOffset,
				limit: 64,
			},
		}),
	);
	assert.equal(out2.page.hasMore, false);
	const combined = Buffer.concat([
		Buffer.from(out1.data.chunk.data, "base64"),
		Buffer.from(out2.data.chunk.data, "base64"),
	]).toString("utf8");
	assert.deepEqual(JSON.parse(combined), { fullOutput: "0123456789abcdef" });

	// Step content: part = "attempts" returns prompts, modelMessages, rawOutput, error.code
	const attemptsChunk = toolJson(
		await client.callTool({
			name: "aqven_step_content",
			arguments: {
				step: "run-trace-mcp:critic-loop-critic#2",
				part: "attempts",
				offset: 0,
				limit: 16 * 1024,
			},
		}),
	);
	assert.equal(attemptsChunk.data.attemptCount, 1);
	assert.equal(attemptsChunk.page.hasMore, false);
	const attemptsPayload = JSON.parse(
		Buffer.from(attemptsChunk.data.chunk.data, "base64").toString("utf8"),
	) as Array<{
		attemptId: string;
		providerObserved: string;
		prompt: string;
		modelMessages: unknown[];
		error: { code: string };
	}>;
	assert.equal(attemptsPayload[0]?.attemptId, "att-c2");
	assert.equal(attemptsPayload[0]?.providerObserved, "openrouter/auto");
	assert.equal(attemptsPayload[0]?.prompt, "prompt-2");
	assert.deepEqual(attemptsPayload[0]?.modelMessages, [
		{ role: "user", content: "hi-2" },
	]);
	assert.equal(attemptsPayload[0]?.error.code, "schema_validation");
});

test("aqven_run_trace returns hierarchical tree, retries, fallbacks, and costs", async (t) => {
	const db = tempDatabase();
	await seedTraceMcpDatabase(db);
	const { client, server } = await connect(db);
	t.after(async () => {
		await client.close();
		await server.close();
	});

	const trace = toolJson(
		await client.callTool({
			name: "aqven_run_trace",
			arguments: { runId: "run-trace" },
		}),
	);
	assert.equal(trace.data.runId, "run-trace-mcp");
	assert.equal(trace.data.stepCount, 4);
	assert.equal(trace.data.attemptCount, 2);
	assert.equal(trace.data.retryCount, 1);
	assert.equal(trace.data.fallbackCount, 1);
	assert.ok(Math.abs(trace.data.totalCostUsd - 0.003) < 1e-9);
	assert.equal(trace.data.steps.length, 1);
	assert.equal(trace.data.steps[0].stepId, "critic-loop");
	assert.equal(trace.data.steps[0].children.length, 2);
	assert.equal(trace.data.steps[0].children[1].iteration, 2);
	assert.equal(trace.data.steps[0].children[1].children[0].stepRowId, "row-c2");
	assert.deepEqual(trace.data.steps[0].children[1].children[0].errorCodes, [
		"schema_validation",
	]);
	assert.equal(
		trace.data.steps[0].children[1].children[0].attempts[0].providerObserved,
		"openrouter/auto",
	);

	const noAttempts = toolJson(
		await client.callTool({
			name: "aqven_run_trace",
			arguments: { runId: "run-trace-mcp", includeAttempts: false },
		}),
	);
	assert.equal(
		"attempts" in noAttempts.data.steps[0].children[1].children[0],
		false,
	);
	assert.equal(
		noAttempts.data.steps[0].children[1].children[0].attemptCount,
		1,
	);
});

test("aqven_probe_validate loads AqvenConfig and returns structured issues/status", async (t) => {
	const db = tempDatabase();
	await seedDatabase(db);
	const root = mkdtempSync(path.join(tmpdir(), "mcp-probe-validate-"));
	const probesDir = path.join(root, "probes");
	mkdirSync(path.join(probesDir, "good"), { recursive: true });
	mkdirSync(path.join(probesDir, "bad"), { recursive: true });
	writeFileSync(
		path.join(probesDir, "good", "probe.ts"),
		`export const probe = {
			id: "mcp.good",
			version: 1,
			build: () => ({}),
			content: () => ({
				agents: [{ instructions: "ok", model: "m" }],
				checks: [{ name: "nonempty" }],
			}),
		};`,
	);
	writeFileSync(
		path.join(probesDir, "bad", "probe.ts"),
		`export const probe = {
			id: "mcp.bad",
			version: 1,
			build: () => ({}),
			content: () => ({
				agents: [{ instructions: "", model: "" }],
				checks: [],
			}),
		};`,
	);
	writeFileSync(
		path.join(root, "aqven.config.ts"),
		`export default { defaultLimit: { capacity: 3 }, config: { env: "test" } };`,
	);

	const { client, server } = await connect(db, { probesDir });
	t.after(async () => {
		await client.close();
		await server.close();
	});

	const good = toolJson(
		await client.callTool({
			name: "aqven_probe_validate",
			arguments: { probeId: "mcp.good" },
		}),
	);
	assert.equal(good.data.valid, true);
	assert.equal(good.data.issueCount, 0);
	assert.deepEqual(good.data.issues, []);
	// allProbes is passed to validateProbeDefinition → undeclared config.env warns
	assert.ok(
		(good.data.warnings as Array<{ code: string; message: string }>).some(
			(w) => w.code === "no-dead-project-config" && w.message.includes("env"),
		),
	);

	// Sibling probe declaring `env` in workflow.config clears no-dead-project-config
	mkdirSync(path.join(probesDir, "sibling"), { recursive: true });
	const zodPath = JSON.stringify(path.resolve("node_modules/zod/index.js"));
	writeFileSync(
		path.join(probesDir, "sibling", "probe.ts"),
		`import { z } from ${zodPath};
		export const probe = {
			id: "mcp.sibling",
			version: 1,
			workflow: { config: z.object({ env: z.string().default("test") }) },
			build: () => ({}),
			content: () => ({
				agents: [{ instructions: "ok", model: "m" }],
				checks: [{ name: "nonempty" }],
			}),
		};`,
	);
	const withSibling = toolJson(
		await client.callTool({
			name: "aqven_probe_validate",
			arguments: { probeId: "mcp.good" },
		}),
	);
	assert.equal(
		(withSibling.data.warnings as Array<{ code: string }>).some(
			(w) => w.code === "no-dead-project-config",
		),
		false,
	);

	const bad = toolJson(
		await client.callTool({
			name: "aqven_probe_validate",
			arguments: { probeId: "mcp.bad" },
		}),
	);
	assert.equal(bad.data.valid, false);
	assert.equal(bad.data.issueCount, 3);
	assert.equal(bad.data.issues.length, 3);

	const missing = toolJson(
		await client.callTool({
			name: "aqven_probe_validate",
			arguments: { probeId: "mcp.nonexistent" },
		}),
	);
	assert.equal(missing.error?.code, "not_found");
});
