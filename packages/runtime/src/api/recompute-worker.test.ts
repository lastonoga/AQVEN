/**
 * Worker-derive integration tests (owner @96 «Вынести derive в worker»).
 *
 * The lag test is the §6 oracle for the write-perf fault: a CPU-heavy derive
 * (probe match burns ~1 ms × O(N²) cluster comparisons ≈ 630 ms synchronous)
 * runs through the REAL startApiServer wiring while overview GETs probe the
 * API event loop at a fixed cadence. With the worker executor the loop stays
 * free (during.p95 ≤ 2× baseline.p95); the mutant «derive synchronous in the
 * handler again» (server.ts without the executor) queues every overview behind
 * the ~630 ms compute → ratio ≫ 2 → red. The fixture asserts its own heaviness
 * (recomputeMs ≥ 300) so a light fixture can never pass the lag check vacuously.
 *
 * Also: one-per-scope 409 with the async worker, worker error → HTTP mapping,
 * and byte-identical hook parity (worker vs in-process derive, same inputs).
 * No network, no LLM: fixtures are temp file DBs + on-disk probe registries.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import { createLifecycleRegistry, readStoredReportRow } from "../lifecycle";
import { createWorkerRecomputeExecutor } from "../recompute-executor";
import { discoverProbes } from "../registry";
import { startApiServer } from "./server";

const stats = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	const p = (q: number) =>
		s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
	return { n: s.length, p50: p(0.5), p95: p(0.95), max: s.at(-1) ?? 0 };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Fixture {
	root: string;
	dbUrl: string;
	probeDir: string;
	close: () => void;
}

/** Temp DB + on-disk probe registry; `probeSource` is the probe.ts body. */
async function fixture(
	probeName: string,
	probeSource: string,
): Promise<Fixture> {
	const root = mkdtempSync(path.join(tmpdir(), "worker-derive-"));
	const dbUrl = `file:${path.join(root, "platform.db")}`;
	const probesRoot = path.join(root, "probes");
	mkdirSync(path.join(probesRoot, probeName), { recursive: true });
	writeFileSync(path.join(probesRoot, probeName, "probe.ts"), probeSource);
	const client = await createPlatformDb(dbUrl);
	client.close();
	return {
		root,
		dbUrl,
		probeDir: probesRoot,
		close: () => {
			/* temp dir left to OS cleanup, same convention as api.test.ts */
		},
	};
}

