import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { contentHash, stableStringify } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import { matchingImplementationHash } from "@aqven/matching";
import { createClient } from "@libsql/client";
import type { Client } from "@libsql/client";
import { check } from "./checks";
import type { AqvenConfig, EmbeddingAdapterLike } from "./config";
import {
	BUILTIN_STABILITY_HOOK_ID,
	type LifecycleContext,
	type MatrixInput,
	type StoredMatrixItemAnalysis,
	buildReportPayload,
	canonicalIssueAnalysis,
	classifyMatrixEntityStates,
	computeFieldsPresence,
	createLifecycleRegistry,
	deriveMatrixEntityStates,
	diffFingerprintInputs,
	fieldGoldenAxes,
	markMatrixBatchRunning,
	readStabilityReport,
	readStoredReportRow,
	recomputeRunEvaluation,
	recomputeStabilityReport,
	stabilityFingerprintBase,
	unmarkMatrixBatchRunning,
	withCanonicalFlakyCounts,
} from "./lifecycle";
import { definePipeline } from "./pipeline";
import type { ProbeDefinition } from "./runtime";
import type { StabilityReport } from "./stability";

const execFileAsync = promisify(execFile);

function embedderWithModel(model: string, calls?: string[][]) {
	return Object.assign(
		async (texts: string[]): Promise<number[][]> => {
			calls?.push(texts);
			return texts.map((text) => [text.length, text.startsWith("a") ? 1 : 0]);
		},
		{ model },
	);
}

function definition(overrides: Partial<ProbeDefinition> = {}): ProbeDefinition {
	return {
		id: "probe",
		version: 1,
		sourceHash: "probe-source-v1",
		stability: {
			items: (result) =>
				(result as { ids: string[] }).ids.map((name) => ({ name })),
		},
		...overrides,
	};
}

async function seedMatrix(
	client: Client,
	options: { result?: unknown; probeHash?: string } = {},
): Promise<void> {
	const probeHash = options.probeHash ?? "probe-hash-v1";
	await client.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES (?, 'probe', 'probe', '1', '{}')",
		args: [probeHash],
	});
	for (const [index, runId] of ["run-1", "run-2"].entries()) {
		await client.execute({
			sql: `INSERT INTO runs (
				run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
				matrix_id, model_requested, resolved_policy_json
			) VALUES (?, ?, 'probe', 'full', 'done', 'dataset', 'input', 'matrix-1', 'model-v1', '{}')`,
			args: [runId, probeHash],
		});
		await client.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
			args: [
				runId,
				JSON.stringify(
					options.result ?? { ids: index === 0 ? ["alpha"] : ["alpha"] },
				),
			],
		});
	}
}

function context(
	client: Client,
	probe: ProbeDefinition = definition(),
	config: AqvenConfig = {},
): LifecycleContext {
	return {
		client,
		probes: new Map([["probe", { definition: probe }]]),
		config,
	};
}

test("lifecycle registry keeps built-ins first and rejects project overrides", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		const events: string[] = [];
		const registry = createLifecycleRegistry([
			{
				id: "project.audit",
				goldenChanged: (goldenId) => {
					events.push(`project:${goldenId}`);
				},
			},
		]);
		assert.equal(registry.ids()[0], BUILTIN_STABILITY_HOOK_ID);
		assert.throws(
			() =>
				createLifecycleRegistry([
					{ id: BUILTIN_STABILITY_HOOK_ID, matrixCompleted: async () => {} },
				]),
			/reserved|built-in/,
		);
		await registry.goldenChanged("missing-golden", context(client));
		assert.deepEqual(events, ["project:missing-golden"]);
	} finally {
		client.close();
	}
});

test("matrixCompleted persists a report and page reads do not invoke embeddings", async () => {
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	const config: AqvenConfig = {
		resources: { embedder: embedderWithModel("embed-v1", calls) },
		config: { embeddingThreshold: 0.8 },
	};
	const probe = definition({
		stability: {
			items: definition().stability?.items ?? (() => []),
			fields: { name: { type: "embedding", threshold: 0.8 } },
		},
	});
	try {
		await seedMatrix(client);
		const missing = await readStabilityReport(
			"matrix-1",
			context(client, probe, config),
		);
		assert.equal(missing.state, "not_computed");
		assert.equal(calls.length, 0, "a report miss must not start live work");
		const registry = createLifecycleRegistry(config.hooks);
		await registry.matrixCompleted("matrix-1", context(client, probe, config));
		const storedResult = await readStabilityReport(
			"matrix-1",
			context(client, probe, config),
		);
		assert.equal(storedResult.state, "fresh");
		if (storedResult.state !== "fresh") throw new Error("report not stored");
		const stored = storedResult.stored;
		assert.equal(stored.matrixId, "matrix-1");
		assert.equal(stored.payload.report.infra.done, 2);
		assert.equal(stored.payload.report.fieldPresence?.[0]?.field, "name");
		const presentCells = stored.payload.itemAnalysis[0]?.cells.filter(
			(cell) => cell.state === "present",
		);
		assert.deepEqual(
			presentCells?.map((cell) => Object.keys(cell.fieldScores ?? {})),
			[["name"], ["name"]],
			"matched cells persist per-field scores for render-time heat",
		);
		for (const cell of presentCells ?? []) {
			assert.ok(
				Math.abs((cell.fieldScores?.name ?? 0) - 1) < 1e-12,
				"embedding score should be approximately identical",
			);
		}
		assert.equal(calls.length, 1);

		const fresh = await readStabilityReport(
			"matrix-1",
			context(client, probe, config),
		);
		assert.equal(fresh.state, "fresh");
		assert.equal(
			calls.length,
			1,
			"fingerprint/read must not call the embedder",
		);
		assert.equal(
			fresh.state === "fresh" ? fresh.stored.fingerprint : "",
			stored.fingerprint,
		);
	} finally {
		client.close();
	}
});

test("fingerprint invalidates on embedder model and stability spec changes", async () => {
	const client = await createPlatformDb(":memory:");
	const config: AqvenConfig = {
		resources: { embedder: embedderWithModel("embed-v1") },
	};
	const probe = definition({
		stability: {
			items: definition().stability?.items ?? (() => []),
			fields: { name: "embedding" },
		},
	});
	try {
		await seedMatrix(client);
		await recomputeStabilityReport("matrix-1", context(client, probe, config));
		config.resources = { embedder: embedderWithModel("embed-v2") };
		assert.equal(
			(await readStabilityReport("matrix-1", context(client, probe, config)))
				.state,
			"stale",
		);

		config.resources = { embedder: embedderWithModel("embed-v1") };
		assert.equal(
			(await readStabilityReport("matrix-1", context(client, probe, config)))
				.state,
			"fresh",
		);
		probe.stability = {
			...probe.stability,
			fields: { name: { type: "embedding", threshold: 0.95 } },
			items: definition().stability?.items ?? (() => []),
		};
		assert.equal(
			(await readStabilityReport("matrix-1", context(client, probe, config)))
				.state,
			"stale",
		);
	} finally {
		client.close();
	}
});

