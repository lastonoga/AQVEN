/**
 * Worker entry for the heavy report derive (owner @96). Spawned by
 * recompute-executor.ts via worker_threads — the caller's event loop stays
 * free while this thread computes. Loads the SAME probe registry + project
 * config from probeDir that the API/CLI load (disk is the single source of
 * truth), opens its OWN short-lived write connection (same pattern as the
 * in-process recompute path), and runs the exact derive functions —
 * recomputeStabilityReport / deriveRunGoldenComparison — so fingerprints and
 * payloads are byte-identical. The write-through embedding_cache lives in the
 * DB, so a warm recompute makes ZERO embedder calls here too.
 *
 * One job per worker: the outcome goes back via postMessage and the executor
 * terminates the worker (no pool state, no stale definitions, no leaked
 * handles). Errors are outcomes too — the caller maps them to HTTP statuses.
 */
import { parentPort, workerData } from "node:worker_threads";
import { createPlatformDb } from "@aqven/db";
import { loadAqvenConfig, projectEmbedderOf } from "./config";
import {
	type RecomputeEvaluationResult,
	recomputeRunEvaluation,
	recomputeStabilityReport,
} from "./lifecycle";
import {
	discoverPipelines,
	mergeRunnableDefinitions,
	resolvePipelinesDir,
} from "./pipeline";
import type { RecomputeJob, RecomputeOutcome } from "./recompute-executor";
import { discoverProbes } from "./registry";
import { deriveRunGoldenComparison } from "./run-golden";

const job = workerData as RecomputeJob;

async function run(): Promise<RecomputeOutcome> {
	const [discovered, discoveredPipelines, config] = await Promise.all([
		discoverProbes(job.probeDir),
		discoverPipelines(resolvePipelinesDir(job.probeDir), job.probeDir),
		loadAqvenConfig(job.probeDir),
	]);
	const runnable = mergeRunnableDefinitions(
		discovered.probes,
		discoveredPipelines.pipelines,
	);
	const client = await createPlatformDb(job.dbUrl);
	try {
		if (job.reportKind === "matrix") {
			const stored = await recomputeStabilityReport(job.id, {
				client,
				probes: discovered.probes,
				config,
			});
			return { ok: true, computedAt: stored.computedAt };
		}
		if (!job.probeId) {
			return {
				ok: false,
				httpStatus: 500,
				message: "run_golden recompute job is missing probeId",
			};
		}
		const definition = runnable.get(job.probeId)?.definition;
		if (!definition) {
			return {
				ok: false,
				httpStatus: 400,
				message: `Probe "${job.probeId}" not found in PROBE_DIR "${job.probeDir}"`,
			};
		}
		const hasResultRow = (
			await client.execute({
				sql: "SELECT 1 AS ok FROM artifacts WHERE run_id = ? AND name = 'result' LIMIT 1",
				args: [job.id],
			})
		).rows[0];
		let evalResult: RecomputeEvaluationResult | undefined;
		if (job.recompute && hasResultRow && definition.evaluate) {
			evalResult = await recomputeRunEvaluation(job.id, {
				client,
				probes: runnable,
				pipelines: discoveredPipelines.pipelines,
				config,
			});
		}
		const derived = await deriveRunGoldenComparison({
			client,
			runId: job.id,
			probeId: job.probeId,
			probes: runnable,
			config,
			embedder: projectEmbedderOf(config, definition.stability?.embedder),
			recompute: job.recompute,
		});
		if (derived.status === "ok") {
			return { ok: true, computedAt: derived.computedAt };
		}
		if (
			(derived.status === "no_golden_binding" ||
				derived.status === "no_stability_spec") &&
			evalResult
		) {
			return { ok: true, computedAt: evalResult.computedAt };
		}
		if (
			!job.recompute &&
			(derived.status === "no_golden_binding" ||
				derived.status === "no_stability_spec" ||
				derived.status === "no_golden_items")
		) {
			return { ok: true, computedAt: new Date().toISOString() };
		}
		if (derived.status === "no_golden_binding" && !hasResultRow) {
			return {
				ok: false,
				httpStatus: 400,
				message: `Run "${job.id}" has no persisted result artifact to evaluate`,
				detail: { status: "no_result" },
			};
		}
		return {
			ok: false,
			httpStatus: 400,
			message: derived.message,
			detail: { status: derived.status },
		};
	} finally {
		client.close();
	}
}

run().then(
	(outcome) => {
		parentPort?.postMessage(outcome);
	},
	(error: unknown) => {
		parentPort?.postMessage({
			ok: false,
			httpStatus: 500,
			message: error instanceof Error ? error.message : String(error),
		} satisfies RecomputeOutcome);
	},
);
