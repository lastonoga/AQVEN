import assert from "node:assert/strict";
import { test } from "node:test";
import { contentHash } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import {
	by,
	embeddingMatcher,
	exactMatcher,
	features,
	stemExtractor,
} from "@aqven/matching";
import type { Client } from "@libsql/client";
import {
	type LifecycleContext,
	createLifecycleRegistry,
	ensureResultHashes,
	loadGoldenState,
} from "./lifecycle";
import {
	deriveRunGoldenComparison,
	deriveRunGoldenPartition,
	readRunGoldenReport,
} from "./run-golden";
import type { ProbeDefinition } from "./runtime";
import {
	type StabilityItem,
	type StabilitySpec,
	toStabilityItem,
} from "./stability";

const spec: StabilitySpec = {
	items: () => [],
	identity: "name",
	fields: { kind: "exact", name: "exact", group: "exact" },
	partition: { of: "zone", clusterBy: "group" },
};

const zone = (name: string, group: string) =>
	toStabilityItem({ kind: "zone", name, group }, spec, "run");

const derive = (
	runItems: ReturnType<typeof zone>[],
	goldenItems: ReturnType<typeof zone>[],
) =>
	deriveRunGoldenPartition({
		runId: "run-1",
		result: null,
		spec,
		runItems,
		goldenItems,
		match: (a, b) => a.id === b.id,
	});

test("partition: identical grouping gives ARI 1 with no changed entities", () => {
	const run = [zone("alpha", "g1"), zone("beta", "g1"), zone("gamma", "g2")];
	const golden = [zone("alpha", "g1"), zone("beta", "g1"), zone("gamma", "g2")];
	const dto = derive(run, golden);
	assert.ok(dto && dto.status === "ok");
	assert.equal(dto.ari, 1);
	assert.equal(dto.universeSize, 3);
	assert.equal(dto.runClusters, 2);
	assert.equal(dto.goldenClusters, 2);
	assert.equal(dto.minEntityJaccard, 1);
	assert.equal(dto.entities.filter((entity) => entity.jaccard < 1).length, 0);
	assert.deepEqual(dto.moved, []);
	assert.deepEqual(dto.missing, []);
});

test("partition: moved entity lowers ARI and reports both neighbor diffs", () => {
	const run = [zone("alpha", "g1"), zone("beta", "g2"), zone("gamma", "g2")];
	const golden = [zone("alpha", "g1"), zone("beta", "g1"), zone("gamma", "g2")];
	const dto = derive(run, golden);
	assert.ok(dto && dto.status === "ok");
	assert.ok(dto.ari < 1, `expected ARI < 1, got ${dto.ari}`);
	const beta = dto.entities.find((entity) => entity.entityId === "beta");
	assert.ok(beta);
	assert.equal(beta.jaccard, 0);
	assert.deepEqual(beta.goldenOnlyNeighbors, ["alpha"]);
	assert.deepEqual(beta.runOnlyNeighbors, ["gamma"]);
	// The headline answer: beta matched, but sits in another group — and the
	// DTO carries the object fields for the shared item render.
	assert.deepEqual(dto.moved, [
		{
			entityId: "beta",
			fields: { kind: "zone", name: "beta", group: "g2" },
			runCluster: "g2",
			goldenCluster: "g1",
		},
	]);
	assert.deepEqual(dto.missing, []);
	// Entities absent on one side become singletons on that side.
	const runExtra = [...run, zone("delta", "g1")];
	const dtoExtra = derive(runExtra, golden);
	assert.ok(dtoExtra && dtoExtra.status === "ok");
	assert.equal(dtoExtra.universeSize, 4);
	assert.ok(dtoExtra.ari < 1);
	// ...and are reported as missing on the golden side, with the run group.
	assert.deepEqual(dtoExtra.missing, [
		{
			entityId: "delta",
			fields: { kind: "zone", name: "delta", group: "g1" },
			missingIn: "golden",
			presentCluster: "g1",
		},
	]);
	const goldenExtra = derive(run, [...golden, zone("omega", "g3")]);
	assert.ok(goldenExtra && goldenExtra.status === "ok");
	assert.deepEqual(goldenExtra.missing, [
		{
			entityId: "omega",
			fields: { kind: "zone", name: "omega", group: "g3" },
			missingIn: "run",
			presentCluster: "g3",
		},
	]);
});

