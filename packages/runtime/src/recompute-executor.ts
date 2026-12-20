/**
 * Recompute executor (owner @96 "move derive to a worker", write-perf audit):
 * runs the heavy report derive OFF the caller's event loop. The synchronous
 * stability compute (~550 ms on matrix 2200) used to block the API process
 * loop for the whole recompute — overview reads queued behind it (p95 12×).
 *
 * Mechanic: one worker_threads Worker per job. Recompute is a rare, human-
 * triggered action; a fresh worker reloads the probe registry + config from
 * disk (single source of truth, never stale pool state) and inherits the tsx
 * loader through execArgv (verified node v24.22.1 / tsx 4.x, see
 * harness/worker-derive/scratch/worker-probe). Concurrency is bounded by the
 * caller's one-per-scope guard (API 409); every worker is terminated as soon
 * as its outcome arrives, so no handle outlives the job. A generous watchdog
 * (10 min — cold embedder batches observed ≤47 s) terminates a hung worker
 * instead of holding the scope forever.
 *
 * The worker runs the SAME derive functions with the SAME inputs (probes from
 * PROBE_DIR, config, write-through embedding_cache in the DB) — fingerprints
 * and report payloads stay byte-identical to the in-process path.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { ReportKind } from "@aqven/db";
import { RuntimeStateError } from "./errors";

export interface RecomputeJob {
	reportKind: ReportKind;
	/** Resolved scope id (matrix id / run id). */
	id: string;
	/** Required for run_golden (embedder resolution); unused for matrix. */
	probeId?: string;
	dbUrl: string;
	probeDir: string;
	/** run_golden only: true = force re-derive (API recompute), false =
	 *  get-or-persist (runCompleted hook parity with persistRunGoldenReport). */
	recompute: boolean;
}

export type RecomputeOutcome =
	| { ok: true; computedAt: string }
	| {
			ok: false;
			httpStatus: 400 | 500;
			message: string;
			detail?: Record<string, unknown>;
	  };

export interface RecomputeExecutor {
	run(job: RecomputeJob): Promise<RecomputeOutcome>;
}

/** Relative file: URLs resolve against the caller's cwd NOW, so the job is
 *  self-contained even if the executor ever moves to a child process. */
function absoluteDbUrl(dbUrl: string): string {
	if (!dbUrl.startsWith("file:")) return dbUrl;
	const filePath = dbUrl.slice("file:".length);
	if (path.isAbsolute(filePath)) return dbUrl;
	return `file:${path.resolve(filePath)}`;
}

const WORKER_TIMEOUT_MS = 10 * 60 * 1000;

/** Process-wide FIFO serialization (`maxConcurrency = 1`) for recompute
 *  workers so parallel run completions (`--parallel-reps`) queue their
 *  workers sequentially instead of spawning multiple V8 Isolates at once. */
let workerQueueTail: Promise<void> = Promise.resolve();

function enqueueWorkerTask<T>(task: () => Promise<T>): Promise<T> {
	const result = workerQueueTail.then(task);
	workerQueueTail = result.then(
		() => {},
		() => {},
	);
	return result;
}

function runWorkerOnce(job: RecomputeJob): Promise<RecomputeOutcome> {
	return new Promise<RecomputeOutcome>((resolve, reject) => {
		const compiledWorkerUrl = new URL("./recompute-worker.js", import.meta.url);
		const workerUrl = existsSync(fileURLToPath(compiledWorkerUrl))
			? compiledWorkerUrl
			: new URL("./recompute-worker.ts", import.meta.url);
		const worker = new Worker(workerUrl, {
			workerData: { ...job, dbUrl: absoluteDbUrl(job.dbUrl) },
		});
		let settled = false;
		const finish = (settle: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(watchdog);
			void worker.terminate();
			settle();
		};
		const watchdog = setTimeout(() => {
			finish(() =>
				reject(
					new RuntimeStateError(
						`recompute worker timed out after ${WORKER_TIMEOUT_MS} ms (${job.reportKind} ${job.id})`,
					),
				),
			);
		}, WORKER_TIMEOUT_MS);
		worker.once("message", (outcome: RecomputeOutcome) =>
			finish(() => resolve(outcome)),
		);
		worker.once("error", (error: Error) =>
			finish(() =>
				reject(
					new RuntimeStateError(`recompute worker failed: ${error.message}`, {
						cause: error,
					}),
				),
			),
		);
		worker.once("exit", (code: number) =>
			finish(() =>
				reject(
					new RuntimeStateError(
						`recompute worker exited (code ${code}) before returning a result`,
					),
				),
			),
		);
	});
}

export function createWorkerRecomputeExecutor(): RecomputeExecutor {
	return {
		run(job: RecomputeJob): Promise<RecomputeOutcome> {
			return enqueueWorkerTask(() => runWorkerOnce(job));
		},
	};
}