async function seedRun(
	client: Client,
	opts: {
		runId: string;
		probeId: string;
		hash: string;
		matrixId?: string;
		resultJson?: string;
	},
): Promise<void> {
	await client.execute({
		sql: "INSERT OR IGNORE INTO definitions (hash, kind, id, version, content_json) VALUES (?, 'probe', ?, '1', '{}')",
		args: [opts.hash, opts.probeId],
	});
	await client.execute({
		sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
		      matrix_id, model_requested, resolved_policy_json)
		      VALUES (?, ?, ?, 'full', 'done', 'dataset', 'input', ?, 'model-v1', '{}')`,
		args: [opts.runId, opts.hash, opts.probeId, opts.matrixId ?? null],
	});
	if (opts.resultJson !== undefined) {
		await client.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
			args: [opts.runId, opts.resultJson],
		});
	}
}

/** CPU-heavy probe: match burns ~1 ms per call; distinct names across runs
 *  force the full O(N²) cluster scan (3 runs × 12 items → 630 calls ≈ 630 ms
 *  of SYNCHRONOUS compute inside the derive — the write-perf fault shape). */
const HEAVY_PROBE = `export const probe = {
	id: "heavy",
	version: 1,
	build: () => { throw new Error("not run"); },
	stability: {
		items: (result) => result.names.map((name) => ({ name })),
		match: (a, b) => {
			const end = Date.now() + 1;
			let acc = 0;
			while (Date.now() < end) acc += 1;
			return a.id === b.id && acc >= 0;
		},
	},
};`;

async function heavyFixture(): Promise<Fixture> {
	const f = await fixture("heavy", HEAVY_PROBE);
	const client = await createPlatformDb(f.dbUrl);
	try {
		for (let run = 0; run < 3; run++) {
			const names = Array.from({ length: 12 }, (_, i) => `r${run}-n${i}`);
			await seedRun(client, {
				runId: `run-h${run}`,
				probeId: "heavy",
				hash: "heavy-hash-v1",
				matrixId: "matrix-heavy",
				resultJson: JSON.stringify({ names }),
			});
		}
	} finally {
		client.close();
	}
	return f;
}

test("worker recompute keeps the API event loop free (overview p95 ≤ 2× baseline during a ~630 ms derive)", async () => {
	const f = await heavyFixture();
	const server = await startApiServer({
		port: 0,
		probeDir: f.probeDir,
		dbUrl: f.dbUrl,
	});
	const base = `http://127.0.0.1:${server.port}`;
	const overviewLatency = async () => {
		const t0 = performance.now();
		const res = await fetch(`${base}/api/overview`);
		assert.equal(res.status, 200);
		await res.arrayBuffer();
		return performance.now() - t0;
	};
	try {
		const baseline: number[] = [];
		for (let i = 0; i < 25; i++) baseline.push(await overviewLatency());

		const t0 = performance.now();
		let settled = false;
		let status = 0;
		let body: { state?: string } = {};
		const recompute = fetch(`${base}/api/matrix/matrix-heavy/recompute`, {
			method: "POST",
		}).then(async (res) => {
			status = res.status;
			body = (await res.json()) as { state?: string };
			settled = true;
		});
		const during: number[] = [];
		const pending: Promise<void>[] = [];
		while (!settled || performance.now() - t0 < 150) {
			pending.push(
				overviewLatency().then((ms) => {
					during.push(ms);
				}),
			);
			await sleep(20);
			// Watchdog: a hung recompute must fail the test, never hang it.
			assert.ok(
				performance.now() - t0 < 30_000,
				"recompute did not settle within 30 s",
			);
		}
		await recompute;
		await Promise.all(pending);
		const recomputeMs = performance.now() - t0;

		assert.equal(status, 200);
		assert.equal(body.state, "fresh");
		// Oracle qualification: the fixture MUST be heavy, else the lag check
		// is vacuous (a 5 ms derive blocks nothing even in-process).
		assert.ok(
			recomputeMs >= 300,
			`fixture derive too light to prove the fault (${recomputeMs.toFixed(0)} ms)`,
		);
		const b = stats(baseline);
		const d = stats(during);
		assert.ok(
			d.p95 <= 2 * Math.max(b.p95, 1),
			`overview degraded during recompute: during p95 ${d.p95.toFixed(1)} ms > 2× baseline p95 ${b.p95.toFixed(1)} ms (during ${JSON.stringify(d)}, baseline ${JSON.stringify(b)})`,
		);
		const matrix = (await (
			await fetch(`${base}/api/matrix/matrix-heavy`)
		).json()) as { freshness: { state: string } };
		assert.equal(matrix.freshness.state, "fresh");
	} finally {
		server.close();
		f.close();
	}
});

test("worker recompute keeps one-per-scope: concurrent request is 409, scope frees after", async () => {
	const f = await heavyFixture();
	const server = await startApiServer({
		port: 0,
		probeDir: f.probeDir,
		dbUrl: f.dbUrl,
	});
	const base = `http://127.0.0.1:${server.port}`;
	try {
		const first = fetch(`${base}/api/matrix/matrix-heavy/recompute`, {
			method: "POST",
		});
		// The handler adds the scope BEFORE the worker starts; the derive
		// alone burns ~630 ms, so at 200 ms the first is certainly in flight.
		await sleep(200);
		const second = await fetch(`${base}/api/matrix/matrix-heavy/recompute`, {
			method: "POST",
		});
		assert.equal(second.status, 409);
		const firstRes = await first;
		assert.equal(firstRes.status, 200);
		const third = await fetch(`${base}/api/matrix/matrix-heavy/recompute`, {
			method: "POST",
		});
		assert.equal(third.status, 200);
	} finally {
		server.close();
		f.close();
	}
});