test("partition: same-name entities in different groups keep their own crisp resolution", () => {
	// Adversarial: two matcher-aligned entities share the display name
	// («Бассейн» in A and «Бассейн» in B) and BOTH need a many-to-one crisp
	// resolution on the run side. A resolution lookup by display entityId
	// would hand the first event's chosen group to the second entity.
	const run = [
		zone("Бассейн", "A"),
		zone("Бассейн", "A"),
		zone("Бассейн", "B"),
		zone("Бассейн", "B"),
	];
	const golden = [zone("Бассейн", "A"), zone("Бассейн", "B")];
	const dto = deriveRunGoldenPartition({
		runId: "run-1",
		result: null,
		spec,
		runItems: run,
		goldenItems: golden,
		match: (a, b) =>
			a.fields.name === b.fields.name && a.fields.group === b.fields.group,
		itemScore: (a, b) => (a.id === b.id ? 1 : 0),
	});
	assert.ok(dto && dto.status === "ok");
	// Each entity keeps its own group on both sides — nothing moved.
	assert.deepEqual(dto.moved, []);
	assert.deepEqual(dto.missing, []);
});

test("partition: disjoint identity spaces are a measurement_error, not ARI≈0", () => {
	// Fail-before: without the zero-overlap guard the scorer returns status ok
	// with a misleading ARI near 0 over the disjoint union.
	const run = [zone("alpha", "g1"), zone("beta", "g1")];
	const golden = [zone("omega", "g1"), zone("sigma", "g2")];
	const dto = derive(run, golden);
	assert.ok(dto && dto.status === "measurement_error");
	assert.match(dto.message, /never match under the configured matcher/);
});

test("partition: matcher alignment ignores raw identity ids across run and golden", () => {
	const renamedSpec: StabilitySpec = {
		items: () => [],
		identity: "id",
		fields: {
			kind: "exact",
			id: "exact",
			name: "normalized",
			group: "normalized",
		},
		partition: { of: "zone", clusterBy: "group" },
	};
	const renamed = (id: string, name: string, group: string) =>
		toStabilityItem({ kind: "zone", id, name, group }, renamedSpec, "run");
	const dto = deriveRunGoldenPartition({
		runId: "run-1",
		result: null,
		spec: renamedSpec,
		runItems: [renamed("run-a", "Alpha", "g1"), renamed("run-b", "Beta", "g1")],
		goldenItems: [
			renamed("golden-a", " alpha ", "g1"),
			renamed("golden-b", "Beta", "g1"),
		],
		match: (a, b) =>
			String(a.fields.name).trim().toLowerCase() ===
			String(b.fields.name).trim().toLowerCase(),
	});
	assert.ok(dto && dto.status === "ok");
	assert.equal(dto.ari, 1);
	assert.equal(dto.f1, 1);
	assert.equal(dto.universeSize, 2);
});

test("partition: many items from one side inside one matcher cluster is a measurement_error", () => {
	const run = [zone("alpha", "g1"), zone("alpha", "g1"), zone("beta", "g1")];
	const golden = [zone("alpha", "g1"), zone("beta", "g1")];
	const dto = derive(run, golden);
	assert.ok(dto && dto.status === "measurement_error");
	assert.ok(dto.errors.some((error) => error.code === "duplicate_assignment"));
});

test("partition: custom extract cannot derive a golden side", () => {
	const customSpec: StabilitySpec = {
		items: () => [],
		fields: { kind: "exact" },
		partition: {
			extract: () => ({ universe: [], assignments: new Map() }),
		},
	};
	const dto = deriveRunGoldenPartition({
		runId: "run-1",
		result: null,
		spec: customSpec,
		runItems: [],
		goldenItems: [],
	});
	assert.ok(dto && dto.status === "not_applicable");
	assert.equal(dto.reason, "custom_extract");
});

test("partition: absent from the spec means no DTO at all", () => {
	const noPartition: StabilitySpec = {
		items: () => [],
		fields: { name: "exact" },
	};
	const dto = deriveRunGoldenPartition({
		runId: "run-1",
		result: null,
		spec: noPartition,
		runItems: [],
		goldenItems: [],
	});
	assert.equal(dto, null);
});

// ---------- persisted run-golden report (get-or-persist, owner 2026-11-24) ----------

function spyEmbedder(model: string, calls: string[][]) {
	return Object.assign(
		async (texts: string[]): Promise<number[][]> => {
			calls.push(texts);
			return texts.map((text) => [text.length, text.startsWith("a") ? 1 : 0]);
		},
		{ model },
	);
}

const PERSIST_SPEC: StabilitySpec = {
	items: (result) =>
		(result as { names: string[] }).names.map((name) => ({ name })),
	identity: "name",
	fields: { name: { type: "embedding", threshold: 0.8 } },
};

function persistProbe(): ProbeDefinition {
	return {
		id: "probe.golden",
		version: 1,
		sourceHash: "probe-golden-source-v1",
		golden: { set: "gold" },
		stability: PERSIST_SPEC,
	};
}

