/**
 * Runtime Live Pulse watermark monitor (`/api/pulse`) + multi-tab
 * `BroadcastChannel` coordination + selective domain query invalidation.
 *
 * Design invariants:
 * - Active ONLY when `apiMode === "live"` (never polls in `"mocks"` mode).
 * - Zero background CPU/network while `document.hidden === true`; triggers an
 *   immediate check on tab focus / visibility restore.
 * - Leaderless multi-tab sharing over `BroadcastChannel("aqven-studio-pulse")`:
 *   whenever any visible tab fetches `/api/pulse`, it broadcasts the snapshot
 *   and sibling visible tabs apply the stamp diff + push their own next timer
 *   out (`1.5s + 0..250ms` active, `3s + 0..250ms` idle), so N open tabs emit
 *   only ~1 request every 1.5–3s total without leader-election deadlocks.
 * - Selective invalidation: compares `prev.stamps` vs `next.stamps` and wakes
 *   only the affected query families.
 * - Honest connection state (`connecting` | `live` | `reconnecting` | `mocks`)
 *   with automatic `refreshAll()` recovery after any API outage.
 */
import type { ApiPulseSnapshot, Tone } from "@aqven/shared";
import { useCallback, useEffect, useState } from "react";
import {
	type ApiMode,
	getApiMode,
	httpApi,
	invalidateQueries,
	refreshAll,
	resolveApi,
	subscribeApiMode,
} from "./api";
import {
	controllerAlertSeverityTone,
	controllerHealthMeta,
	controllerHealthTone,
} from "./tones";

export const PULSE_ACTIVE_MS = 1_500;
export const PULSE_IDLE_MS = 3_000;
export const PULSE_JITTER_MAX_MS = 250;
export const PULSE_LATE_BASELINE_MS = 2_000;
export const PULSE_STALE_INFLIGHT_MS = 6_000;
export const PULSE_CHANNEL_NAME = "aqven-studio-pulse";

export type PulseDomain = keyof ApiPulseSnapshot["stamps"];

export const PULSE_DOMAINS: readonly PulseDomain[] = [
	"runs",
	"pipelines",
	"batches",
	"hitl",
	"reports",
	"definitions",
	"controller",
	"incidents",
];

export const PULSE_DOMAIN_KEYS: Record<PulseDomain, readonly string[]> = {
	runs: [
		"overview",
		"probe",
		"probeRuns",
		"run",
		"matrix",
		"compare",
		"dataset",
		"datasets",
		"runControl",
		"runConfig",
		"matrixConfig",
		"acceptance",
		"versions",
	],
	pipelines: [
		"pipelines",
		"pipeline",
		"pipelineRuns",
		"pipelineRun",
		"overview",
	],
	batches: [
		"batches",
		"batchNotifications",
		"pipelineRun",
		"pipelineRuns",
		"pipelines",
	],
	hitl: [
		"hitlNotifications",
		"pipelineRun",
		"pipelineRuns",
		"run",
		"probeRuns",
		"overview",
	],
	reports: [
		"probe",
		"run",
		"runGolden",
		"matrix",
		"overview",
		"compare",
		"acceptance",
		"runConfig",
		"matrixConfig",
	],
	definitions: [
		"probe",
		"probeDefinition",
		"pipelines",
		"pipeline",
		"pipelineBatchReadiness",
		"overview",
		"runConfig",
		"matrixConfig",
	],
	controller: [
		"controllerStatus",
		"controllerJobs",
		"controllerLogs",
		"runControl",
	],
	incidents: [
		"controller-status",
		"pipelines",
		"pipeline-run",
		"batches",
		"batch-notifications",
	],
};

/**
 * Pure domain stamp diff: compares `prev.stamps` against `next.stamps` and
 * returns the deduplicated list of Studio query families to invalidate.
 */
export function diffPulseDomains(
	prev: ApiPulseSnapshot,
	next: ApiPulseSnapshot,
): string[] {
	const invalidated = new Set<string>();
	for (const domain of PULSE_DOMAINS) {
		if ((prev.stamps[domain] ?? "") !== (next.stamps[domain] ?? "")) {
			for (const key of PULSE_DOMAIN_KEYS[domain]) {
				invalidated.add(key);
			}
		}
	}
	return Array.from(invalidated);
}

/**
 * True when any run, pipeline, waiting-batch campaign, provider batch, or
 * active controller alert requires the 1.5s fast pulse cadence.
 */
