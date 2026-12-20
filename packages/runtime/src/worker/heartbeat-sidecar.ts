/**
 * Off-Thread Worker Liveness Sidecar (`worker_threads` + `SharedArrayBuffer`).
 *
 * Keeps `POST /internal/workers/:jobId/event` heartbeats firing every `10s` even
 * while the main V8 thread is blocked inside large synchronous SQLite WAL flushes
 * or 50-150 MB JSON serializations, while accurately separating OS process
 * liveness from true step/attempt progress (`progressSeq`) and piggybacking
 * Controller directives (`pause` / `unpause` / `abort`).
 */
import { Worker } from "node:worker_threads";
import type { WorkerHeartbeatDirective } from "@aqven/db/enums";
import { parseWireEndpoint } from "../controller/client";

export const HEARTBEAT_SIDECAR_INTERVAL_MS = 10_000;

/**
 * SharedArrayBuffer Int32 layout:
 * [0] aliveFlag       (1 = running, 0 = stopped)
 * [1] progressSeq     (monotonically incremented on journal step/attempt/stage & LLM slot events)
 * [2] mainLoopTickLow (low 31 bits of `Math.trunc(performance.now())`)
 * [3] phaseCode       (0 = booting, 1 = running, 2 = paused, 3 = stopping)
 */
const SLOT_ALIVE = 0;
const SLOT_PROGRESS_SEQ = 1;
const SLOT_MAIN_TICK_LOW = 2;
const SLOT_PHASE_CODE = 3;

export type WorkerSidecarPhase = "booting" | "running" | "paused" | "stopping";

const PHASE_TO_CODE: Record<WorkerSidecarPhase, number> = {
	booting: 0,
	running: 1,
	paused: 2,
	stopping: 3,
};

export interface StartHeartbeatSidecarOptions {
	workerId: string;
	jobId: string;
	attemptSeq?: number;
	controllerEndpoint?: string;
	authToken?: string;
	intervalMs?: number;
	onDirective?: (
		directive: WorkerHeartbeatDirective,
		specGeneration?: number,
	) => void;
}

export interface HeartbeatSidecarHandle {
	bumpProgress(): number;
	getProgressSeq(): number;
	setPhase(phase: WorkerSidecarPhase): void;
	setActiveRunIds(runIds: readonly string[]): void;
	stop(): Promise<void>;
}

const SIDECAR_THREAD_SCRIPT = `
"use strict";
const http = require("node:http");
const { performance } = require("node:perf_hooks");
const { parentPort, workerData } = require("node:worker_threads");

const state = new Int32Array(workerData.sharedBuffer);
const agent = new http.Agent({ keepAlive: true, maxSockets: 2 });
const PHASE_NAMES = ["booting", "running", "paused", "stopping"];

let activeRunIds = [];
let lastProgressSeq = Atomics.load(state, 1);
let inFlight = false;
let stopped = false;

function postHeartbeat() {
	if (stopped || inFlight || Atomics.load(state, 0) === 0) return;
	inFlight = true;

	const currentProgressSeq = Atomics.load(state, 1);
	const progressMade = currentProgressSeq !== lastProgressSeq;
	lastProgressSeq = currentProgressSeq;

	const mainTickLow = Atomics.load(state, 2);
	const nowLow = Math.trunc(performance.now()) & 0x7fffffff;
	const mainThreadLagMs = nowLow >= mainTickLow ? nowLow - mainTickLow : 0;
	const phaseCode = Atomics.load(state, 3);
	const phaseHint = PHASE_NAMES[phaseCode] || "running";

	const payload = JSON.stringify({
		type: "heartbeat",
		workerId: workerData.workerId,
		jobId: workerData.jobId,
		...(typeof workerData.attemptSeq === "number" ? { attemptSeq: workerData.attemptSeq } : {}),
		activeRunIds,
		progressMade,
		progressSeq: currentProgressSeq,
		mainThreadLagMs,
		phaseHint,
	});

	const reqOpts = {
		...(workerData.target.socketPath
			? { socketPath: workerData.target.socketPath }
			: { hostname: workerData.target.hostname, port: workerData.target.port }),
		method: "POST",
		path: "/internal/workers/" + encodeURIComponent(workerData.jobId) + "/event",
		agent,
		headers: {
			Authorization: "Bearer " + workerData.authToken,
			Accept: "application/json",
			"Content-Type": "application/json",
			"Content-Length": Buffer.byteLength(payload),
		},
	};

	const req = http.request(reqOpts, (res) => {
		const chunks = [];
		res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
		res.on("end", () => {
			inFlight = false;
			clearTimeout(reqTimer);
			if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300 && chunks.length > 0) {
				try {
					const ack = JSON.parse(Buffer.concat(chunks).toString("utf8"));
					if (ack && typeof ack.directive === "string" && ack.directive !== "ok") {
						parentPort?.postMessage({
							type: "directive",
							directive: ack.directive,
							specGeneration: typeof ack.specGeneration === "number" ? ack.specGeneration : undefined,
						});
					}
				} catch {
					// Ignore non-JSON ack
				}
			}
		});
	});

	const reqTimer = setTimeout(() => {
		inFlight = false;
		req.destroy();
	}, 5000);
	reqTimer.unref?.();

	req.on("error", () => {
		inFlight = false;
		clearTimeout(reqTimer);
	});
	req.write(payload);
	req.end();
}

const timer = setInterval(postHeartbeat, workerData.intervalMs);

parentPort?.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "active_runs" && Array.isArray(msg.runIds)) {
		activeRunIds = msg.runIds;
	} else if (msg.type === "pulse_now") {
		postHeartbeat();
	} else if (msg.type === "stop") {
		stopped = true;
		clearInterval(timer);
		agent.destroy();
	}
});
`;