async function seedRunGolden(
	client: Client,
	options: { result?: unknown; goldenNames?: string[] } = {},
): Promise<void> {
	await client.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-golden', 'probe', 'probe.golden', '1', '{}')",
	});
	await client.execute({
		sql: `INSERT INTO runs (
			run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			model_requested, resolved_policy_json
		) VALUES ('run-g1', 'hash-golden', 'probe.golden', 'full', 'done', 'dataset', 'input', 'model-v1', '{}')`,
	});
	await client.execute({
		sql: "INSERT INTO artifacts (run_id, name, json) VALUES ('run-g1', 'result', ?)",
		args: [JSON.stringify(options.result ?? { names: ["alpha"] })],
	});
	await client.execute({
		sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('golden-v1', 'gold', 1, 'approved')",
	});
	for (const [index, name] of (options.goldenNames ?? ["alpha"]).entries()) {
		await client.execute({
			sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-v1', ?, ?)",
			args: [`item-${index}`, JSON.stringify({ name })],
		});
	}
}

function persistContext(
	client: Client,
	probe: ProbeDefinition = persistProbe(),
): LifecycleContext {
	return {
		client,
		probes: new Map([["probe.golden", { definition: probe }]]),
		config: {},
	};
}

test("persist: runOnly bypasses golden-matched items and clusters only the remaining run items", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedRunGolden(client, {
			result: { names: ["alpha", "gamma", "gamma"] },
			goldenNames: ["alpha"],
		});
		const seenSources: Array<[string | undefined, string | undefined]> = [];
		const base = persistProbe();
		const probe: ProbeDefinition = {
			...base,
			stability: {
				items: base.stability?.items ?? (() => []),
				identity: "name",
				match: (a, b) => {
					seenSources.push([a.source, b.source]);
					return a.fields.name === b.fields.name;
				},
			},
		};
		const derived = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: new Map([["probe.golden", { definition: probe }]]),
		});
		assert.equal(derived.status, "ok");
		if (derived.status === "ok") {
			assert.deepEqual(derived.comparison.runOnly, [
				{ text: "gamma", count: 2, nearestOf: [] },
			]);
			assert.deepEqual(derived.comparison.totals, {
				golden: 1,
				matched: 1,
				missing: 0,
				runItems: 3,
				runOnlyClusters: 1,
				runOnlyLinked: 0,
				precision: 0.5,
				f1: 2 / 3,
				unlinkedRunOnly: 1,
			});
		}
		assert.ok(
			seenSources.some(([a, b]) => a === "golden" && b === "run"),
			"the custom matcher receives the original Golden/run source tags",
		);
		assert.ok(
			seenSources.some(([a, b]) => a === "run" && b === "run"),
			"only the bypassed run-only remainder is clustered run-vs-run",
		);
	} finally {
		client.close();
	}
});

test("persist: the second derive reads the stored report without any embedder call", async () => {
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	try {
		await seedRunGolden(client);
		const ctx = persistContext(client);
		const embedder = spyEmbedder("embed-v1", calls);
		const first = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: ctx.probes,
			embedder,
		});
		assert.equal(first.status, "ok");
		assert.equal(first.reportState, "fresh");
		assert.equal(calls.length, 1, "live derive prepares the matcher once");

		const second = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: ctx.probes,
			embedder,
		});
		assert.equal(second.status, "ok");
		assert.equal(second.reportState, "fresh");
		assert.equal(
			calls.length,
			1,
			"a fresh persisted report must be served without recompute or embedder calls",
		);
		if (first.status === "ok") {
			assert.deepEqual(
				JSON.parse(JSON.stringify(second.comparison)),
				JSON.parse(JSON.stringify(first.comparison)),
				"persisted DTO is identical to the live-derived DTO",
			);
		}

		const report = await readRunGoldenReport({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: ctx.probes,
			embedder,
		});
		assert.equal(report.state, "fresh");
		assert.equal(calls.length, 1, "reads never call the embedder");
	} finally {
		client.close();
	}
});

test("persist: golden change makes the stored report stale and derive recomputes it", async () => {
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	try {
		await seedRunGolden(client);
		const ctx = persistContext(client);
		const embedder = spyEmbedder("embed-v1", calls);
		const derive = () =>
			deriveRunGoldenComparison({
				client,
				runId: "run-g1",
				probeId: "probe.golden",
				probes: ctx.probes,
				embedder,
			});
		const first = await derive();
		assert.equal(first.status, "ok");
		assert.equal(calls.length, 1);

		await client.execute(
			"INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('golden-v2', 'gold', 2, 'approved')",
		);
		await client.execute(
			"INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-v2', 'item-0', '{\"name\":\"alpha\"}'), ('golden-v2', 'item-1', '{\"name\":\"beta\"}')",
		);

		const stale = await readRunGoldenReport({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: ctx.probes,
			embedder,
		});
		assert.equal(
			stale.state,
			"stale",
			"a golden content change must invalidate the stored run report",
		);
		if (stale.state === "stale") {
			assert.equal(
				stale.comparison.totals.golden,
				1,
				"the stale read shows the last saved comparison, not a live one",
			);
		}
		assert.equal(calls.length, 1, "reads never recompute");

		const recomputed = await derive();
		assert.equal(recomputed.status, "ok");
		assert.equal(recomputed.reportState, "fresh");
		if (recomputed.status === "ok") {
			assert.equal(recomputed.comparison.totals.golden, 2);
		}
		assert.ok(
			calls.length > 1,
			"a stale report is recomputed and overwritten on derive",
		);
		const after = await readRunGoldenReport({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: ctx.probes,
			embedder,
		});
		assert.equal(after.state, "fresh");
	} finally {
		client.close();
	}
});