export function hasActivePulseWork(
	active: ApiPulseSnapshot["active"] | null | undefined,
): boolean {
	if (!active) return false;
	return (
		active.runningRuns +
			active.runningPipelines +
			active.waitingBatchPipelines +
			active.activeBatches +
			(active.criticalAlerts ?? 0) +
			(active.warningAlerts ?? 0) >
		0
	);
}

/**
 * Resolves the honest indicator tone for the global runtime badge from
 * `pulse.active.controllerHealth`, `criticalAlerts`, and `warningAlerts`
 * via `@aqven/db/enums` tone maps (`error` when criticalAlerts > 0 or health is
 * critical, `warning` when warningAlerts > 0 or health is degraded, `success`
 * only when healthy).
 */
export function resolvePulseHealthTone(
	active: ApiPulseSnapshot["active"] | null | undefined,
): Tone {
	if (!active) return "success";
	if ((active.criticalAlerts ?? 0) > 0) {
		return controllerAlertSeverityTone("critical");
	}
	const healthTone = active.controllerHealth
		? controllerHealthTone(active.controllerHealth)
		: "success";
	if (healthTone === "error") return "error";
	if ((active.warningAlerts ?? 0) > 0 || healthTone === "warning") {
		return "warning";
	}
	return healthTone;
}

/**
 * Formats a compact header badge label when CLI/UI/batch work is in flight or
 * when controller health / incident alerts are active (e.g.
 * `"degraded · 2 alerts"`, `"live · 1 pipeline"`, `"live · 2 runs"`), or
 * returns `null` when healthy and idle.
 */
export function formatPulseActivitySummary(
	active: ApiPulseSnapshot["active"] | null | undefined,
): string | null {
	if (!active) return null;
	const criticalAlerts = Math.max(0, active.criticalAlerts ?? 0);
	const warningAlerts = Math.max(0, active.warningAlerts ?? 0);
	const totalAlerts = criticalAlerts + warningAlerts;
	const healthTone = resolvePulseHealthTone(active);
	const hasWork =
		active.runningRuns +
			active.runningPipelines +
			active.waitingBatchPipelines +
			active.activeBatches >
		0;

	if (!hasWork && totalAlerts === 0 && healthTone === "success") {
		return null;
	}

	const parts: string[] = [];
	if (totalAlerts > 0) {
		parts.push(`${totalAlerts} ${totalAlerts === 1 ? "alert" : "alerts"}`);
	}
	const pipelines =
		active.runningPipelines +
		(active.activeBatches === 0 ? active.waitingBatchPipelines : 0);
	if (pipelines > 0) {
		parts.push(`${pipelines} ${pipelines === 1 ? "pipeline" : "pipelines"}`);
	}
	if (active.runningRuns > 0) {
		parts.push(
			`${active.runningRuns} ${active.runningRuns === 1 ? "run" : "runs"}`,
		);
	}
	if (active.activeBatches > 0) {
		parts.push(
			`${active.activeBatches} ${active.activeBatches === 1 ? "batch" : "batches"}`,
		);
	}

	if (healthTone === "error" || healthTone === "warning") {
		return parts.length > 0 ? `degraded · ${parts.join(" · ")}` : "degraded";
	}

	if (active.controllerHealth && healthTone === "neutral") {
		const rawLabel = controllerHealthMeta(
			active.controllerHealth,
		).label.toLowerCase();
		return parts.length > 0 ? `${rawLabel} · ${parts.join(" · ")}` : null;
	}

	return parts.length > 0 ? `live · ${parts.join(" · ")}` : null;
}

export type PulseConnectionState =
	| "connecting"
	| "live"
	| "reconnecting"
	| "mocks";

export type PulseStatus = {
	connection: PulseConnectionState;
	lastPulseAt: number | null;
	error: string | null;
	active: ApiPulseSnapshot["active"] | null;
};

export type PulseBroadcastMessage = {
	type: "pulse";
	at: number;
	snapshot: ApiPulseSnapshot;
};

export interface PulseChannelLike {
	onMessage(listener: ((data: unknown) => void) | null): void;
	postMessage(message: PulseBroadcastMessage): void;
	close(): void;
}

