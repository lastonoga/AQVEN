/**
 * Phase C writer/persist fixes — targeted tests (owner §8.5–§8.10).
 * Each test kills a concrete fault mutant of the ORIGINAL writer
 * (fail-before/pass-after, harness §6): cost=0 hardcode, orphaned
 * attempts, hash-only fingerprint, contract-less snapshot, event-only
 * acceptance, trend persist on non-done runs.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { contentHash } from "@aqven/core";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import { matchingImplementationHash } from "@aqven/matching";
import { createWorkflowChain as instrumentedChain } from "@aqven/patterns";
import type { Client } from "@libsql/client";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import type { ApiContext } from "./api/context";
import { createApiApp } from "./api/routes";
import { evaluateProbe } from "./components";
import { probeContractSnapshot } from "./contract-snapshot";
import {
	type LifecycleContext,
	createLifecycleRegistry,
	diffFingerprintInputs,
	readStoredReportRow,
	recomputeStabilityReport,
} from "./lifecycle";
import { deriveRunGoldenComparison } from "./run-golden";
import type { ProbeDefinition } from "./runtime";
import { createProbeRuntime } from "./runtime";
import { readSmokeReviewState } from "./ui-actions";

function tempDbUrl(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "phase-c-test-"));
	return `file:${path.join(dir, "test.db")}`;
}

const USAGE = {
	inputTokens: {
		total: 10,
		noCache: 10,
		cacheRead: undefined,
		cacheWrite: undefined,
	},
	outputTokens: { total: 5, text: 5, reasoning: undefined },
};

function okModel(text: string) {
	return new MockLanguageModelV3({
		provider: "mock",
		modelId: "mock-model-v1",
		doGenerate: async () => ({
			content: [{ type: "text" as const, text }],
			finishReason: { unified: "stop" as const, raw: "stop" },
			usage: USAGE,
			warnings: [],
		}),
	});
}

/* ---------- 1. cost writer (§8.9): runStats sums usage_json.raw.cost ---------- */

test("cost writer: runStats sums per-attempt raw.cost instead of hardcoded 0", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		const journal = new Journal(client);
		await client.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-cost', 'probe', 'probe.cost', '1', '{}')",
		});
		const runId = await journal.startRun({
			probeHash: "hash-cost",
			probeId: "probe.cost",
			kind: "smoke",
			datasetRef: "dataset",
			input: {},
			resolvedPolicy: {},
		});
		for (const [index, cost] of [0.0024867108, 0.0090885592].entries()) {
			const attemptId = await journal.startAttempt({
				runId,
				stage: "clean-group",
				agentName: "agent",
			});
			await journal.completeAttempt(attemptId, {
				rawOutput: "{}",
				usage: { inputTokens: 100, outputTokens: 10, raw: { cost } },
			});
			void index;
		}
		// A malformed usage snapshot must not break the sum.
		const broken = await journal.startAttempt({ runId, stage: "group" });
		await journal.completeAttempt(broken, { rawOutput: "{}" });
		await client.execute({
			sql: "UPDATE attempts SET usage_json = '{broken' WHERE attempt_id = ?",
			args: [broken],
		});
		const stats = await journal.runStats(runId);
		assert.equal(
			stats.usage.cost,
			0.0024867108 + 0.0090885592,
			"stats cost must be Σ attempts raw.cost (mutant: cost: 0)",
		);
		assert.equal(stats.usage.inputTokens, 200);
		await journal.finishRun(runId, "done", { stats });
		const stored = await client.execute({
			sql: "SELECT stats_json FROM runs WHERE run_id = ?",
			args: [runId],
		});
		const persisted = JSON.parse(String(stored.rows[0]?.stats_json));
		assert.equal(persisted.usage.cost, 0.0024867108 + 0.0090885592);
	} finally {
		client.close();
	}
});

/* ---------- 2. step_row_id writer (§8.7): attempts link to their step ---------- */