test("perf invariant (@669/@676): result_hash persisted at write; the light read uses it, never the blob", async () => {
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	try {
		await seedRunGolden(client); // legacy raw-SQL artifact: result_hash NULL
		const probe = persistProbe();
		const ctx = persistContext(client, probe);
		const embedder = spyEmbedder("embed-v1", calls);

		// Hook guard backfills the legacy artifact's hash; it must equal the
		// contentHash of the stored json (byte-identical to the read formula).
		await ensureResultHashes(client, ["run-g1"]);
		const stored = (
			await client.execute(
				"SELECT json, result_hash FROM artifacts WHERE run_id='run-g1' AND name='result'",
			)
		).rows[0];
		assert.ok(stored.result_hash, "result_hash must be persisted, not NULL");
		assert.equal(stored.result_hash, contentHash(String(stored.json)));

		// Write-time path: Journal.addArtifact hashes on insert.
		await client.execute(
			"INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json) VALUES ('run-g2','hash-golden','probe.golden','full','done','dataset','input','{}')",
		);
		await new Journal(client).addArtifact("run-g2", "result", {
			names: ["alpha"],
		});
		const row2 = (
			await client.execute(
				"SELECT json, result_hash FROM artifacts WHERE run_id='run-g2' AND name='result'",
			)
		).rows[0];
		assert.equal(
			row2.result_hash,
			contentHash(String(row2.json)),
			"addArtifact persists contentHash at write time",
		);

		// Light read (preloaded golden + persisted hash) == full derive fingerprint.
		const derived = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: ctx.probes,
			embedder,
		});
		assert.equal(derived.status, "ok");
		const golden = await loadGoldenState(client, probe, probe.stability);
		const light = await readRunGoldenReport(
			{
				client,
				runId: "run-g1",
				probeId: "probe.golden",
				probes: ctx.probes,
				embedder,
			},
			{ golden },
		);
		assert.equal(light.state, "fresh");
		assert.ok(light.state === "fresh" || light.state === "stale");
		const fp0 = light.currentFingerprint;
		if (derived.status === "ok") {
			assert.equal(
				fp0,
				derived.fingerprint,
				"light fingerprint byte-identical to full derive",
			);
		}

		// Adversarial: edit the blob WITHOUT touching result_hash. The light read
		// must keep the ORIGINAL fingerprint (it reads the persisted hash, not the
		// blob). A read that re-hashed the blob would flip to stale here.
		await client.execute(
			"UPDATE artifacts SET json = '{\"names\":[\"MUTATED\"]}' WHERE run_id='run-g1' AND name='result'",
		);
		const after = await readRunGoldenReport(
			{
				client,
				runId: "run-g1",
				probeId: "probe.golden",
				probes: ctx.probes,
				embedder,
			},
			{ golden },
		);
		assert.ok(after.state === "fresh" || after.state === "stale");
		assert.equal(
			after.currentFingerprint,
			fp0,
			"light read ignores the blob edit (uses persisted result_hash)",
		);
		assert.equal(
			after.state,
			"fresh",
			"persisted hash keeps the report fresh despite the blob edit",
		);
	} finally {
		client.close();
	}
});

test("persist: spec change invalidates; failed recompute falls back to the stale stored report", async () => {
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	try {
		await seedRunGolden(client);
		const probe = persistProbe();
		const ctx = persistContext(client, probe);
		const embedder = spyEmbedder("embed-v1", calls);
		const first = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: ctx.probes,
			embedder,
		});
		assert.equal(first.status, "ok");

		probe.stability = {
			...PERSIST_SPEC,
			fields: { name: { type: "embedding", threshold: 0.95 } },
		};
		const stale = await readRunGoldenReport({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: ctx.probes,
			embedder,
		});
		assert.equal(stale.state, "stale", "a spec edit must invalidate");

		// The recompute now fails (embedding declared, no embedder configured):
		// the caller gets the last saved comparison, honestly marked stale.
		const fallback = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: ctx.probes,
		});
		assert.equal(fallback.status, "ok");
		assert.equal(fallback.reportState, "stale");
		if (fallback.status === "ok" && first.status === "ok") {
			assert.deepEqual(
				JSON.parse(JSON.stringify(fallback.comparison)),
				JSON.parse(JSON.stringify(first.comparison)),
			);
		}
	} finally {
		client.close();
	}
});