function isPulseBroadcastMessage(
	value: unknown,
): value is PulseBroadcastMessage {
	if (!value || typeof value !== "object") return false;
	const msg = value as Partial<PulseBroadcastMessage>;
	if (msg.type !== "pulse" || typeof msg.at !== "number") return false;
	const snap = msg.snapshot;
	return Boolean(
		snap &&
			typeof snap === "object" &&
			snap.ok === true &&
			snap.stamps &&
			typeof snap.stamps === "object" &&
			snap.active &&
			typeof snap.active === "object",
	);
}

function createBrowserPulseChannel(): PulseChannelLike | null {
	if (typeof BroadcastChannel === "undefined") return null;
	try {
		const bc = new BroadcastChannel(PULSE_CHANNEL_NAME);
		return {
			onMessage(listener) {
				bc.onmessage = listener ? (event) => listener(event.data) : null;
			},
			postMessage(message) {
				bc.postMessage(message);
			},
			close() {
				bc.onmessage = null;
				bc.close();
			},
		};
	} catch {
		return null;
	}
}

export type PulseMonitorOptions = {
	getMode?: () => ApiMode;
	subscribeMode?: (listener: () => void) => () => void;
	ensureResolved?: () => Promise<unknown>;
	fetchPulse?: (signal?: AbortSignal) => Promise<ApiPulseSnapshot>;
	onInvalidate?: (keys: readonly string[]) => void;
	onRefreshAll?: () => void;
	now?: () => number;
	random?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	hidden?: () => boolean;
	createChannel?: () => PulseChannelLike | null;
	bindBrowserVisibility?: boolean;
};

function initialStatusForMode(mode: ApiMode): PulseStatus {
	return {
		connection: mode === "mocks" ? "mocks" : "connecting",
		lastPulseAt: null,
		error: null,
		active: null,
	};
}

export class PulseMonitor {
	private readonly opts: Required<PulseMonitorOptions>;
	private state: PulseStatus;
	private readonly listeners = new Set<(status: PulseStatus) => void>();
	private prevSnapshot: ApiPulseSnapshot | null = null;
	private channel: PulseChannelLike | null = null;
	private modeUnsubscribe: (() => void) | null = null;
	private timer: unknown = null;
	private inFlight = false;
	private inFlightStartedAt = 0;
	private inFlightAbort: AbortController | null = null;
	private hadError = false;
	private started = false;
	private liveActive = false;
	private liveStartedAt = 0;
	private disposed = false;
	private browserBound = false;
	private seq = 0;

	private readonly onBrowserVisibility = () => {
		if (this.disposed || !this.liveActive) return;
		if (this.opts.hidden()) {
			this.clearPendingTimer();
			return;
		}
		this.checkNow();
	};

	constructor(options: PulseMonitorOptions = {}) {
		this.opts = {
			getMode: options.getMode ?? getApiMode,
			subscribeMode: options.subscribeMode ?? subscribeApiMode,
			ensureResolved: options.ensureResolved ?? resolveApi,
			fetchPulse:
				options.fetchPulse ??
				((signal?: AbortSignal) => httpApi.getPulse(signal)),
			onInvalidate: options.onInvalidate ?? invalidateQueries,
			onRefreshAll: options.onRefreshAll ?? refreshAll,
			now: options.now ?? Date.now,
			random: options.random ?? Math.random,
			setTimer: options.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
			clearTimer:
				options.clearTimer ??
				((h) => clearTimeout(h as ReturnType<typeof setTimeout>)),
			hidden:
				options.hidden ??
				(() => (typeof document !== "undefined" ? document.hidden : false)),
			createChannel: options.createChannel ?? createBrowserPulseChannel,
			bindBrowserVisibility: options.bindBrowserVisibility ?? true,
		};
		this.state = initialStatusForMode(this.opts.getMode());
	}

	get status(): PulseStatus {
		return this.state;
	}