test("golden version change marks related matrix stale and goldenChanged recomputes it", async () => {
	const client = await createPlatformDb(":memory:");
	const probe = definition({ golden: { set: "gold" } });
	try {
		await seedMatrix(client);
		for (const [version, name] of [
			[1, "alpha"],
			[2, "beta"],
		] as const) {
			const goldenId = `golden-${version}`;
			await client.execute({
				sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES (?, 'gold', ?, 'approved')",
				args: [goldenId, version],
			});
			await client.execute({
				sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES (?, ?, ?)",
				args: [goldenId, name, JSON.stringify({ name })],
			});
			if (version === 1) {
				await recomputeStabilityReport("matrix-1", context(client, probe));
			}
		}
		assert.equal(
			(await readStabilityReport("matrix-1", context(client, probe))).state,
			"stale",
		);
		await createLifecycleRegistry().goldenChanged(
			"golden-2",
			context(client, probe),
		);
		const fresh = await readStabilityReport("matrix-1", context(client, probe));
		assert.equal(fresh.state, "fresh");
		assert.equal(
			fresh.state === "fresh"
				? fresh.stored.payload.goldenReport?.items[0]?.text
				: undefined,
			"beta",
		);
	} finally {
		client.close();
	}
});

test("runCompleted resolves matrix_id from the journal and updates the store", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedMatrix(client);
		await createLifecycleRegistry().runCompleted(
			{ runId: "run-2" },
			context(client),
		);
		const state = await readStabilityReport("matrix-1", context(client));
		assert.equal(state.state, "fresh");
	} finally {
		client.close();
	}
});

test("recompute persists partitionReport and its declarative fingerprint", async () => {
	const client = await createPlatformDb(":memory:");
	const probe = definition({
		stability: {
			items: definition().stability?.items ?? (() => []),
			partition: {
				declaration: { fixture: "all-singleton-v1" },
				extract: (result: unknown) => ({
					universe: (result as { decisionUniverse: string[] }).decisionUniverse,
					assignments: new Map<string, string>(),
				}),
			},
		},
	});
	try {
		await seedMatrix(client, {
			result: {
				ids: ["alpha"],
				decisionUniverse: ["zone-1", "zone-2"],
			},
		});
		const stored = await recomputeStabilityReport(
			"matrix-1",
			context(client, probe),
		);
		const partition = stored.payload.report.partitionReport;
		assert.equal(partition?.status, "ok");
		if (partition?.status !== "ok") return;
		assert.equal(partition.universeSize, 2);
		assert.equal(partition.ari.mean, 1);
		assert.deepEqual(partition.runIds, ["run-1", "run-2"]);
		assert.ok(
			partition.entities.every((entity) => entity.exactNeighborhoodAllRuns),
		);

		const current = probe.stability?.partition;
		assert.ok(current && "extract" in current);
		current.declaration = { fixture: "all-singleton-v2" };
		assert.equal(
			(await readStabilityReport("matrix-1", context(client, probe))).state,
			"stale",
			"changing only declarative partition fields must invalidate the report",
		);
	} finally {
		client.close();
	}
});

test("pre-scope stability_reports are rebuilt into the kind-scoped model, reports preserved", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "stability-migrate-"));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const legacy = createClient({ url: dbUrl });
	try {
		await legacy.execute(`CREATE TABLE stability_reports (
			matrix_id TEXT PRIMARY KEY, probe_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
			report_json TEXT NOT NULL, computed_at TEXT NOT NULL DEFAULT '2026-11-20T00:00:00.000Z')`);
		await legacy.execute({
			sql: "INSERT INTO stability_reports (matrix_id, probe_id, fingerprint, report_json) VALUES ('matrix-old', 'probe', 'fp-old', '{\"schemaVersion\":1}')",
		});
	} finally {
		legacy.close();
	}
	const client = await createPlatformDb(dbUrl);
	try {
		const row = await client.execute(
			"SELECT scope_id, report_kind, probe_id, fingerprint, report_json, computed_at FROM stability_reports",
		);
		assert.equal(row.rows.length, 1);
		assert.deepEqual(
			{
				scopeId: String(row.rows[0]?.scope_id),
				kind: String(row.rows[0]?.report_kind),
				fingerprint: String(row.rows[0]?.fingerprint),
			},
			{ scopeId: "matrix-old", kind: "matrix", fingerprint: "fp-old" },
			"the stored matrix report survives the scope rebuild",
		);
		// The generalized layer reads the migrated row through the matrix scope.
		const stored = await readStoredReportRow(client, {
			kind: "matrix",
			id: "matrix-old",
		});
		assert.equal(stored?.fingerprint, "fp-old");
	} finally {
		client.close();
	}
});

test("fingerprint v2 pins the shared matching implementation hash", () => {
	const probe = definition();
	const inputs = stabilityFingerprintBase({
		definition: probe,
		probeHash: "probe-hash-v1",
		spec: probe.stability,
		golden: { items: [], fingerprint: "none" },
	});
	assert.equal(inputs.fingerprintVersion, 2);
	assert.equal(inputs.matchingImplementationHash, matchingImplementationHash);
	assert.equal(
		"matchingImplementationHash" in (inputs.stability as object),
		false,
	);
});

test("matching implementation staleness has an explicit reason even when the old key is absent", () => {
	const current = {
		fingerprintVersion: 2,
		matchingImplementationHash,
	};
	assert.deepEqual(diffFingerprintInputs({ fingerprintVersion: 2 }, current), [
		"matching implementation changed after computation",
	]);
	assert.deepEqual(diffFingerprintInputs(current, current), []);
});