test("lifecycle: runCompleted persists the run report; golden change invalidates it derivatively", async () => {
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	try {
		await seedRunGolden(client);
		const ctx = persistContext(client);
		const embedder = spyEmbedder("embed-v1", calls);
		const config = { resources: { embedder } };
		await createLifecycleRegistry().runCompleted(
			{ runId: "run-g1", probeId: "probe.golden" },
			{ ...ctx, config },
		);
		assert.equal(calls.length, 1, "runCompleted computes and persists once");
		const stored = await readRunGoldenReport({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: ctx.probes,
			embedder,
		});
		assert.equal(stored.state, "fresh");

		await client.execute(
			"INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('golden-v2', 'gold', 2, 'approved')",
		);
		await client.execute(
			"INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-v2', 'item-0', '{\"name\":\"alpha\"}')",
		);
		const stale = await readRunGoldenReport({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: ctx.probes,
			embedder,
		});
		assert.equal(
			stale.state,
			"stale",
			"goldenChanged invalidation is fingerprint-derived (same mechanism as matrix)",
		);
	} finally {
		client.close();
	}
});

test("persist: a stored partition DTO of an older shape is recomputed, never served", async () => {
	// Adversarial (owner 2026-11-24): the persisted DTO schema gained
	// moved/missing; a report stored by the older code matches the fingerprint
	// but is unreadable for the new UI — it must be recomputed, not served.
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	try {
		const partitionSpec: StabilitySpec = {
			items: (result) =>
				(result as { names: string[] }).names.map((name) => ({
					kind: "entity",
					name,
				})),
			identity: "name",
			fields: { kind: "exact", name: { type: "embedding", threshold: 0.8 } },
			partition: { of: "entity", clusterBy: "name" },
		};
		await seedRunGolden(client, { goldenNames: [] });
		for (const name of ["alpha"]) {
			await client.execute({
				sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-v1', ?, ?)",
				args: [`item-${name}`, JSON.stringify({ kind: "entity", name })],
			});
		}
		const probe: ProbeDefinition = {
			id: "probe.golden",
			version: 1,
			sourceHash: "probe-golden-source-v1",
			golden: {
				set: "gold",
				stabilityItemAdapter: (payload) => payload as Record<string, unknown>,
			},
			stability: partitionSpec,
		};
		const ctx = persistContext(client, probe);
		const embedder = spyEmbedder("embed-v1", calls);
		const derive = () =>
			deriveRunGoldenComparison({
				client,
				runId: "run-g1",
				probeId: "probe.golden",
				probes: ctx.probes,
				embedder,
			});
		const first = await derive();
		assert.equal(first.status, "ok");
		if (first.status === "ok") {
			assert.equal(first.comparison.partition?.status, "ok");
		}
		assert.equal(calls.length, 1);

		// Rewrite the stored report with the pre-moved/missing shape.
		const stored = await client.execute(
			"SELECT report_json FROM stability_reports WHERE scope_id = 'run-g1' AND report_kind = 'run_golden'",
		);
		const oldShape = JSON.parse(String(stored.rows[0]?.report_json)) as {
			partition?: Record<string, unknown>;
		};
		if (oldShape.partition) {
			const {
				moved: _moved,
				missing: _missing,
				...restPartition
			} = oldShape.partition;
			oldShape.partition = restPartition;
		}
		await client.execute({
			sql: "UPDATE stability_reports SET report_json = ? WHERE scope_id = 'run-g1' AND report_kind = 'run_golden'",
			args: [JSON.stringify(oldShape)],
		});

		const second = await derive();
		assert.equal(second.status, "ok");
		if (second.status === "ok") {
			assert.equal(second.comparison.partition?.status, "ok");
			if (second.comparison.partition?.status === "ok") {
				assert.ok(
					Array.isArray(second.comparison.partition.moved),
					"the recomputed DTO carries moved",
				);
				assert.ok(
					Array.isArray(second.comparison.partition.missing),
					"the recomputed DTO carries missing",
				);
			}
		}
		// The recompute is proven by the PERSISTED shape being upgraded, not by
		// embedder spend: with the write-through vector cache (owner WRITE-perf)
		// the recompute reuses cached embeddings and makes zero embedder calls.
		// Serving the stale unreadable shape would leave moved/missing absent.
		const storedAfter = await client.execute(
			"SELECT report_json FROM stability_reports WHERE scope_id = 'run-g1' AND report_kind = 'run_golden'",
		);
		const afterShape = JSON.parse(String(storedAfter.rows[0]?.report_json)) as {
			partition?: { moved?: unknown; missing?: unknown };
		};
		assert.ok(
			Array.isArray(afterShape.partition?.moved) &&
				Array.isArray(afterShape.partition?.missing),
			"an unreadable stored shape triggers a deterministic recompute (persisted DTO upgraded)",
		);
	} finally {
		client.close();
	}
});