test("worker derive error maps to the HTTP contract (no_result → 400 + status detail)", async () => {
	const goldenProbe = (goldenFile: string) => `export const probe = {
	id: "goldenp",
	version: 1,
	build: () => { throw new Error("not run"); },
	golden: { file: ${JSON.stringify(goldenFile)} },
	stability: {
		items: (result) => result.items,
		fields: { name: "exact", kind: "exact", group: "exact" },
	},
};`;
	const root = mkdtempSync(path.join(tmpdir(), "worker-derive-err-"));
	const goldenFile = path.join(root, "golden.json");
	writeFileSync(
		goldenFile,
		JSON.stringify({
			asOf: "2026-11-25",
			status: "approved",
			items: [{ name: "alpha", kind: "zone", group: "g1" }],
		}),
	);
	const f = await fixture("goldenp", goldenProbe(goldenFile));
	const client = await createPlatformDb(f.dbUrl);
	try {
		// Done run WITHOUT a result artifact → derive returns no_result.
		await seedRun(client, {
			runId: "run-noresult",
			probeId: "goldenp",
			hash: "goldenp-hash-v1",
		});
	} finally {
		client.close();
	}
	const server = await startApiServer({
		port: 0,
		probeDir: f.probeDir,
		dbUrl: f.dbUrl,
	});
	try {
		const res = await fetch(
			`http://127.0.0.1:${server.port}/api/runs/run-noresult/golden/recompute`,
			{ method: "POST" },
		);
		assert.equal(res.status, 400);
		const body = (await res.json()) as { status?: string; error?: string };
		assert.equal(body.status, "no_result");
		assert.ok(typeof body.error === "string" && body.error.length > 0);
	} finally {
		server.close();
		f.close();
	}
});

const LIGHT_PROBE = `export const probe = {
	id: "light",
	version: 1,
	build: () => { throw new Error("not run"); },
	stability: { items: (result) => result.names.map((name) => ({ name })) },
};`;

test("hook parity: matrixCompleted via worker persists a BYTE-IDENTICAL report to the in-process hook", async () => {
	const f = await fixture("light", LIGHT_PROBE);
	const client = await createPlatformDb(f.dbUrl);
	try {
		for (const runId of ["run-l1", "run-l2"]) {
			await seedRun(client, {
				runId,
				probeId: "light",
				hash: "light-hash-v1",
				matrixId: "matrix-light",
				resultJson: JSON.stringify({ names: ["alpha", "beta"] }),
			});
		}
		// SAME registry source as the worker (production parity): the CLI hook
		// ctx.probes IS discoverProbes output — sourceHash included. A hand-built
		// definition without sourceHash would fingerprint differently.
		const discovered = await discoverProbes(f.probeDir);
		const probes = discovered.probes;
		const registry = createLifecycleRegistry();
		await registry.matrixCompleted("matrix-light", { client, probes });
		const inProcess = await readStoredReportRow(client, {
			kind: "matrix",
			id: "matrix-light",
		});
		assert.ok(inProcess);
		await registry.matrixCompleted("matrix-light", {
			client,
			probes,
			recomputeWorker: { dbUrl: f.dbUrl, probeDir: f.probeDir },
		});
		const viaWorker = await readStoredReportRow(client, {
			kind: "matrix",
			id: "matrix-light",
		});
		assert.ok(viaWorker);
		assert.equal(viaWorker.reportJson, inProcess.reportJson);
		assert.equal(viaWorker.fingerprint, inProcess.fingerprint);
		assert.equal(
			viaWorker.fingerprintInputsJson,
			inProcess.fingerprintInputsJson,
		);
	} finally {
		client.close();
		f.close();
	}
});