test("step_row_id writer: foreach-item and func-step attempts carry their step row", async () => {
	const dbUrl = tempDbUrl();
	const runtime = await createProbeRuntime({ dbUrl });
	const model = okModel("hello");
	const probe: ProbeDefinition = {
		id: "test.links",
		version: 1,
		build: ({ agent }) => {
			const llm = agent({
				name: "link-agent",
				instructions: "echo",
				model: model as never,
			});
			return instrumentedChain({
				id: "test.links",
				name: "Links",
				input: z.object({ items: z.array(z.string()) }),
				result: z.any(),
			})
				.andForEach({
					id: "echo",
					items: (context: { data: { items: string[] } }) => context.data.items,
					itemKey: (item: string) => item,
					step: {
						type: "func",
						execute: async (context: { data: { __item: string } }) =>
							(await llm.generateText(`echo: ${context.data.__item}`)).text,
					},
				})
				.andThen({
					id: "solo",
					execute: async () => (await llm.generateText("solo")).text,
				}) as never;
		},
	};
	const summary = await runtime.runProbe(probe, {
		datasetRef: "test-dataset",
		input: { items: ["a", "b"] },
		kind: "smoke",
	});
	await runtime.close();
	assert.equal(summary.status, "done", summary.error);

	const client = await createPlatformDb(dbUrl);
	try {
		const rows = await client.execute({
			sql: `SELECT a.stage, a.item_key, a.step_row_id, s.step_id
			      FROM attempts a LEFT JOIN steps s ON s.step_row_id = a.step_row_id
			      WHERE a.run_id = ? ORDER BY a.attempt_seq`,
			args: [summary.runId],
		});
		assert.equal(rows.rows.length, 3);
		for (const row of rows.rows) {
			assert.ok(
				row.step_row_id,
				`attempt ${row.stage}/${row.item_key} must link to a step (mutant: NULL)`,
			);
			const expected =
				row.item_key === null
					? String(row.stage)
					: `${row.stage}[${row.item_key}]`;
			assert.equal(String(row.step_id), expected);
		}
	} finally {
		client.close();
	}
});

/* ---------- 3. fingerprint inputs persist + concrete diff (§4.2) ---------- */

function embedderWithModel(model: string, calls?: string[][]) {
	return Object.assign(
		async (texts: string[]): Promise<number[][]> => {
			calls?.push(texts);
			return texts.map((text) => [text.length, text.startsWith("a") ? 1 : 0]);
		},
		{ model },
	);
}

async function seedMatrix(client: Client): Promise<void> {
	await client.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('probe-hash-v1', 'probe', 'probe', '1', '{}')",
	});
	for (const runId of ["run-1", "run-2"]) {
		await client.execute({
			sql: `INSERT INTO runs (
				run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
				matrix_id, model_requested, resolved_policy_json
			) VALUES (?, 'probe-hash-v1', 'probe', 'full', 'done', 'dataset', 'input', 'matrix-1', 'model-v1', '{}')`,
			args: [runId],
		});
		await client.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
			args: [runId, JSON.stringify({ ids: ["alpha"] })],
		});
	}
}