test("factory embedding: run-golden uses the probe embedder override before project config", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedRunGolden(client);
		const probeCalls: string[][] = [];
		const projectCalls: string[][] = [];
		const probeEmbedder = spyEmbedder("probe-override", probeCalls);
		const projectEmbedder = Object.assign(
			async (texts: string[]): Promise<number[][]> => {
				projectCalls.push(texts);
				return texts.map(() => [0, 1]);
			},
			{ model: "project-config" },
		);
		const base = persistProbe();
		const probe: ProbeDefinition = {
			...base,
			stability: {
				...PERSIST_SPEC,
				fields: { name: { matcher: embeddingMatcher<string>() } },
				embedder: probeEmbedder,
			},
		};
		const derived = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: new Map([["probe.golden", { definition: probe }]]),
			embedder: projectEmbedder,
		});
		assert.equal(derived.status, "ok");
		if (derived.status === "ok") {
			assert.equal(derived.comparison.embeddingModel, "probe-override");
			assert.equal(derived.comparison.totals.matched, 1);
			assert.deepEqual(derived.comparison.fields, [
				{
					field: "name",
					type: "embedding",
					threshold: 0.85,
					rule: "embedding ≥ 0.85",
					method: "cosineKernel (cosine); model probe-override",
					passed: 1,
					missing: 0,
					applicable: 1,
					missingGoldenIds: [],
				},
			]);
		}
		assert.deepEqual(probeCalls, [["alpha"]]);
		assert.deepEqual(projectCalls, []);
	} finally {
		client.close();
	}
});

test("bipartite 1-to-1 matching prevents duplicate golden items from matching the same run item", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedRunGolden(client, {
			result: { names: ["alpha"] },
			goldenNames: ["alpha", "alpha"],
		});
		const base = persistProbe();
		const probe: ProbeDefinition = {
			...base,
			stability: {
				items: base.stability?.items ?? (() => []),
				identity: "name",
				fields: { name: "exact" },
			},
		};
		const derived = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: new Map([["probe.golden", { definition: probe }]]),
		});
		assert.equal(derived.status, "ok");
		if (derived.status !== "ok") return;
		assert.equal(derived.comparison.totals.golden, 2);
		assert.equal(derived.comparison.totals.matched, 1);
		assert.equal(derived.comparison.totals.missing, 1);
		assert.equal(derived.comparison.rows[0]?.matched, true);
		assert.equal(derived.comparison.rows[1]?.matched, false);
	} finally {
		client.close();
	}
});

test("fields[] excludes notApplicable rows from passed and applicable counts and handles empty runs", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		const goldenItems = [
			...Array.from({ length: 8 }, (_, idx) => ({
				id: `na-${idx}`,
				name: `Item NA ${idx}`,
				group: null,
			})),
			{ id: "fail-1", name: "Item Fail 1", group: "Expected A" },
			{ id: "fail-2", name: "Item Fail 2", group: "Expected B" },
		];
		await seedRunGolden(client, {
			result: {
				items: [
					...Array.from({ length: 8 }, (_, idx) => ({
						id: `na-${idx}`,
						name: `Item NA ${idx}`,
						group: null,
					})),
					{ id: "fail-1", name: "Item Fail 1", group: "Wrong A" },
					{ id: "fail-2", name: "Item Fail 2", group: "Wrong B" },
				],
			},
			goldenNames: [],
		});
		for (const [idx, row] of goldenItems.entries()) {
			await client.execute({
				sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-v1', ?, ?)",
				args: [`custom-${idx}`, JSON.stringify(row)],
			});
		}
		const probe: ProbeDefinition = {
			...persistProbe(),
			golden: {
				set: "gold",
				stabilityItemAdapter: (payload) => payload as Record<string, unknown>,
			},
			stability: {
				items: (result) =>
					(result as { items: Array<Record<string, unknown>> }).items,
				identity: "id",
				fields: {
					id: "exact",
					name: "exact",
					group: exactMatcher<string | null>({ nullish: "skip" }),
				},
			},
		};
		const derived = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: new Map([["probe.golden", { definition: probe }]]),
		});
		assert.equal(derived.status, "ok");
		if (derived.status !== "ok") return;
		const groupField = derived.comparison.fields.find(
			(f) => f.field === "group",
		);
		assert.ok(groupField);
		assert.equal(groupField.passed, 0);
		assert.equal(groupField.missing, 2);
		assert.equal(groupField.applicable, 2);
		assert.equal(groupField.missingGoldenIds.length, 2);

		// Empty run items: null golden fields under nullish: "skip" stay non-applicable.
		const emptyJson = JSON.stringify({ items: [] });
		await client.execute({
			sql: "UPDATE artifacts SET json = ?, result_hash = ? WHERE run_id = 'run-g1' AND name = 'result'",
			args: [emptyJson, contentHash(emptyJson)],
		});
		const emptyDerived = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: new Map([["probe.golden", { definition: probe }]]),
		});
		assert.equal(emptyDerived.status, "ok");
		if (emptyDerived.status !== "ok") return;
		const emptyGroup = emptyDerived.comparison.fields.find(
			(f) => f.field === "group",
		);
		assert.ok(emptyGroup);
		assert.equal(emptyGroup.passed, 0);
		assert.equal(emptyGroup.missing, 2);
		assert.equal(emptyGroup.applicable, 2);
	} finally {
		client.close();
	}
});