test("hook parity: runCompleted run_golden via worker is get-or-persist (second call does not recompute)", async () => {
	const goldenFile = path.join(
		mkdtempSync(path.join(tmpdir(), "worker-derive-golden-")),
		"golden.json",
	);
	writeFileSync(
		goldenFile,
		JSON.stringify({
			asOf: "2026-11-25",
			status: "approved",
			items: [
				{ name: "alpha", kind: "zone", group: "g1" },
				{ name: "beta", kind: "zone", group: "g1" },
			],
		}),
	);
	const f = await fixture(
		"goldenp",
		`export const probe = {
	id: "goldenp",
	version: 1,
	build: () => { throw new Error("not run"); },
	golden: { file: ${JSON.stringify(goldenFile)} },
	stability: {
		items: (result) => result.items,
		fields: { name: "exact", kind: "exact", group: "exact" },
	},
};`,
	);
	const client = await createPlatformDb(f.dbUrl);
	try {
		await seedRun(client, {
			runId: "run-g1",
			probeId: "goldenp",
			hash: "goldenp-hash-v1",
			resultJson: JSON.stringify({
				items: [
					{ name: "alpha", kind: "zone", group: "g1" },
					{ name: "beta", kind: "zone", group: "g1" },
				],
			}),
		});
		const ctx = {
			client,
			recomputeWorker: { dbUrl: f.dbUrl, probeDir: f.probeDir },
		};
		const registry = createLifecycleRegistry();
		await registry.runCompleted({ runId: "run-g1", probeId: "goldenp" }, ctx);
		const first = await readStoredReportRow(client, {
			kind: "run_golden",
			id: "run-g1",
		});
		assert.ok(first, "runCompleted must persist the run_golden report");
		await registry.runCompleted({ runId: "run-g1", probeId: "goldenp" }, ctx);
		const second = await readStoredReportRow(client, {
			kind: "run_golden",
			id: "run-g1",
		});
		assert.ok(second);
		// recompute:false parity — a fresh stored report is served, NOT re-derived.
		assert.equal(second.computedAt, first.computedAt);
		assert.equal(second.reportJson, first.reportJson);
	} finally {
		client.close();
		f.close();
	}
});

test("executor surfaces worker failures as 500 outcomes and stays usable after", async () => {
	const f = await fixture("light", LIGHT_PROBE);
	const client = await createPlatformDb(f.dbUrl);
	try {
		await seedRun(client, {
			runId: "run-l1",
			probeId: "light",
			hash: "light-hash-v1",
			matrixId: "matrix-light",
			resultJson: JSON.stringify({ names: ["alpha"] }),
		});
	} finally {
		client.close();
	}
	const executor = createWorkerRecomputeExecutor();
	// Unopenable DB (a FILE blocks the parent dir → mkdirSync ENOTDIR inside
	// createPlatformDb) → the worker's derive throws → ok:false 500 outcome
	// (never a hang, never an unhandled rejection).
	const blocker = path.join(f.root, "blocker");
	writeFileSync(blocker, "not a directory");
	const failed = await executor.run({
		reportKind: "matrix",
		id: "matrix-light",
		dbUrl: `file:${path.join(blocker, "db.sqlite")}`,
		probeDir: f.probeDir,
		recompute: true,
	});
	assert.equal(failed.ok, false);
	if (!failed.ok) {
		assert.equal(failed.httpStatus, 500);
		assert.ok(failed.message.length > 0);
	}
	const ok = await executor.run({
		reportKind: "matrix",
		id: "matrix-light",
		dbUrl: f.dbUrl,
		probeDir: f.probeDir,
		recompute: true,
	});
	assert.equal(ok.ok, true);
	f.close();
});