test("fingerprint inputs: matrix report persists its inputs; diff names concrete causes", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedMatrix(client);
		const probe: ProbeDefinition = {
			id: "probe",
			version: 1,
			sourceHash: "probe-source-v1",
			stability: {
				items: (result) =>
					(result as { ids: string[] }).ids.map((name) => ({ name })),
				fields: { name: { type: "embedding", threshold: 0.8 } },
			},
		};
		const ctx: LifecycleContext = {
			client,
			probes: new Map([["probe", { definition: probe }]]),
			config: {
				resources: {
					embedder: embedderWithModel("embed-v1"),
				},
				config: {
					embeddingThreshold: 0.8,
				},
			},
		};
		await recomputeStabilityReport("matrix-1", ctx);
		const row = await readStoredReportRow(client, {
			kind: "matrix",
			id: "matrix-1",
		});
		assert.ok(
			row?.fingerprintInputsJson,
			"inputs must persist with the report",
		);
		const inputs = JSON.parse(row.fingerprintInputsJson as string);
		assert.equal(inputs.probe, "probe-source-v1");
		assert.equal(inputs.embeddingModel, "embed-v1");
		assert.equal(inputs.runs.length, 2);
		assert.equal(
			inputs.runs[0].resultHash,
			contentHash(JSON.stringify({ ids: ["alpha"] })),
		);
		assert.ok(inputs.stability.fields.name, "spec fields are inputs");

		// Concrete diffs — every changed input names itself.
		const specChanged = {
			...inputs,
			stability: {
				...inputs.stability,
				fields: { name: { type: "embedding", threshold: 0.95 } },
			},
		};
		const specReasons = diffFingerprintInputs(inputs, specChanged);
		assert.ok(
			specReasons.some((reason) => reason.includes("stability spec changed")),
			specReasons.join("; "),
		);
		const goldenReasons = diffFingerprintInputs(inputs, {
			...inputs,
			golden: "different-golden-hash",
		});
		assert.ok(
			goldenReasons.some((reason) =>
				reason.includes("golden reference changed"),
			),
		);
		const runReasons = diffFingerprintInputs(inputs, {
			...inputs,
			runs: inputs.runs.map((run: Record<string, unknown>, index: number) =>
				index === 0 ? { ...run, status: "error" } : run,
			),
		});
		assert.ok(runReasons.some((reason) => reason.includes("runs changed")));
		assert.deepEqual(diffFingerprintInputs(inputs, inputs), []);
	} finally {
		client.close();
	}
});

test("fingerprint inputs: run_golden report persists run-level inputs", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await client.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-golden', 'probe', 'probe.golden', '1', '{}')",
		});
		await client.execute({
			sql: `INSERT INTO runs (
				run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
				model_requested, resolved_policy_json
			) VALUES ('run-g1', 'hash-golden', 'probe.golden', 'full', 'done', 'dataset', 'input', 'model-v1', '{}')`,
		});
		const resultJson = JSON.stringify({ names: ["alpha"] });
		await client.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES ('run-g1', 'result', ?)",
			args: [resultJson],
		});
		await client.execute({
			sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('golden-v1', 'gold', 1, 'approved')",
		});
		await client.execute({
			sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-v1', 'item-0', '{\"name\":\"alpha\"}')",
		});
		const probe: ProbeDefinition = {
			id: "probe.golden",
			version: 1,
			sourceHash: "probe-golden-source-v1",
			golden: { set: "gold" },
			stability: {
				items: (result) =>
					(result as { names: string[] }).names.map((name) => ({ name })),
				identity: "name",
				fields: { name: { type: "embedding", threshold: 0.8 } },
			},
		};
		const derived = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: new Map([["probe.golden", { definition: probe }]]),
			embedder: embedderWithModel("embed-v1"),
		});
		assert.equal(derived.status, "ok");
		const row = await readStoredReportRow(client, {
			kind: "run_golden",
			id: "run-g1",
		});
		assert.ok(row?.fingerprintInputsJson);
		const inputs = JSON.parse(row.fingerprintInputsJson as string);
		assert.equal(inputs.run.runId, "run-g1");
		assert.equal(inputs.run.status, "done");
		assert.equal(inputs.run.resultHash, contentHash(resultJson));
		assert.equal(inputs.probe, "probe-golden-source-v1");
		assert.equal(inputs.fingerprintVersion, 2);
		assert.equal(inputs.matchingImplementationHash, matchingImplementationHash);
	} finally {
		client.close();
	}
});