test("hash-only fingerprint migration preserves matrix payload bytes and never rewrites the old stored report on read", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedMatrix(client);
		const ctx = context(client);
		const first = await recomputeStabilityReport("matrix-1", ctx);
		assert.equal(
			first.payload.display.itemSetup.id,
			"join of all fields (runtime default)",
		);
		const payloadBytes = JSON.stringify(first.payload);
		assert.equal(
			createHash("sha256").update(payloadBytes).digest("hex"),
			"50014875df500be237f9694b29b1558177fb22097defe6f4d7e809080c503a0a",
			"the v2 hash change must not alter the payload fixture",
		);
		const row = await readStoredReportRow(client, {
			kind: "matrix",
			id: "matrix-1",
		});
		assert.ok(row?.fingerprintInputsJson);
		const currentInputs = JSON.parse(row.fingerprintInputsJson) as Record<
			string,
			unknown
		>;
		const legacyInputs: Record<string, unknown> = {
			...Object.fromEntries(
				Object.entries(currentInputs).filter(
					([key]) => key !== "matchingImplementationHash",
				),
			),
			fingerprintVersion: 1,
		};
		await client.execute({
			sql: `UPDATE stability_reports
			      SET fingerprint = ?, fingerprint_inputs_json = ?
			      WHERE scope_id = 'matrix-1' AND report_kind = 'matrix'`,
			args: [contentHash(legacyInputs), stableStringify(legacyInputs)],
		});

		const stale = await readStabilityReport("matrix-1", ctx);
		assert.equal(stale.state, "stale");
		assert.equal(stale.currentFingerprint, first.fingerprint);
		if (stale.state === "stale") {
			assert.ok(stale.storedInputs);
			assert.ok(
				diffFingerprintInputs(stale.storedInputs, stale.currentInputs).some(
					(reason) => reason.includes("matching implementation changed"),
				),
			);
		}
		const untouched = await readStoredReportRow(client, {
			kind: "matrix",
			id: "matrix-1",
		});
		assert.equal(untouched?.reportJson, payloadBytes);
		assert.equal(untouched?.fingerprint, contentHash(legacyInputs));

		const recomputed = await recomputeStabilityReport("matrix-1", ctx);
		assert.equal(JSON.stringify(recomputed.payload), payloadBytes);
		assert.equal(recomputed.fingerprint, first.fingerprint);
	} finally {
		client.close();
	}
});