test("partition: empty runItems vs non-empty goldenItems is not_applicable (no_run_entities)", () => {
	const dto = derive([], [zone("alpha", "g1"), zone("beta", "g1")]);
	assert.ok(dto && dto.status === "not_applicable");
	assert.equal(dto.reason, "no_run_entities");
	assert.equal(dto.clusterBy, "group");
});

test("C7: run-golden threads config.embeddingThreshold, catches deferred factory matchers, and supports kernel='embedding'", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedRunGolden(client, {
			result: { names: ["alpha-variant"] },
			goldenNames: ["alpha"],
		});
		// Deferred factory matcher inside composite features without an embedder
		// must return status: "no_embedder" cleanly instead of throwing!
		const deferredProbe: ProbeDefinition = {
			...persistProbe(),
			stability: {
				items: (r) =>
					(r as { names: string[] }).names.map((name) => ({ name })),
				identity: "name",
				fields: {
					name: features({
						stem: by(stemExtractor(), embeddingMatcher()),
					}),
				},
			},
		};
		const noEmbed = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: new Map([["probe.golden", { definition: deferredProbe }]]),
		});
		assert.equal(noEmbed.status, "no_embedder");

		// Cosine between [1, 1] and [1, 0] is ~0.7071: fails default 0.85, passes 0.7!
		const borderlineEmbedder = Object.assign(
			async (texts: string[]): Promise<number[][]> =>
				texts.map((text) => (text === "alpha" ? [1, 0] : [1, 1])),
			{ model: "borderline-embed" },
		);
		const unexplicitProbe: ProbeDefinition = {
			...persistProbe(),
			stability: {
				items: (r) =>
					(r as { names: string[] }).names.map((name) => ({ name })),
				identity: "name",
				fields: { name: "embedding" },
			},
		};
		const relaxedConfig = {
			resources: { embedder: borderlineEmbedder },
			config: { embeddingThreshold: 0.7 },
		};
		const relaxed = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: new Map([["probe.golden", { definition: unexplicitProbe }]]),
			config: relaxedConfig,
		});
		assert.equal(relaxed.status, "ok");
		if (relaxed.status === "ok") {
			assert.equal(relaxed.comparison.totals.matched, 1);
			assert.equal(relaxed.comparison.fields[0]?.threshold, 0.7);
		}
		// Changing config.embeddingThreshold invalidates the stored run_golden fingerprint!
		const strictConfig = {
			resources: { embedder: borderlineEmbedder },
			config: { embeddingThreshold: 0.9 },
		};
		const staleRead = await readRunGoldenReport({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: new Map([["probe.golden", { definition: unexplicitProbe }]]),
			config: strictConfig,
		});
		assert.equal(staleRead.state, "stale");

		// Legacy stability.kernel === "embedding" without fields uses prepareMatch + prepareKernel!
		const kernelProbe: ProbeDefinition = {
			...persistProbe(),
			sourceHash: "probe-kernel-v1",
			stability: {
				items: (r) =>
					(r as { names: string[] }).names.map((name) => ({ name })),
				identity: "name",
				kernel: "embedding",
			},
		};
		const kernelDerived = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: new Map([["probe.golden", { definition: kernelProbe }]]),
			config: relaxedConfig,
			recompute: true,
		});
		assert.equal(kernelDerived.status, "ok");
		if (kernelDerived.status === "ok") {
			assert.equal(kernelDerived.comparison.totals.matched, 1);
		}
	} finally {
		client.close();
	}
});