test("fingerprint inputs: reads survive a pre-migration DB (read-only API never migrates)", async () => {
	// Adversarial: the API opens mode=ro connections WITHOUT migrations; a
	// DB created before fingerprint_inputs_json existed must still serve
	// reports (inputs honestly undefined), never a SQLITE_ERROR.
	const client = await createPlatformDb(":memory:");
	try {
		await client.execute("DROP TABLE stability_reports");
		await client.execute(`CREATE TABLE stability_reports (
			scope_id TEXT PRIMARY KEY, report_kind TEXT NOT NULL,
			probe_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
			report_json TEXT NOT NULL,
			computed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
		)`);
		await client.execute({
			sql: `INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json)
			      VALUES ('matrix-old', 'matrix', 'probe', 'fp-old', '{"schemaVersion":1}')`,
		});
		const row = await readStoredReportRow(client, {
			kind: "matrix",
			id: "matrix-old",
		});
		assert.equal(row?.fingerprint, "fp-old");
		assert.equal(row?.fingerprintInputsJson, undefined);
	} finally {
		client.close();
	}
});

/* ---------- 4. trend persist done-gate (§8.6) ---------- */

test("trend persist: runCompleted skips non-done runs (no embedder spend)", async () => {
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	try {
		await client.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-golden', 'probe', 'probe.golden', '1', '{}')",
		});
		await client.execute({
			sql: `INSERT INTO runs (
				run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
				model_requested, resolved_policy_json
			) VALUES ('run-err', 'hash-golden', 'probe.golden', 'full', 'error', 'dataset', 'input', 'model-v1', '{}')`,
		});
		await client.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES ('run-err', 'result', '{\"names\":[\"alpha\"]}')",
		});
		await client.execute({
			sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('golden-v1', 'gold', 1, 'approved')",
		});
		await client.execute({
			sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-v1', 'item-0', '{\"name\":\"alpha\"}')",
		});
		const probe: ProbeDefinition = {
			id: "probe.golden",
			version: 1,
			sourceHash: "probe-golden-source-v1",
			golden: { set: "gold" },
			stability: {
				items: (result) =>
					(result as { names: string[] }).names.map((name) => ({ name })),
				identity: "name",
				fields: { name: { type: "embedding", threshold: 0.8 } },
			},
		};
		await createLifecycleRegistry().runCompleted(
			{ runId: "run-err", probeId: "probe.golden" },
			{
				client,
				probes: new Map([["probe.golden", { definition: probe }]]),
				config: {
					resources: { embedder: embedderWithModel("embed-v1", calls) },
				},
			},
		);
		assert.equal(calls.length, 0, "error run must not spend embedder calls");
		const row = await readStoredReportRow(client, {
			kind: "run_golden",
			id: "run-err",
		});
		assert.equal(row, undefined, "error run persists no trend point");
	} finally {
		client.close();
	}
});

/* ---------- 5. contract snapshot (§8.10, gap #5) ---------- */

test("contract snapshot: registration persists fields/partition/golden/checks/metrics/identity", async () => {
	const dbUrl = tempDbUrl();
	const runtime = await createProbeRuntime({ dbUrl });
	const model = okModel("ok");
	const probe: ProbeDefinition = {
		id: "test.contract",
		version: 1,
		stability: {
			items: (result) =>
				(result as { names: string[] }).names.map((name) => ({ name })),
			fields: { name: { type: "embedding", threshold: 0.9 } },
			partition: { of: "zone", clusterBy: "group" },
		},
		golden: { set: "gold" },
		build: ({ agent }) => {
			const llm = agent({
				name: "contract-agent",
				instructions: "x",
				model: model as never,
			});
			return instrumentedChain({
				id: "test.contract",
				name: "Contract",
				input: z.object({ names: z.array(z.string()) }),
				result: z.any(),
			}).andThen({
				id: "solo",
				execute: async () => (await llm.generateText("x")).text,
			}) as never;
		},
		evaluate: evaluateProbe({
			checks: [
				{
					name: "zone-id-conservation",
					desc: "every input id appears exactly once",
					rule: "selected == universe",
					threshold: "0 violations",
					run: () => ({ status: "passed" as const }),
				},
			],
			metrics: [
				{
					name: "clean-dedup-counts",
					primary: true,
					run: () => ({ zones: 1 }),
				},
			],
		}),
	};
	const summary = await runtime.runProbe(probe, {
		datasetRef: "test-dataset",
		input: { names: ["alpha"] },
		kind: "smoke",
	});
	await runtime.close();
	assert.equal(summary.status, "done", summary.error);

	const client = await createPlatformDb(dbUrl);
	try {
		const row = await client.execute({
			sql: "SELECT content_json FROM definitions WHERE id = 'test.contract' AND kind = 'probe'",
		});
		const content = JSON.parse(String(row.rows[0]?.content_json));
		const contract = content.contract;
		assert.ok(contract, "snapshot must carry the contract (mutant: omitted)");
		assert.equal(contract.stability.fields[0].field, "name");
		assert.equal(contract.stability.fields[0].type, "embedding");
		assert.equal(contract.stability.fields[0].threshold, 0.9);
		assert.deepEqual(contract.stability.partition, {
			of: "zone",
			clusterBy: "group",
		});
		assert.equal(contract.golden.set, "gold");
		assert.equal(contract.checks[0].name, "zone-id-conservation");
		assert.equal(
			contract.checks[0].desc,
			"every input id appears exactly once",
		);
		assert.equal(contract.checks[0].rule, "selected == universe");
		assert.equal(contract.checks[0].threshold, "0 violations");
		assert.equal(contract.metrics[0].name, "clean-dedup-counts");
		assert.equal(contract.metrics[0].primary, true);
		assert.equal(
			contract.resolvedIdentity,
			"join of all fields (runtime default)",
		);
	} finally {
		client.close();
	}
});