	subscribe(listener: (status: PulseStatus) => void): () => void {
		this.listeners.add(listener);
		listener(this.state);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private setStatus(next: PulseStatus): void {
		if (
			this.state.connection === next.connection &&
			this.state.lastPulseAt === next.lastPulseAt &&
			this.state.error === next.error &&
			this.state.active === next.active
		) {
			return;
		}
		this.state = next;
		for (const listener of this.listeners) {
			listener(this.state);
		}
	}

	start(): void {
		if (this.started || this.disposed) return;
		this.started = true;
		this.modeUnsubscribe = this.opts.subscribeMode(() => {
			this.syncMode();
		});
		this.syncMode();
		if (this.opts.getMode() === "pending") {
			void this.opts.ensureResolved().catch(() => {
				/* Mode fallback or pulse error handling covers unreachable endpoints. */
			});
		}
	}

	private syncMode(): void {
		if (this.disposed) return;
		const mode = this.opts.getMode();
		if (mode === "mocks") {
			this.teardownLive();
			this.setStatus({
				connection: "mocks",
				lastPulseAt: null,
				error: null,
				active: null,
			});
			return;
		}
		if (mode === "pending") {
			this.teardownLive();
			this.setStatus({
				connection: "connecting",
				lastPulseAt: null,
				error: null,
				active: null,
			});
			return;
		}
		if (!this.liveActive) {
			this.liveActive = true;
			this.liveStartedAt = this.opts.now();
			this.prevSnapshot = null;
			this.hadError = false;
			this.channel = this.opts.createChannel();
			if (this.channel) {
				this.channel.onMessage((data) => {
					this.handleBroadcast(data);
				});
			}
			this.bindBrowserListeners();
			this.setStatus({
				connection: "connecting",
				lastPulseAt: null,
				error: null,
				active: null,
			});
			if (!this.opts.hidden()) {
				void this.poll();
			}
		}
	}

	private bindBrowserListeners(): void {
		if (this.browserBound || !this.opts.bindBrowserVisibility) return;
		if (typeof window === "undefined" || typeof document === "undefined")
			return;
		window.addEventListener("focus", this.onBrowserVisibility);
		window.addEventListener("online", this.onBrowserVisibility);
		window.addEventListener("pageshow", this.onBrowserVisibility);
		document.addEventListener("visibilitychange", this.onBrowserVisibility);
		this.browserBound = true;
	}

	private unbindBrowserListeners(): void {
		if (!this.browserBound) return;
		if (typeof window !== "undefined") {
			window.removeEventListener("focus", this.onBrowserVisibility);
			window.removeEventListener("online", this.onBrowserVisibility);
			window.removeEventListener("pageshow", this.onBrowserVisibility);
		}
		if (typeof document !== "undefined") {
			document.removeEventListener(
				"visibilitychange",
				this.onBrowserVisibility,
			);
		}
		this.browserBound = false;
	}

	private clearPendingTimer(): void {
		if (this.timer != null) {
			this.opts.clearTimer(this.timer);
			this.timer = null;
		}
	}

	private teardownLive(): void {
		this.liveActive = false;
		this.inFlight = false;
		this.inFlightStartedAt = 0;
		this.inFlightAbort?.abort();
		this.inFlightAbort = null;
		this.seq++;
		this.clearPendingTimer();
		this.unbindBrowserListeners();
		if (this.channel) {
			this.channel.onMessage(null);
			this.channel.close();
			this.channel = null;
		}
	}

	private nextDelayMs(): number {
		const base =
			!this.hadError && hasActivePulseWork(this.state.active)
				? PULSE_ACTIVE_MS
				: PULSE_IDLE_MS;
		const clampedRandom = Math.max(0, Math.min(0.999999, this.opts.random()));
		const jitter = Math.floor(clampedRandom * (PULSE_JITTER_MAX_MS + 1));
		return base + jitter;
	}

	private scheduleNext(): void {
		this.clearPendingTimer();
		if (this.disposed || !this.liveActive || this.opts.hidden()) return;
		const delay = this.nextDelayMs();
		this.timer = this.opts.setTimer(() => {
			this.timer = null;
			if (!this.disposed && this.liveActive && !this.opts.hidden()) {
				void this.poll();
			}
		}, delay);
	}

	private applySnapshot(snapshot: ApiPulseSnapshot, at: number): void {
		const wasReconnecting =
			this.hadError || this.state.connection === "reconnecting";
		const prev = this.prevSnapshot;
		this.prevSnapshot = snapshot;
		this.hadError = false;
		this.setStatus({
			connection: "live",
			lastPulseAt: at,
			error: null,
			active: snapshot.active,
		});

		if (prev === null) {
			if (wasReconnecting || at - this.liveStartedAt > PULSE_LATE_BASELINE_MS) {
				this.opts.onRefreshAll();
			}
			return;
		}

		if (wasReconnecting) {
			this.opts.onRefreshAll();
			return;
		}

		const changedKeys = diffPulseDomains(prev, snapshot);
		if (changedKeys.length > 0) {
			this.opts.onInvalidate(changedKeys);
		}
	}

	private handleBroadcast(raw: unknown): void {
		if (this.disposed || !this.liveActive) return;
		if (!isPulseBroadcastMessage(raw)) return;
		/* Hidden tabs perform 0 background invalidation fetches or timers; keeping
		 * prevSnapshot untouched ensures checkNow() on focus diffs everything missed. */
		if (this.opts.hidden()) return;
		this.applySnapshot(raw.snapshot, raw.at);
		this.scheduleNext();
	}

	/** Triggers an immediate pulse check (e.g. on manual retry, tab focus, or OS wake). */
	checkNow(): void {
		if (this.disposed) return;
		if (this.opts.getMode() === "pending") {
			void this.opts.ensureResolved().catch(() => {});
			return;
		}
		if (!this.liveActive) return;
		if (
			this.inFlight &&
			this.opts.now() - this.inFlightStartedAt >= PULSE_STALE_INFLIGHT_MS
		) {
			this.inFlightAbort?.abort();
			this.inFlightAbort = null;
			this.inFlight = false;
			this.seq++;
		}
		this.clearPendingTimer();
		void this.poll();
	}

	/** Exposed for deterministic unit testing alongside checkNow(). */
	async poll(): Promise<void> {
		if (this.disposed || !this.liveActive) return;
		if (this.inFlight) {
			if (this.opts.now() - this.inFlightStartedAt < PULSE_STALE_INFLIGHT_MS) {
				return;
			}
			this.inFlightAbort?.abort();
			this.inFlightAbort = null;
			this.inFlight = false;
		}
		this.inFlight = true;
		this.inFlightStartedAt = this.opts.now();
		const abortController =
			typeof AbortController !== "undefined" ? new AbortController() : null;
		this.inFlightAbort = abortController;
		const seq = ++this.seq;
		try {
			const snapshot = await this.opts.fetchPulse(abortController?.signal);
			if (this.disposed || !this.liveActive || seq !== this.seq) return;
			this.inFlight = false;
			this.inFlightAbort = null;
			const at = this.opts.now();
			this.applySnapshot(snapshot, at);
			try {
				this.channel?.postMessage({ type: "pulse", at, snapshot });
			} catch {
				/* Ignore closed/unavailable channel errors. */
			}
			this.scheduleNext();
		} catch (err) {
			if (this.disposed || !this.liveActive || seq !== this.seq) return;
			this.inFlight = false;
			this.inFlightAbort = null;
			this.hadError = true;
			const message = err instanceof Error ? err.message : String(err);
			this.setStatus({
				...this.state,
				connection: "reconnecting",
				error: message,
			});
			this.scheduleNext();
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.modeUnsubscribe?.();
		this.modeUnsubscribe = null;
		this.teardownLive();
		this.listeners.clear();
	}
}

/* ---------- Ref-counted singleton hook for Studio UI ---------- */

let sharedPulseMonitor: PulseMonitor | null = null;
let sharedPulseSubscribers = 0;

export function resetPulseMonitorForTests(): void {
	sharedPulseMonitor?.dispose();
	sharedPulseMonitor = null;
	sharedPulseSubscribers = 0;
}

export type UsePulseStatusResult = PulseStatus & {
	checkNow: () => void;
};

export function usePulseStatus(): UsePulseStatusResult {
	const [status, setStatus] = useState<PulseStatus>(() =>
		sharedPulseMonitor
			? sharedPulseMonitor.status
			: initialStatusForMode(getApiMode()),
	);

	useEffect(() => {
		if (!sharedPulseMonitor) {
			sharedPulseMonitor = new PulseMonitor();
			sharedPulseMonitor.start();
		}
		sharedPulseSubscribers += 1;
		const monitor = sharedPulseMonitor;
		const unsubscribe = monitor.subscribe(setStatus);
		return () => {
			unsubscribe();
			sharedPulseSubscribers = Math.max(0, sharedPulseSubscribers - 1);
			if (sharedPulseSubscribers === 0 && sharedPulseMonitor === monitor) {
				monitor.dispose();
				sharedPulseMonitor = null;
			}
		};
	}, []);

	const checkNow = useCallback(() => {
		sharedPulseMonitor?.checkNow();
	}, []);

	return { ...status, checkNow };
}