test("precision, F1, unlinkedRunOnly, optional partition.of, and confusionMatrices for non-identity exact fields", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedRunGolden(client, {
			result: {
				items: [
					{ id: "1", category: "interior", group: "G1" },
					{ id: "2", category: "exterior", group: "G1" }, // golden has "pool" -> mismatch (near-miss linked!)
					{ id: "3", category: "pool", group: "G2" },
					{ id: "extra-unlinked", category: "other", group: "G2" },
				],
			},
			goldenNames: [],
		});
		const goldenRows = [
			{ id: "1", category: "interior", group: "G1" },
			{ id: "2", category: "pool", group: "G1" },
			{ id: "3", category: "pool", group: "G2" },
		];
		for (const [idx, row] of goldenRows.entries()) {
			await client.execute({
				sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-v1', ?, ?)",
				args: [`g-${idx}`, JSON.stringify(row)],
			});
		}
		const probe: ProbeDefinition = {
			...persistProbe(),
			stability: {
				items: (r) => (r as { items: Array<Record<string, unknown>> }).items,
				identity: "id",
				fields: {
					id: "exact",
					category: "exact",
					group: "exact",
				},
				partition: { clusterBy: "group" },
			},
		};
		const derived = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: new Map([["probe.golden", { definition: probe }]]),
		});
		assert.equal(derived.status, "ok");
		if (derived.status !== "ok") return;
		const { totals, confusionMatrices, partition } = derived.comparison;
		// Matched: id=1 and id=3 (2 of 3 golden -> recall = 2/3).
		// Run-only clusters: id=2 (linked near-miss to golden id=2) + extra-unlinked (unlinked) = 2.
		// Precision = 2 / (2 + 2) = 0.5; F1 = 2 * 0.5 * (2/3) / (0.5 + 2/3) = 4/7.
		assert.equal(totals.matched, 2);
		assert.equal(totals.runOnlyClusters, 2);
		assert.equal(totals.runOnlyLinked, 1);
		assert.equal(totals.unlinkedRunOnly, 1);
		assert.equal(totals.precision, 0.5);
		assert.ok(Math.abs((totals.f1 ?? 0) - 4 / 7) < 1e-12);

		// Partition works without `of` and reports `clusterBy`.
		assert.ok(partition && partition.status === "ok");
		assert.equal(partition.clusterBy, "group");

		// Confusion matrix skips identity field "id" and builds exact matrices for "category" and "group".
		assert.equal(
			(confusionMatrices ?? []).some((cm) => cm.field === "id"),
			false,
			"identity field must be excluded from confusionMatrices",
		);
		const catCm = (confusionMatrices ?? []).find(
			(cm) => cm.field === "category",
		);
		assert.ok(catCm);
		assert.deepEqual(catCm.labels, ["exterior", "interior", "pool"]);
		// Rows paired:
		// id=1: golden "interior" (1) -> run "interior" (1)
		// id=2: golden "pool" (2) -> run "exterior" (0)
		// id=3: golden "pool" (2) -> run "pool" (2)
		assert.deepEqual(catCm.matrix, [
			[0, 0, 0],
			[0, 1, 0],
			[1, 0, 1],
		]);
	} finally {
		client.close();
	}
});

test("deriveRunGoldenComparison pairs missing golden item to its identity-matched runOnly near-miss instead of a consumed item sharing empty optional arrays", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedRunGolden(client, {
			result: {
				items: [
					{ name: "Item Alpha", group: "G1", tags: [] },
					{ name: "Item Beta", group: "G1", tags: ["extra-tag"] },
				],
			},
			goldenNames: [],
		});
		const goldenRows = [
			{ name: "Item Alpha", group: "G1", tags: [] },
			{ name: "Item Beta", group: "G1", tags: [] },
		];
		for (const [idx, row] of goldenRows.entries()) {
			await client.execute({
				sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-v1', ?, ?)",
				args: [`g-${idx}`, JSON.stringify(row)],
			});
		}
		const probe: ProbeDefinition = {
			...persistProbe(),
			stability: {
				items: (r) => (r as { items: Array<Record<string, unknown>> }).items,
				identity: (item) => String(item.name ?? ""),
				fields: {
					name: "normalized",
					group: "exact",
					tags: "exact",
				},
			},
		};
		const derived = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: new Map([["probe.golden", { definition: probe }]]),
		});
		assert.equal(derived.status, "ok");
		if (derived.status !== "ok") return;
		const betaRow = derived.comparison.rows.find(
			(r) => r.goldenText === "Item Beta",
		);
		assert.ok(betaRow);
		assert.equal(betaRow.matched, false);
		assert.equal(betaRow.candidateText, "Item Beta");
		assert.equal(betaRow.candidateRunOnlyIndex, 0);
		assert.equal(derived.comparison.totals.runOnlyLinked, 1);
		assert.deepEqual(
			derived.comparison.runOnly[0]?.nearestOf[0]?.failedFields.map(
				(f) => f.field,
			),
			["tags"],
		);
	} finally {
		client.close();
	}
});