test("contract snapshot: features rules + outputSchema serialize declaratively", () => {
	const probe = {
		id: "test.features",
		version: 1,
		stability: {
			items: (result: unknown) =>
				(result as { names: string[] }).names.map((name) => ({ name })),
			fields: {
				kind: "exact",
				name: {
					type: "features",
					features: {
						stem: { extract: "stem", rule: "embedding" },
						numbers: { extract: "numbers", rule: "exact" },
					},
				},
			},
		},
		workflow: { result: z.object({ zones: z.number() }) },
	} as unknown as ProbeDefinition;
	const contract = probeContractSnapshot(probe);
	assert.ok(contract?.stability);
	const name = contract.stability.fields.find(
		(field) => field.field === "name",
	);
	assert.equal(name?.type, "features");
	assert.equal(name?.features?.length, 2);
	const stem = name?.features?.find((feature) => feature.name === "stem");
	assert.equal(stem?.type, "embedding");
	assert.equal(
		stem?.threshold,
		0.85,
		"default threshold from resolveFieldRule",
	);
	const numbers = name?.features?.find((feature) => feature.name === "numbers");
	assert.equal(numbers?.type, "exact");
	assert.equal(numbers?.threshold, 1);
	const outputSchema = contract.outputSchema as {
		type?: string;
		properties?: Record<string, unknown>;
		required?: string[];
	};
	assert.equal(outputSchema.type, "object");
	assert.deepEqual(outputSchema.properties?.zones, { type: "number" });
	assert.deepEqual(outputSchema.required, ["zones"]);
});

/* ---------- 6. acceptance entity (§8.5) ---------- */

async function seedSmoke(
	client: Client,
	runId: string,
	status: string,
	startedAt: string,
): Promise<void> {
	await client.execute({
		sql: "INSERT OR IGNORE INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-acc', 'probe', 'probe.acc', '1', '{}')",
	});
	await client.execute({
		sql: `INSERT INTO runs (
			run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			resolved_policy_json, started_at
		) VALUES (?, 'hash-acc', 'probe.acc', 'smoke', ?, 'dataset', 'input', '{}', ?)`,
		args: [runId, status, startedAt],
	});
}