test("stability recompute CLI computes a missing report without a page load", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "stability-cli-"));
	const dbUrl = `file:${path.join(dir, ".aqven", "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	try {
		await seedMatrix(client);
	} finally {
		client.close();
	}
	const probesDir = path.join(dir, "probes");
	const { mkdir, writeFile } = await import("node:fs/promises");
	await mkdir(path.join(probesDir, "probe"), { recursive: true });
	await writeFile(
		path.join(probesDir, "probe", "probe.ts"),
		`export const probe = {
			id: "probe", version: 1, build: () => { throw new Error("not run"); },
			stability: { items: (result: { ids: string[] }) => result.ids.map((name) => ({ name })) }
		};`,
	);
	const tsx = path.resolve("node_modules/tsx/dist/cli.mjs");
	const cli = path.resolve("packages/runtime/src/cli.ts");
	const { stdout } = await execFileAsync(
		process.execPath,
		[
			tsx,
			"--conditions=@aqven/source",
			cli,
			"stability",
			"recompute",
			"matrix-1",
		],
		{ cwd: dir, env: { ...process.env, PROBE_DIR: probesDir } },
	);
	assert.match(stdout, /stability report/);
	const verify = await createPlatformDb(dbUrl);
	try {
		const row = await verify.execute(
			"SELECT scope_id, report_json FROM stability_reports WHERE scope_id = 'matrix-1'",
		);
		assert.equal(row.rows.length, 1);
		const payload = JSON.parse(String(row.rows[0]?.report_json)) as {
			report: { infra: { done: number } };
		};
		assert.equal(payload.report.infra.done, 2);
	} finally {
		verify.close();
	}
});

test("offline payload observer wraps the prepared matcher without changing the report", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		const probe = definition({
			stability: {
				items: definition().stability?.items ?? (() => []),
				fields: { name: "exact" },
			},
		});
		const outcomes = ["run-1", "run-2"].map((runId) => ({
			runId,
			status: "done",
			result: { ids: ["alpha"] },
		}));
		const input: MatrixInput = {
			runs: outcomes.map((outcome) => ({
				run_id: outcome.runId,
				probe_id: "probe",
				probe_hash: "probe-hash-v1",
				status: outcome.status,
				started_at: "2026-01-01T00:00:00.000Z",
				variant_json: null,
				resumed_from: null,
			})),
			outcomes,
			probeId: "probe",
			definition: probe,
			spec: probe.stability,
			golden: { items: [], fingerprint: "none" },
			fingerprint: "offline-fixture",
			fingerprintInputs: {},
		};
		const ctx = context(client, probe);
		const baseline = await buildReportPayload(input, ctx);
		const stages: string[] = [];
		let wrapped = 0;
		const observed = await buildReportPayload(input, ctx, {
			wrapDerived: (derived) => {
				wrapped += 1;
				return derived;
			},
			stage: (stage) => stages.push(stage),
		});
		assert.equal(wrapped, 1);
		assert.deepEqual(stages, [
			"matrix",
			"golden",
			"item-analysis-alignment",
			"item-analysis",
			"fields-presence",
			"canonical-counts",
			"golden-axes",
			"between-values",
		]);
		assert.deepEqual(observed, baseline);
		assert.equal(observed.itemAnalysis.length, 1);
		assert.equal(observed.fieldsPresence?.alpha?.name?.fraction, 1);
	} finally {
		client.close();
	}
});

test("resources.embedder supports EmbeddingAdapterLike with canonical identity (no [object Object] collision) and spec.embedder precedence", async () => {
	const makeAdapter = (
		model: string,
		calls: string[][],
		dimsRef: { value: number | undefined } = { value: undefined },
	): EmbeddingAdapterLike => ({
		embed: async (text) => {
			calls.push([text]);
			dimsRef.value = 2;
			return [text.length, 1];
		},
		embedBatch: async (texts) => {
			calls.push([...texts]);
			dimsRef.value = 2;
			return texts.map((text) => [text.length, text.startsWith("a") ? 1 : 0]);
		},
		getDimensions: () => dimsRef.value,
		getModelName: () => model,
	});

	const callsA: string[][] = [];
	const callsSpec: string[][] = [];
	const dims = { value: undefined as number | undefined };
	const adapterA = makeAdapter("adapter-model-a", callsA, dims);
	const adapterB = makeAdapter("adapter-model-b", []);
	const specOverride = embedderWithModel("spec-override-model", callsSpec);

	// Verify two EmbeddingAdapterLike instances produce distinct canonical identities, never "[object Object]".
	const baseA = stabilityFingerprintBase({
		definition: definition(),
		probeHash: "probe-hash-v1",
		embedder: adapterA,
		golden: { items: [], fingerprint: "none" },
	});
	const baseB = stabilityFingerprintBase({
		definition: definition(),
		probeHash: "probe-hash-v1",
		embedder: adapterB,
		golden: { items: [], fingerprint: "none" },
	});
	assert.equal(baseA.embeddingModel, "adapter-model-a");
	assert.equal(baseB.embeddingModel, "adapter-model-b");
	assert.notEqual(baseA.embeddingImplementation, "[object Object]");
	assert.notEqual(baseA.embeddingImplementation, baseB.embeddingImplementation);

	const client = await createPlatformDb(":memory:");
	const probe = definition({
		stability: {
			items: definition().stability?.items ?? (() => []),
			fields: { name: { type: "embedding", threshold: 0.8 } },
		},
	});
	try {
		await seedMatrix(client);
		const config: AqvenConfig = {
			resources: { embedder: adapterA },
			config: { embeddingThreshold: 0.8 },
		};
		const stored = await recomputeStabilityReport(
			"matrix-1",
			context(client, probe, config),
		);
		assert.equal(stored.payload.display.embeddingModel, "adapter-model-a");
		assert.equal(callsA.length, 1, "resources.embedder was invoked");
		// getDimensions() became 2 during embedBatch; report must stay fresh.
		assert.equal(dims.value, 2);
		assert.equal(
			(await readStabilityReport("matrix-1", context(client, probe, config)))
				.state,
			"fresh",
		);
		// Switching to adapterB with different model must invalidate the report.
		const changedConfig: AqvenConfig = {
			resources: { embedder: adapterB },
			config: { embeddingThreshold: 0.8 },
		};
		assert.equal(
			(
				await readStabilityReport(
					"matrix-1",
					context(client, probe, changedConfig),
				)
			).state,
			"stale",
		);
		// spec.embedder takes precedence over config.resources.embedder.
		const probeWithSpecEmbedder = definition({
			stability: {
				items: definition().stability?.items ?? (() => []),
				fields: { name: { type: "embedding", threshold: 0.8 } },
				embedder: specOverride,
			},
		});
		const specStored = await recomputeStabilityReport(
			"matrix-1",
			context(client, probeWithSpecEmbedder, config),
		);
		assert.equal(
			specStored.payload.display.embeddingModel,
			"spec-override-model",
		);
		assert.equal(callsSpec.length, 1, "spec.embedder was invoked");
		assert.equal(
			callsA.length,
			1,
			"spec.embedder takes precedence over resources.embedder",
		);
	} finally {
		client.close();
	}
});

test("fieldGoldenAxes skips gate.notApplicable === true from pass rate and mean score", () => {
	const item = { id: "g1", fields: { kind: "group", group: null } };
	const entries: StoredMatrixItemAnalysis[] = [
		{
			id: "g1",
			text: "Group 1",
			kind: "blind",
			target: item,
			present: 2,
			runs: 2,
			cells: [
				{
					runId: "r1",
					state: "present",
					item,
					golden: {
						kind: { score: 1, passed: true },
						group: { score: null, passed: true, notApplicable: true },
					},
				},
				{
					runId: "r2",
					state: "present",
					item,
					golden: {
						kind: { score: 0, passed: false },
						group: { score: null, passed: true, notApplicable: true },
					},
				},
			],
		},
		{
			id: "z1",
			text: "Zone 1",
			kind: "blind",
			target: { id: "z1", fields: { kind: "zone", group: "Group 1" } },
			present: 2,
			runs: 2,
			cells: [
				{
					runId: "r1",
					state: "present",
					golden: {
						kind: { score: 1, passed: true },
						group: { score: 0.2, passed: false },
					},
				},
				{
					runId: "r2",
					state: "present",
					golden: {
						kind: { score: 1, passed: true },
						group: { score: null, passed: true, notApplicable: true },
					},
				},
			],
		},
	];
	const axes = fieldGoldenAxes(entries, ["kind", "group"]);
	assert.deepEqual(axes.get("kind"), {
		goldenPassRate: 0.75,
		goldenMeanScore: 0.75,
	});
	// 3 gates are notApplicable: true -> only 1 applicable gate (0.2, passed: false)
	assert.deepEqual(axes.get("group"), {
		goldenPassRate: 0,
		goldenMeanScore: 0.2,
	});
	// 0 applicable gates -> both null
	const allNa = fieldGoldenAxes([entries[0]], ["group"]);
	assert.deepEqual(allNa.get("group"), {
		goldenPassRate: null,
		goldenMeanScore: null,
	});
});

test("C5: withCanonicalFlakyCounts & deriveMatrixEntityStates enforce 1 entity = 1 state, never classify partial/zero presence as stable, and keep gap >= 0", () => {
	const baseReport: StabilityReport = {
		passAt1: 0.5,
		passAtM: 0,
		gap: 0.5,
		itemsTotal: 3,
		stableCount: 0,
		flakyCount: 3,
		neverCount: 0,
		flaky: [],
		meanPairwiseSimilarity: 0.5,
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
	};
	const targetA = {
		id: "a",
		fields: { kind: "zone", name: "Alpha", group: "G1", floor: "1" },
	};
	const targetB = {
		id: "b",
		fields: { kind: "zone", name: "Beta", group: "G2", floor: "2" },
	};
	const targetNever = {
		id: "c",
		fields: { kind: "zone", name: "Gamma", group: "G3", floor: "3" },
	};
	const entries: StoredMatrixItemAnalysis[] = [
		// Present in all result-bearing runs (r3 is no-result) -> canonical stable
		{
			id: "a",
			text: "Alpha",
			kind: "flaky",
			target: targetA,
			present: 2,
			runs: 3,
			cells: [
				{ runId: "r1", state: "present", item: targetA },
				{ runId: "r2", state: "present", item: targetA },
				{ runId: "r3", state: "no-result" },
			],
		},
		// 4 fields all partial (1/3) due to empty absent runs -> MUST stay 1 entity (not 4x explosion!)
		{
			id: "b",
			text: "Beta",
			kind: "flaky",
			target: targetB,
			present: 1,
			runs: 3,
			cells: [
				{ runId: "r1", state: "present", item: targetB },
				{ runId: "r2", state: "absent" },
				{ runId: "r3", state: "absent" },
			],
		},
		// Zero presence in completed runs -> state: "never", NEVER "stable"!
		{
			id: "c",
			text: "Gamma",
			kind: "flaky",
			target: targetNever,
			present: 0,
			runs: 3,
			cells: [
				{ runId: "r1", state: "absent" },
				{ runId: "r2", state: "absent" },
				{ runId: "r3", state: "absent" },
			],
		},
	];
	const fieldsPresence = {
		a: {
			kind: { fraction: 2 / 3, majority: "zone" },
			name: { fraction: 2 / 3, majority: "Alpha" },
			group: { fraction: 2 / 3, majority: "G1" },
			floor: { fraction: 2 / 3, majority: "1" },
		},
		b: {
			kind: { fraction: 1 / 3, majority: "zone" },
			name: { fraction: 1 / 3, majority: "Beta" },
			group: { fraction: 1 / 3, majority: "G2" },
			floor: { fraction: 1 / 3, majority: "2" },
		},
	};
	const classified = classifyMatrixEntityStates(entries, fieldsPresence);
	assert.deepEqual(
		classified.map((s) => [s.entry.id, s.state]),
		[
			["a", "stable"],
			["b", "flaky"],
			["c", "never"],
		],
	);
	const byItemStates = deriveMatrixEntityStates(entries, fieldsPresence);
	assert.deepEqual(
		byItemStates.map((s) => [s.entry.id, s.state]),
		[
			["a", "stable"],
			["b", "flaky"],
		],
	);
	// Canonical issues for absent multi-field entity b also stay 1 issue, not 4!
	const issues = canonicalIssueAnalysis(entries, fieldsPresence);
	assert.equal(issues.filter((i) => i.id === "b").length, 1);

	const updated = withCanonicalFlakyCounts(baseReport, entries, fieldsPresence);
	assert.equal(updated.itemsTotal, 3);
	assert.equal(updated.stableCount, 1);
	assert.equal(updated.flakyCount, 1);
	assert.equal(updated.neverCount, 1);
	assert.ok(Math.abs(updated.passAtM - 1 / 3) < 1e-12);
	assert.ok(Math.abs(updated.passAt1 - (1 + 1 / 3 + 0) / 3) < 1e-12);
	assert.ok(updated.gap >= 0, `expected non-negative gap, got ${updated.gap}`);

	// Custom-match probe (no fieldsPresence, empty absent runs -> no nearest/problemField):
	// partial presence (1/3) MUST still classify as flaky, NEVER stable!
	const customPartial: StoredMatrixItemAnalysis = {
		id: "custom-1",
		text: "Custom",
		kind: "flaky",
		target: { id: "custom-1", fields: { name: "Custom" } },
		present: 1,
		runs: 3,
		cells: [
			{
				runId: "r1",
				state: "present",
				item: { id: "custom-1", fields: { name: "Custom" } },
			},
			{ runId: "r2", state: "absent" },
			{ runId: "r3", state: "absent" },
		],
	};
	const customStates = deriveMatrixEntityStates([customPartial], undefined);
	assert.equal(customStates[0]?.state, "flaky");
	assert.equal(canonicalIssueAnalysis([customPartial], undefined).length, 1);
});

test("C4, C5, C6 & H3: buildReportPayload 1-to-1 golden parity, duplicate-id disambiguation, intraRunSplits, binding.adapt, and select+stableStringify in computeFieldsPresence", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		const { exactMatcher } = await import("@aqven/matching");
		const { deriveFromCompare } = await import("./stability");
		// Two golden items sharing display identity "pool" (in different groups) +
		// broad custom match + intra-run split in run-1 (2 items landing in one cluster).
		const probe: ProbeDefinition = {
			id: "probe",
			version: 1,
			sourceHash: "probe-source-v1",
			golden: {
				set: "gold",
				adapt: (payload) => payload as Record<string, unknown>,
			},
			stability: {
				items: (r) => (r as { items: Array<Record<string, unknown>> }).items,
				identity: "name",
				fields: {
					name: "normalized",
					group: "exact",
					meta: {
						select: (f: Record<string, unknown>) =>
							(f.nested as { tag: Record<string, unknown> })?.tag,
						matcher: exactMatcher(),
					},
				},
			},
		};
		// Verify binding.adapt participates in stabilityFingerprintBase!
		const fpBase1 = stabilityFingerprintBase({
			definition: probe,
			probeHash: "h1",
			spec: probe.stability,
			golden: { items: [], fingerprint: "g" },
		});
		const fpBase2 = stabilityFingerprintBase({
			definition: {
				...probe,
				golden: {
					set: "gold",
					adapt: (payload) => ({
						...(payload as Record<string, unknown>),
						extra: 1,
					}),
				},
			},
			probeHash: "h1",
			spec: probe.stability,
			golden: { items: [], fingerprint: "g" },
		});
		assert.notEqual(
			(fpBase1.stability as { goldenAdapter?: unknown }).goldenAdapter,
			(fpBase2.stability as { goldenAdapter?: unknown }).goldenAdapter,
		);

		const g1 = {
			id: "pool",
			text: "Pool",
			fields: { name: "Pool", group: "Indoor", nested: { tag: { k: 1 } } },
			source: "golden",
		};
		const g2 = {
			id: "pool",
			text: "Pool",
			fields: { name: "Pool", group: "Outdoor", nested: { tag: { k: 2 } } },
			source: "golden",
		};
		const outcomes = [
			{
				runId: "run-1",
				status: "done",
				result: {
					items: [
						{ name: "Pool", group: "Indoor", nested: { tag: { k: 1 } } },
						{ name: " pool ", group: "Indoor", nested: { tag: { k: 1 } } }, // intra-run split!
					],
				},
			},
			{
				runId: "run-2",
				status: "done",
				result: {
					items: [
						{ name: "Pool", group: "Indoor", nested: { tag: { k: 1 } } },
						{ name: "Pool", group: "Outdoor", nested: { tag: { k: 2 } } },
					],
				},
			},
		];
		const input: MatrixInput = {
			runs: outcomes.map((o) => ({
				run_id: o.runId,
				probe_id: "probe",
				probe_hash: "h1",
				status: o.status,
				started_at: "2026-01-01T00:00:00.000Z",
				variant_json: null,
				resumed_from: null,
			})),
			outcomes,
			probeId: "probe",
			definition: probe,
			spec: probe.stability,
			golden: { items: [g1, g2], binding: { set: "gold" }, fingerprint: "g" },
			fingerprint: "fp",
			fingerprintInputs: {},
		};
		const payload = await buildReportPayload(input, context(client, probe));
		// Duplicate-id clusters ("pool" in Indoor vs "pool" in Outdoor) are disambiguated
		// and do not overwrite each other in fieldsPresence!
		const flakyEntries = payload.itemAnalysis.filter((e) => e.kind === "flaky");
		assert.equal(flakyEntries.length, 2);
		assert.deepEqual(
			flakyEntries.map((e) => e.id),
			["pool#1", "pool#2"],
		);
		assert.equal(payload.fieldsPresence?.["pool#1"]?.group?.fraction, 1);
		assert.equal(payload.fieldsPresence?.["pool#2"]?.group?.fraction, 0.5);
		// H3: select + stableStringify serialized `{ k: 1 }`, never "[object Object]"!
		assert.equal(payload.fieldsPresence?.["pool#1"]?.meta?.majority, '{"k":1}');

		// intraRunSplits detected run-1 contributing 2 items to cluster pool#1!
		assert.ok(payload.intraRunSplits);
		assert.equal(payload.intraRunSplits.length, 1);
		assert.deepEqual(payload.intraRunSplits[0], {
			entityId: "pool#1",
			text: "Pool",
			runsWithDuplicates: 1,
			totalRuns: 2,
			examples: [{ runId: "run-1", values: ["Pool", " pool "] }],
		});

		// C4: 1-to-1 golden matching parity in buildReportPayload (blind cells)
		const broadProbe: ProbeDefinition = {
			id: "broad",
			version: 1,
			golden: { set: "gold" },
			stability: {
				items: (r) => (r as { items: Array<Record<string, unknown>> }).items,
				identity: "name",
				match: (a, b) =>
					String(a.fields.name).startsWith("Building") &&
					String(b.fields.name).startsWith("Building"),
			},
		};
		const broadPayload = await buildReportPayload(
			{
				...input,
				probeId: "broad",
				definition: broadProbe,
				spec: broadProbe.stability,
				outcomes: [
					{
						runId: "run-1",
						status: "done",
						result: { items: [{ name: "Building" }] },
					},
					{
						runId: "run-2",
						status: "done",
						result: { items: [{ name: "Building" }] },
					},
				],
				golden: {
					items: [
						{
							id: "b1",
							text: "Building 1",
							fields: { name: "Building 1" },
							source: "golden",
						},
						{
							id: "b2",
							text: "Building 2",
							fields: { name: "Building 2" },
							source: "golden",
						},
					],
					binding: { set: "gold" },
					fingerprint: "gb",
				},
			},
			{
				client,
				probes: new Map([["broad", { definition: broadProbe }]]),
				config: {},
			},
		);
		const blindCellsRun1 = broadPayload.itemAnalysis
			.filter((e) => e.kind === "blind")
			.map((e) => e.cells[0]?.state);
		assert.deepEqual(
			blindCellsRun1,
			["present", "absent"],
			"1 broad run item must only satisfy 1 golden row in itemAnalysis cells",
		);
		assert.equal(broadPayload.goldenReport?.meanCoverage, 0.5);

		// Direct computeFieldsPresence call with same-id colliding entries preserves both.
		const derived = deriveFromCompare(probe.stability?.fields ?? {});
		const directPresence = computeFieldsPresence(
			flakyEntries.map((e) => ({ ...e, id: "same" })),
			derived,
		);
		assert.equal(directPresence["same#1"]?.group?.fraction, 1);
		assert.equal(directPresence["same#2"]?.group?.fraction, 0.5);
	} finally {
		client.close();
	}
});

test("RC5: runCompleted persists run_golden BEFORE matrix recompute and defers mid-batch matrix recompute when marked active", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		const probe: ProbeDefinition = {
			id: "rc5-probe",
			version: 1,
			golden: { set: "rc5-gold" },
			stability: {
				items: (r) => (r as { items: Array<Record<string, unknown>> }).items,
				identity: "name",
				fields: { name: "normalized", group: "exact" },
			},
		};
		await client.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('rc5-h', 'probe', 'rc5-probe', '1', '{}')",
			args: [],
		});
		await client.execute({
			sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('g-rc5', 'rc5-gold', 1, 'approved')",
			args: [],
		});
		await client.execute({
			sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('g-rc5', 'k1', ?)",
			args: [JSON.stringify({ name: "Alpha", group: "G1" })],
		});
		await client.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, matrix_id, resolved_policy_json)
			      VALUES ('r-rc5-1', 'rc5-h', 'rc5-probe', 'full', 'done', 'ds', 'ih', 'm-rc5', '{}')`,
			args: [],
		});
		await client.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES ('r-rc5-1', 'result', ?)",
			args: [JSON.stringify({ items: [{ name: "Alpha", group: "G1" }] })],
		});

		const ctx: LifecycleContext = {
			client,
			probes: new Map([["rc5-probe", { definition: probe }]]),
			config: {},
		};
		const registry = createLifecycleRegistry();

		// Batch active -> run_golden is persisted, matrix is NOT yet computed mid-batch.
		markMatrixBatchRunning("m-rc5");
		try {
			await registry.runCompleted(
				{ runId: "r-rc5-1", probeId: "rc5-probe", matrixId: "m-rc5" },
				ctx,
			);
			const midMatrix = await readStoredReportRow(client, {
				kind: "matrix",
				id: "m-rc5",
			});
			assert.equal(
				midMatrix,
				undefined,
				"mid-batch runCompleted must skip throwaway matrix recompute",
			);
			const runGolden = await readStoredReportRow(client, {
				kind: "run_golden",
				id: "r-rc5-1",
			});
			assert.ok(runGolden, "runCompleted still persists run_golden mid-batch");
		} finally {
			unmarkMatrixBatchRunning("m-rc5");
		}

		// Non-batch incremental runCompleted -> run_golden persists BEFORE matrix, so cell golden gates and goldenPassRate are populated immediately!
		for (const runId of ["r-rc5-single-1", "r-rc5-single-2"]) {
			await client.execute({
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, matrix_id, resolved_policy_json)
				      VALUES (?, 'rc5-h', 'rc5-probe', 'full', 'done', 'ds', 'ih', 'm-rc5-single', '{}')`,
				args: [runId],
			});
			await client.execute({
				sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
				args: [
					runId,
					JSON.stringify({ items: [{ name: "Alpha", group: "G1" }] }),
				],
			});
			await registry.runCompleted(
				{
					runId,
					probeId: "rc5-probe",
					matrixId: "m-rc5-single",
				},
				ctx,
			);
		}
		const singleMatrix = await readStabilityReport("m-rc5-single", ctx);
		assert.equal(singleMatrix.state, "fresh");
		if (singleMatrix.state === "fresh") {
			assert.equal(
				singleMatrix.stored.payload.itemAnalysis[0]?.cells[1]?.golden?.name
					?.passed,
				true,
				"second run cell must carry run_golden gate on immediate runCompleted recompute",
			);
			const nameAxis = singleMatrix.stored.payload.report.fieldStability?.find(
				(f) => f.field === "name",
			);
			assert.equal(
				nameAxis?.goldenPassRate,
				1,
				"matrix recompute must see the just-finished run's persisted run_golden gates",
			);
		}
	} finally {
		client.close();
	}
});

test("recomputeRunEvaluation refreshes checks and metrics from persisted result, clears stale rows, keeps status done, and hits embedding_cache at $0", async () => {
	const client = await createPlatformDb(":memory:");
	const embedCalls: string[][] = [];
	const config: AqvenConfig = {
		resources: { embedder: embedderWithModel("embed-eval-v1", embedCalls) },
	};
	try {
		await client.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h-eval-1', 'probe', 'probe.eval', '1', '{}')",
		);
		await client.execute(`
			INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json)
			VALUES ('eval-run-abc123', 'h-eval-1', 'probe.eval', 'full', 'done', 'missing-dataset.json', 'ih', '{}')
		`);
		await client.execute({
			sql: "INSERT INTO run_inputs (run_id, input_json) VALUES ('eval-run-abc123', ?)",
			args: [JSON.stringify({ expectedItems: ["alpha", "beta"] })],
		});
		await client.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES ('eval-run-abc123', 'result', ?)",
			args: [JSON.stringify({ items: ["alpha", "beta", "gamma"] })],
		});
		// Old obsolete check & metric that should be removed on recompute
		await client.execute(
			"INSERT INTO checks (check_id, run_id, name, status, details_json) VALUES ('old-c', 'eval-run-abc123', 'obsolete-check', 'passed', NULL)",
		);
		await client.execute(
			"INSERT INTO metrics (run_id, name, value_json) VALUES ('eval-run-abc123', 'obsoleteMetric', '1')",
		);

		let workflowInvoked = false;
		const probe: ProbeDefinition = {
			id: "probe.eval",
			version: 2,
			build: () => {
				workflowInvoked = true;
				throw new Error("workflow must never run during evaluate recompute");
			},
			evaluate: async ({ journal, runId, result, input, embedder }) => {
				const out = (result as { items: string[] }).items;
				const inp = (input as { expectedItems: string[] }).expectedItems;
				assert.ok(embedder, "embedder must be passed to ProbeEvaluateContext");
				const vectors = await embedder(["alpha", "beta"]);
				assert.equal(vectors.length, 2);
				// Intentionally record a failed check to verify historical done run status is NOT flipped to error
				await journal.addCheck(runId, "strict-cap", "failed", {
					count: out.length,
				});
				await journal.addCheck(runId, "covers-input", "passed", {
					expected: inp.length,
				});
				await journal.setMetric(runId, "itemCount", out.length);
				await journal.setMetric(runId, "inputRatio", out.length / inp.length);
			},
		};
		const probes = new Map([["probe.eval", { definition: probe }]]);

		// Prefix resolution works ("eval-run-abc")
		const first = await recomputeRunEvaluation("eval-run-abc", {
			client,
			probes,
			config,
		});
		assert.equal(workflowInvoked, false);
		assert.equal(first.runId, "eval-run-abc123");
		assert.equal(first.probeId, "probe.eval");
		assert.equal(first.checksCount, 2);
		assert.equal(first.metricsCount, 2);
		assert.equal(embedCalls.length, 1, "first recompute embeds uncached texts");

		// Second recompute hits SQLite embedding_cache at $0 (zero new embedder calls!)
		const second = await recomputeRunEvaluation("eval-run-abc123", {
			client,
			probes,
			config,
		});
		assert.equal(second.checksCount, 2);
		assert.equal(second.metricsCount, 2);
		assert.equal(
			embedCalls.length,
			1,
			"warm recompute must hit embedding_cache with 0 new embedder calls",
		);

		const runRow = (
			await client.execute(
				"SELECT status FROM runs WHERE run_id = 'eval-run-abc123'",
			)
		).rows[0];
		assert.equal(
			runRow?.status,
			"done",
			"historical run status stays done after evaluate recompute",
		);

		const checksRows = (
			await client.execute(
				"SELECT name, status FROM checks WHERE run_id = 'eval-run-abc123' ORDER BY name",
			)
		).rows;
		assert.deepEqual(
			checksRows.map((r) => ({
				name: String(r.name),
				status: String(r.status),
			})),
			[
				{ name: "covers-input", status: "passed" },
				{ name: "strict-cap", status: "failed" },
			],
		);

		const metricsRows = (
			await client.execute(
				"SELECT name, value_json FROM metrics WHERE run_id = 'eval-run-abc123' ORDER BY name",
			)
		).rows;
		assert.deepEqual(
			metricsRows.map((r) => ({
				name: String(r.name),
				value: JSON.parse(String(r.value_json)),
			})),
			[
				{ name: "inputRatio", value: 1.5 },
				{ name: "itemCount", value: 3 },
			],
		);
	} finally {
		client.close();
	}
});

test("recomputeStabilityReport refreshes evaluate metrics/checks on done runs with result artifacts and skips synthetic result-less runs", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedMatrix(client, { result: { ids: ["alpha", "beta"] } });
		// Add a third synthetic run in the same matrix without a result artifact
		await client.execute(`
			INSERT INTO runs (
				run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
				matrix_id, model_requested, resolved_policy_json
			) VALUES ('run-no-artifact', 'probe-hash-v1', 'probe', 'full', 'done', 'dataset', 'input', 'matrix-1', 'model-v1', '{}')
		`);

		const probe = definition({
			stability: {
				items: (result) =>
					((result as { ids?: string[] } | undefined)?.ids ?? []).map(
						(name) => ({ name }),
					),
			},
			evaluate: async ({ journal, runId, result }) => {
				const ids = (result as { ids: string[] }).ids;
				await journal.addCheck(runId, "non-empty", "passed");
				await journal.setMetric(runId, "emittedCount", ids.length);
			},
		});

		await recomputeStabilityReport("matrix-1", context(client, probe));

		const metricRows = (
			await client.execute(
				"SELECT run_id, name, value_json FROM metrics ORDER BY run_id",
			)
		).rows;
		assert.deepEqual(
			metricRows.map((r) => ({
				runId: String(r.run_id),
				name: String(r.name),
				value: JSON.parse(String(r.value_json)),
			})),
			[
				{ runId: "run-1", name: "emittedCount", value: 2 },
				{ runId: "run-2", name: "emittedCount", value: 2 },
			],
		);
	} finally {
		client.close();
	}
});

test("CLI aqven evaluate recompute (<run-id>, --probe, --all) and aqven run <id> --recompute refresh checks and metrics at $0", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "eval-cli-"));
	const dbUrl = `file:${path.join(dir, ".aqven", "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	try {
		await client.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h-cli', 'probe', 'probe.cli-eval', '1', '{}')",
		);
		await client.execute(`
			INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json, started_at)
			VALUES
				('cli-eval-run-1', 'h-cli', 'probe.cli-eval', 'smoke', 'done', 'ds.json', 'ih', '{}', '2026-12-05T08:00:00.000Z'),
				('cli-eval-run-2', 'h-cli', 'probe.cli-eval', 'smoke', 'done', 'ds.json', 'ih', '{}', '2026-12-05T08:01:00.000Z')
		`);
		// Only cli-eval-run-1 has a persisted result artifact; cli-eval-run-2 has none (skipped in batch mode)
		await client.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES ('cli-eval-run-1', 'result', ?)",
			args: [JSON.stringify({ values: [10, 20, 30] })],
		});
	} finally {
		client.close();
	}

	const probesDir = path.join(dir, "probes");
	const { mkdir, writeFile } = await import("node:fs/promises");
	await mkdir(path.join(probesDir, "cli-eval"), { recursive: true });
	await writeFile(
		path.join(probesDir, "cli-eval", "probe.ts"),
		`export const probe = {
			id: "probe.cli-eval",
			version: 1,
			build: () => { throw new Error("not run"); },
			evaluate: async ({ journal, runId, result }: { journal: { addCheck: (r: string, n: string, s: "passed") => Promise<void>; setMetric: (r: string, n: string, v: unknown) => Promise<void> }; runId: string; result: { values: number[] } }) => {
				await journal.addCheck(runId, "has-values", "passed");
				await journal.setMetric(runId, "totalSum", result.values.reduce((a, b) => a + b, 0));
			},
		};`,
	);

	const tsx = path.resolve("node_modules/tsx/dist/cli.mjs");
	const cli = path.resolve("packages/runtime/src/cli.ts");
	const env = {
		...process.env,
		PROBE_DIR: probesDir,
		PLATFORM_DB_URL: dbUrl,
	};

	// 1. aqven evaluate recompute --probe probe.cli-eval
	const batchOut = await execFileAsync(
		process.execPath,
		[
			tsx,
			"--conditions=@aqven/source",
			cli,
			"evaluate",
			"recompute",
			"--probe",
			"probe.cli-eval",
		],
		{ cwd: dir, env },
	);
	assert.match(
		batchOut.stdout,
		/recomputed 1 runs \(1 skipped without result artifact\)/,
	);

	// 2. aqven run cli-eval-run-1 --recompute --json (WITHOUT --golden!)
	const runRecomputeOut = await execFileAsync(
		process.execPath,
		[
			tsx,
			"--conditions=@aqven/source",
			cli,
			"run",
			"cli-eval-run-1",
			"--recompute",
			"--json",
		],
		{ cwd: dir, env },
	);
	const parsedRun = JSON.parse(runRecomputeOut.stdout) as {
		data: {
			metrics?: { items: Array<{ name: string; value: unknown }> };
			checks?: { items: Array<{ name: string; status: string }> };
		};
	};
	assert.deepEqual(parsedRun.data.metrics?.items, [
		{ name: "totalSum", value: 60 },
	]);
	assert.equal(parsedRun.data.checks?.items[0]?.name, "has-values");
	assert.equal(parsedRun.data.checks?.items[0]?.status, "passed");
});