function monoLow31(): number {
	return Math.trunc(performance.now()) & 0x7fffffff;
}

export function startHeartbeatSidecar(
	options: StartHeartbeatSidecarOptions,
): HeartbeatSidecarHandle {
	const sharedBuffer = new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT);
	const state = new Int32Array(sharedBuffer);
	Atomics.store(state, SLOT_ALIVE, 1);
	Atomics.store(state, SLOT_PROGRESS_SEQ, 0);
	Atomics.store(state, SLOT_MAIN_TICK_LOW, monoLow31());
	Atomics.store(state, SLOT_PHASE_CODE, PHASE_TO_CODE.booting);

	const mainLoopTicker = setInterval(() => {
		Atomics.store(state, SLOT_MAIN_TICK_LOW, monoLow31());
	}, 1_000);
	mainLoopTicker.unref?.();

	let worker: Worker | null = null;
	let stopped = false;

	if (options.controllerEndpoint && options.authToken) {
		const target = parseWireEndpoint(options.controllerEndpoint);
		worker = new Worker(SIDECAR_THREAD_SCRIPT, {
			eval: true,
			workerData: {
				sharedBuffer,
				workerId: options.workerId,
				jobId: options.jobId,
				attemptSeq: options.attemptSeq,
				target,
				authToken: options.authToken,
				intervalMs: options.intervalMs ?? HEARTBEAT_SIDECAR_INTERVAL_MS,
			},
		});
		worker.on("message", (raw: unknown) => {
			if (!raw || typeof raw !== "object") return;
			const msg = raw as {
				type?: unknown;
				directive?: unknown;
				specGeneration?: unknown;
			};
			if (
				msg.type === "directive" &&
				(msg.directive === "pause" ||
					msg.directive === "unpause" ||
					msg.directive === "abort")
			) {
				options.onDirective?.(
					msg.directive,
					typeof msg.specGeneration === "number"
						? msg.specGeneration
						: undefined,
				);
			}
		});
		worker.on("error", () => {
			// Best-effort sidecar; main-thread IPC remains active if thread faults
		});
		worker.unref();
	}

	return {
		bumpProgress(): number {
			Atomics.store(state, SLOT_MAIN_TICK_LOW, monoLow31());
			return Atomics.add(state, SLOT_PROGRESS_SEQ, 1) + 1;
		},
		getProgressSeq(): number {
			return Atomics.load(state, SLOT_PROGRESS_SEQ);
		},
		setPhase(phase: WorkerSidecarPhase): void {
			Atomics.store(state, SLOT_PHASE_CODE, PHASE_TO_CODE[phase]);
		},
		setActiveRunIds(runIds: readonly string[]): void {
			if (!stopped && worker) {
				try {
					worker.postMessage({ type: "active_runs", runIds: [...runIds] });
				} catch {
					// Ignore during shutdown
				}
			}
		},
		async stop(): Promise<void> {
			if (stopped) return;
			stopped = true;
			Atomics.store(state, SLOT_ALIVE, 0);
			Atomics.store(state, SLOT_PHASE_CODE, PHASE_TO_CODE.stopping);
			clearInterval(mainLoopTicker);
			if (worker) {
				const w = worker;
				worker = null;
				try {
					w.postMessage({ type: "stop" });
				} catch {
					// Ignore
				}
				await w.terminate().catch(() => {});
			}
		},
	};
}