test("acceptance entity: gate reads the record; newer smoke lapses it; legacy events still count", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		const journal = new Journal(client);
		const input = {
			probeId: "probe.acc",
			probeHash: "hash-acc",
			dataset: "dataset",
		};
		await seedSmoke(client, "smoke-1", "done", "2026-11-24T10:00:00.000Z");
		const before = await readSmokeReviewState(client, input);
		assert.equal(before.accepted, false);

		const record = await journal.recordAcceptance({
			...input,
			datasetRef: input.dataset,
			smokeRunId: "smoke-1",
			reviewer: "owner",
			rationale: "smoke reviewed: 65/68 acceptable",
		});
		const after = await readSmokeReviewState(client, input);
		assert.equal(after.accepted, true, "entity record must satisfy the gate");
		assert.equal(after.record?.acceptanceId, record.acceptanceId);
		assert.equal(after.record?.rationale, "smoke reviewed: 65/68 acceptable");

		// A newer done smoke lapses the old acceptance (owner must review it).
		await seedSmoke(client, "smoke-2", "done", "2026-11-24T12:00:00.000Z");
		const lapsed = await readSmokeReviewState(client, input);
		assert.equal(lapsed.accepted, false);
		assert.equal(lapsed.latest?.runId, "smoke-2");

		// Legacy event-only acceptance (pre-entity history) keeps its gate.
		await journal.emit("smoke-2", "ui_smoke_accepted", { action: "full" });
		const legacy = await readSmokeReviewState(client, input);
		assert.equal(legacy.accepted, true);
		assert.equal(legacy.record, null);
	} finally {
		client.close();
	}
});

test("acceptance API: GET gate state + POST accept write path", async () => {
	const dbUrl = tempDbUrl();
	const seed = await createPlatformDb(dbUrl);
	await seedSmoke(seed, "smoke-api", "done", "2026-11-24T10:00:00.000Z");
	seed.close();
	const readClient = await createPlatformReadDb(dbUrl);
	const ctx: ApiContext = {
		client: readClient,
		probes: new Map(),
		probeErrors: [],
		config: undefined,
		probeDir: process.cwd(),
		dbUrl,
	};
	const app = createApiApp(ctx);
	try {
		const gateBefore = await app.request(
			"/api/probes/probe.acc/acceptance?dataset=dataset",
		);
		assert.equal(gateBefore.status, 200);
		const before = (await gateBefore.json()) as {
			accepted: boolean;
			record: unknown;
		};
		assert.equal(before.accepted, false);
		assert.equal(before.record, null);

		const missingRationale = await app.request("/api/probes/probe.acc/accept", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ dataset: "dataset", reviewer: "owner" }),
		});
		assert.equal(missingRationale.status, 400);

		const accepted = await app.request("/api/probes/probe.acc/accept", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				dataset: "dataset",
				reviewer: "owner",
				rationale: "reviewed via API",
			}),
		});
		assert.equal(accepted.status, 201);
		const record = (await accepted.json()) as {
			smokeRunId: string;
			probeHash: string;
			reviewer: string;
		};
		assert.equal(record.smokeRunId, "smoke-api");
		assert.equal(record.probeHash, "hash-acc");
		assert.equal(record.reviewer, "owner");

		const gateAfter = await app.request(
			"/api/probes/probe.acc/acceptance?dataset=dataset",
		);
		const after = (await gateAfter.json()) as {
			accepted: boolean;
			record: { rationale: string } | null;
		};
		assert.equal(after.accepted, true);
		assert.equal(after.record?.rationale, "reviewed via API");

		// A full run is not acceptable as smoke.
		await seedSmokeFull(dbUrl);
		const wrongKind = await app.request("/api/probes/probe.acc/accept", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				smokeRunId: "full-api",
				reviewer: "owner",
				rationale: "x",
			}),
		});
		assert.equal(wrongKind.status, 400);
	} finally {
		readClient.close();
	}
});

async function seedSmokeFull(dbUrl: string): Promise<void> {
	const client = await createPlatformDb(dbUrl);
	try {
		await client.execute({
			sql: `INSERT INTO runs (
				run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
				resolved_policy_json
			) VALUES ('full-api', 'hash-acc', 'probe.acc', 'full', 'done', 'dataset', 'input', '{}')`,
		});
	} finally {
		client.close();
	}
}