test("recomputeRunEvaluation resolves definePipeline runs, clears check-gated error status when recovered truncations pass check.attempts, and reconciles pipeline_runs rollup at $0", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await client.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h-pipe-1', 'pipeline', 'pipe.eval', '1', '{}')",
		);
		await client.execute(`
			INSERT INTO pipeline_runs (
				pipeline_run_id, pipeline_hash, pipeline_id, kind, status, dataset_ref,
				mode, on_check_fail, concurrency, items_total, stats_json
			) VALUES (
				'pr-eval-1', 'h-pipe-1', 'pipe.eval', 'smoke', 'error', 'ds.json',
				'settle', 'block', 4, 1, '{"counts":{"done":0,"suspended":0,"error":1,"aborted":0,"running":0},"total":1,"costUsd":0.25}'
			)
		`);
		await client.execute(`
			INSERT INTO runs (
				run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
				pipeline_run_id, pipeline_id, item_key, resolved_policy_json,
				stats_json, error
			) VALUES (
				'pipe-item-run-1', 'h-pipe-1', 'pipe.eval', 'smoke', 'error', 'ds.json', 'ih-1',
				'pr-eval-1', 'pipe.eval', 'item-1', '{}',
				'{"attempts":{"total":2,"ok":2,"retried":0,"error":0,"runaway":1},"usage":{"inputTokens":100,"outputTokens":50,"cost":0.25}}',
				'checks failed: attempts'
			)
		`);
		await client.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES ('pipe-item-run-1', 'result', ?)",
			args: [JSON.stringify({ ok: true })],
		});
		await client.execute(`
			INSERT INTO steps (step_row_id, run_id, step_id, step_type, status)
			VALUES ('step-rec-1', 'pipe-item-run-1', 'collect[item-1]', 'agent', 'success')
		`);
		await client.execute(`
			INSERT INTO attempts (attempt_id, run_id, step_row_id, attempt_seq, status, finish_reason, usage_json)
			VALUES
				('att-len-1', 'pipe-item-run-1', 'step-rec-1', 1, 'ok', 'length', '{"inputTokens":50,"outputTokens":25,"raw":{"cost":0.1}}'),
				('att-ok-2', 'pipe-item-run-1', 'step-rec-1', 2, 'ok', 'stop', '{"inputTokens":50,"outputTokens":25,"raw":{"cost":0.15}}')
		`);

		const childProbe: ProbeDefinition = {
			id: "child.noop",
			version: 1,
			build: (() => ({})) as never,
		};
		const pipeline = definePipeline({
			id: "pipe.eval",
			version: 1,
			build: ({ chain }) => chain.andProbe(childProbe),
			evaluate: {
				checks: [check.attempts({ maxFailed: 0, maxRunaway: 0 })],
			},
		});

		const res = await recomputeRunEvaluation("pipe-item-run-1", {
			client,
			probes: new Map(),
			pipelines: new Map([["pipe.eval", { definition: pipeline }]]),
		});
		assert.equal(res.status, "done");
		assert.equal(res.checksCount, 1);

		const runRow = (
			await client.execute(
				"SELECT status, error, stats_json FROM runs WHERE run_id = 'pipe-item-run-1'",
			)
		).rows[0];
		assert.equal(runRow?.status, "done");
		assert.equal(runRow?.error, null);
		const stats = JSON.parse(String(runRow?.stats_json)) as {
			attempts: { runaway: number };
		};
		assert.equal(stats.attempts.runaway, 0);

		const prRow = (
			await client.execute(
				"SELECT status, stats_json FROM pipeline_runs WHERE pipeline_run_id = 'pr-eval-1'",
			)
		).rows[0];
		assert.equal(prRow?.status, "done");
		const prStats = JSON.parse(String(prRow?.stats_json)) as {
			counts: { done: number; error: number };
		};
		assert.equal(prStats.counts.done, 1);
		assert.equal(prStats.counts.error, 0);
	} finally {
		client.close();
	}
});
