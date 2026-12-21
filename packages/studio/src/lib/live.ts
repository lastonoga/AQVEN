/**
 * Live-data layer (Phase D, owner @507/@527): polling ONLY while something
 * is in progress; settled data is static (research-states-density §A.4,
 * GitLab sync-panel reference). Determinate running progress + heartbeat
 * (§A.5). Pure helpers + a framework-agnostic LivePoller so the scheduling
 * contract is unit-testable without React; the hooks in lib/api
 * wrap it (stale-while-revalidate, focus/visibility refetch, cleanup).
 *
 * In-progress detection derives from the enum presentation maps (lib/tones,
 * keyed by @aqven/db/enums) — never hardcoded status literals here.
 */
import {
	type CompareResult,
	type DatasetDetail,
	type OverviewData,
	type ProbeDetail,
	type RunDetail,
	type StabilityReport,
	type Step,
	StudioStreamError,
} from "@aqven/shared";
import { statusMeta } from "./tones";

/* ---------- in-progress predicates (single source: tones → enums) ---------- */

/** run/evaluating are the live run statuses (statusMeta.live). */
export const runInProgress = (status: string): boolean =>
	statusMeta("run", status).live === true;

export const stepInProgress = (status: string): boolean =>
	statusMeta("step", status).live === true;

export function stepsLive(steps: Step[]): boolean {
	return steps.some(
		(s) =>
			stepInProgress(s.status) || (s.children ? stepsLive(s.children) : false),
	);
}

export const runDetailLive = (r: RunDetail): boolean =>
	runInProgress(r.status) || stepsLive(r.steps);

export const runSummariesLive = (items: { status: string }[]): boolean =>
	items.some((r) => runInProgress(r.status));

export const overviewLive = (d: OverviewData): boolean =>
	runSummariesLive(d.runs.items) ||
	d.probes.some(
		(p) => p.latestRun != null && runInProgress(p.latestRun.status),
	);

export const probeLive = (p: ProbeDetail): boolean =>
	p.rollup.running > 0 || runInProgress(p.status);

/**
 * True while any matrix repetition run is actively executing or evaluating.
 * Once all runs settle (even if freshness.state === "not_computed"), returns
 * false so matrices without an embedder never infinite-poll; PulseMonitor
 * detects stamps.reports changing 1-2s later and invalidates ["matrix", ...].
 */
export const matrixLive = (m: StabilityReport): boolean =>
	m.rollup.running > 0 || runSummariesLive(m.runs);

export const compareLive = (c: CompareResult): boolean =>
	runInProgress(c.a.status) || runInProgress(c.b.status);

export const datasetLive = (d: DatasetDetail): boolean =>
	runSummariesLive(d.runsUsing);

/* ---------- determinate running progress (§A.5) ---------- */

export type RunProgressInfo = {
	/** 0…100; null only when there are no steps at all (indeterminate). */
	pct: number | null;
	done: number;
	total: number;
	/** Plain-language «step X of Y — <id>» heartbeat; null when settled. */
	heartbeat: string | null;
};

/** Depth-first flatten (foreach children count as steps of the run). */
export function flattenSteps(steps: Step[]): Step[] {
	return steps.flatMap((s) => [
		s,
		...(s.children ? flattenSteps(s.children) : []),
	]);
}

/** Steps done/total + heartbeat. A step is «done» for progress when it is
 *  no longer running (success/error/skipped all count — honest, not fake). */
export function runProgress(r: RunDetail): RunProgressInfo {
	const flat = flattenSteps(r.steps);
	const total = flat.length;
	const done = flat.filter((s) => !stepInProgress(s.status)).length;
	const activeIdx = flat.findIndex((s) => stepInProgress(s.status));
	const pct =
		r.progress?.pct ?? (total > 0 ? Math.round((done / total) * 100) : null);
	const heartbeat =
		activeIdx >= 0
			? `step ${activeIdx + 1} of ${total} — ${flat[activeIdx]?.id}`
			: runInProgress(r.status)
				? "workflow finished — evaluating checks & metrics"
				: null;
	return { pct, done, total, heartbeat };
}

export function matrixProgress(m: StabilityReport): {
	pct: number | null;
	heartbeat: string;
} {
	const { runs, done, running } = m.rollup;
	return {
		pct: runs > 0 ? Math.round((done / runs) * 100) : null,
		heartbeat:
			running > 0
				? `${done} of ${runs} runs finished, ${running} still executing`
				: `${done} of ${runs} runs finished`,
	};
}

/* ---------- LivePoller — the scheduling contract (§A.4) ---------- */

export type LiveSnapshot<T> = {
	data: T | null;
	/** INITIAL load only (no data yet) — refetch never flashes a skeleton. */
	loading: boolean;
	/** Fatal: nothing to show (initial load failed). */
	error: Error | null;
	/** Background fetch in flight (stale-while-revalidate). */
	refreshing: boolean;
	/** Polling active: data has in-progress entities and is not silent. */
	live: boolean;
	lastUpdated: number | null;
	/** In progress but no change for the silence window → notice + refresh. */
	outOfDate: boolean;
	/** Background failure — data kept, polling retries. */
	refreshError: Error | null;
};

export const POLL_FAST_MS = 3_000;
export const POLL_SLOW_MS = 5_000;
export const SILENCE_LIMIT_MS = 5 * 60_000;
export const STALE_INFLIGHT_REFRESH_MS = 10_000;

export type LivePollerOptions<T> = {
	load: () => Promise<T>;
	isLive: (data: T) => boolean;
	onChange: (snapshot: LiveSnapshot<T>) => void;
	/** Injectable clock/timers/visibility for deterministic tests. */
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	hidden?: () => boolean;
	fastMs?: number;
	slowMs?: number;
	/** Silence cutoff in ms; pass Number.POSITIVE_INFINITY to never time out. */
	silenceMs?: number;
	/** Dynamic silence cutoff resolver (used by ref-counted shared queries). */
	getSilenceMs?: () => number;
	/** Dynamic fast poll interval resolver. */
	getFastMs?: () => number | undefined;
	/** Dynamic slow poll interval resolver. */
	getSlowMs?: () => number | undefined;
};

export function initialSnapshot<T>(): LiveSnapshot<T> {
	return {
		data: null,
		loading: true,
		error: null,
		refreshing: false,
		live: false,
		lastUpdated: null,
		outOfDate: false,
		refreshError: null,
	};
}

const toError = (err: unknown): Error =>
	err instanceof Error
		? err
		: new StudioStreamError(String(err), { cause: err });

/**
 * One poller per hook instance. Guarantees:
 * - polls only while isLive(data); settled → no timers, no requests;
 * - adaptive interval: fast after a change, slow when unchanged;
 * - silence window: live but unchanged for silenceMs → outOfDate, stop
 *   (GitLab «status might be out of date»); explicit refresh restarts it;
 * - stale-while-revalidate: data kept during refetch; background errors
 *   never replace shown data;
 * - single in-flight request (dedupe), stale responses ignored;
 * - hidden tab: no polling; dispose clears the timer (unmount cleanup).
 */
export class LivePoller<T> {
	private snap: LiveSnapshot<T> = initialSnapshot<T>();
	private readonly opts: Required<
		Pick<LivePollerOptions<T>, "now" | "setTimer" | "clearTimer" | "hidden">
	> &
		LivePollerOptions<T>;
	private inFlight = false;
	private inFlightStartedAt = 0;
	private disposed = false;
	private seq = 0;
	private timer: unknown = null;
	private prevJson: string | null = null;
	private lastChange: number;

	constructor(options: LivePollerOptions<T>) {
		this.opts = {
			now: Date.now,
			setTimer: (fn, ms) => setTimeout(fn, ms),
			clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
			hidden: () => false,
			...options,
		};
		this.lastChange = this.opts.now();
	}

	get snapshot(): LiveSnapshot<T> {
		return this.snap;
	}

	private emit(patch: Partial<LiveSnapshot<T>>): void {
		this.snap = { ...this.snap, ...patch };
		this.opts.onChange(this.snap);
	}

	private clearPendingTimer(): void {
		if (this.timer != null) {
			this.opts.clearTimer(this.timer);
			this.timer = null;
		}
	}

	private resolveSilenceMs(): number {
		if (this.opts.getSilenceMs) return this.opts.getSilenceMs();
		return this.opts.silenceMs ?? SILENCE_LIMIT_MS;
	}

	private resolveFastMs(): number {
		const dynamic = this.opts.getFastMs?.();
		return dynamic ?? this.opts.fastMs ?? POLL_FAST_MS;
	}

	private resolveSlowMs(): number {
		const dynamic = this.opts.getSlowMs?.();
		return dynamic ?? this.opts.slowMs ?? POLL_SLOW_MS;
	}

	private scheduleNext(changed: boolean): void {
		this.clearPendingTimer();
		if (this.disposed || !this.snap.live || this.opts.hidden()) return;
		const delay = changed ? this.resolveFastMs() : this.resolveSlowMs();
		this.timer = this.opts.setTimer(() => {
			this.timer = null;
			/* Hidden tab: skip the tick; visibility/focus refetch resumes. */
			if (!this.opts.hidden()) this.fetch(false);
		}, delay);
	}

	/** SWR refetch. explicit=true (manual Refresh/reload) restarts the
	 *  silence window and clears the out-of-date notice. */
	refresh(explicit = false): void {
		if (this.disposed) return;
		this.fetch(explicit);
	}

	start(): void {
		this.fetch(false);
	}

	private fetch(explicit: boolean): void {
		if (this.disposed) return;
		if (this.inFlight) {
			if (
				!explicit ||
				this.opts.now() - this.inFlightStartedAt < STALE_INFLIGHT_REFRESH_MS
			) {
				return;
			}
			// Supersede a pre-sleep stalled request on explicit wake/focus refresh
			this.inFlight = false;
		}
		this.inFlight = true;
		this.inFlightStartedAt = this.opts.now();
		const seq = ++this.seq;
		const hadData = this.snap.data != null;
		this.emit({ loading: !hadData, refreshing: hadData });
		this.opts.load().then(
			(data) => {
				if (this.disposed || seq !== this.seq) return;
				this.inFlight = false;
				const json = JSON.stringify(data) ?? "null";
				const changed = json !== this.prevJson;
				this.prevJson = json;
				const now = this.opts.now();
				if (changed || explicit) this.lastChange = now;
				const dataLive = data != null && this.opts.isLive(data);
				const silenceLimit = this.resolveSilenceMs();
				const silent =
					dataLive &&
					Number.isFinite(silenceLimit) &&
					now - this.lastChange > silenceLimit;
				const outOfDate = silent && !explicit;
				this.emit({
					data,
					loading: false,
					error: null,
					refreshing: false,
					live: dataLive && !outOfDate,
					lastUpdated: now,
					outOfDate,
					refreshError: null,
				});
				this.scheduleNext(changed);
			},
			(err: unknown) => {
				if (this.disposed || seq !== this.seq) return;
				this.inFlight = false;
				if (this.snap.data != null) {
					/* Keep shown data; surface the failure subtly, retry. */
					this.emit({
						loading: false,
						refreshing: false,
						refreshError: toError(err),
					});
					this.scheduleNext(false);
				} else {
					this.emit({
						loading: false,
						refreshing: false,
						error: toError(err),
						live: false,
					});
				}
			},
		);
	}

	/**
	 * Re-evaluates liveness and silence limits when subscriber predicates or
	 * silenceMs tolerances change on a shared query entry.
	 */
	reevaluate(): void {
		if (this.disposed || this.inFlight || this.snap.data == null) return;
		const dataLive = this.opts.isLive(this.snap.data);
		const silenceLimit = this.resolveSilenceMs();
		const silent =
			dataLive &&
			Number.isFinite(silenceLimit) &&
			this.opts.now() - this.lastChange > silenceLimit;
		if (this.snap.outOfDate && !silent) {
			this.refresh(true);
			return;
		}
		const nextLive = dataLive && !this.snap.outOfDate && !silent;
		if (nextLive && !this.snap.live) {
			this.emit({ live: true, outOfDate: false });
			this.scheduleNext(false);
		} else if (!nextLive && this.snap.live) {
			this.clearPendingTimer();
			this.emit({ live: false });
		}
	}

	dispose(): void {
		this.disposed = true;
		this.seq++;
		this.clearPendingTimer();
	}
}

/* ---------- Ref-counted shared query deduplication by depsKey ---------- */

export type SharedQuerySubscriber<T> = {
	load: () => Promise<T>;
	isLive: (data: T) => boolean;
	silenceMs?: number;
	fastMs?: number;
	slowMs?: number;
	onChange: (snapshot: LiveSnapshot<T>) => void;
};

export type LiveQueryRegistryOptions = {
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	hidden?: () => boolean;
	/** Bind browser window focus & document visibilitychange listeners (default true). */
	bindBrowserVisibility?: boolean;
};

/**
 * Ref-counted LivePoller wrapper shared by all simultaneously mounted hooks
 * with the same serialized `depsKey`.
 */
export class SharedLivePoller<T> {
	readonly depsKey: string;
	readonly keyFamily: string;
	readonly poller: LivePoller<T>;
	private readonly subscribers = new Set<SharedQuerySubscriber<T>>();
	private readonly onEmpty: () => void;
	private started = false;
	private disposed = false;

	constructor(params: {
		depsKey: string;
		keyFamily: string;
		onEmpty: () => void;
		registryOptions?: LiveQueryRegistryOptions;
	}) {
		this.depsKey = params.depsKey;
		this.keyFamily = params.keyFamily;
		this.onEmpty = params.onEmpty;
		const reg = params.registryOptions;
		this.poller = new LivePoller<T>({
			load: () => {
				let latest: SharedQuerySubscriber<T> | undefined;
				for (const sub of this.subscribers) latest = sub;
				if (!latest) {
					return Promise.reject(
						new StudioStreamError(
							`No active subscribers for query ${this.depsKey}`,
						),
					);
				}
				return latest.load();
			},
			isLive: (data) => {
				for (const sub of this.subscribers) {
					if (sub.isLive(data)) return true;
				}
				return false;
			},
			getSilenceMs: () => {
				let max = SILENCE_LIMIT_MS;
				let initialized = false;
				for (const sub of this.subscribers) {
					const ms = sub.silenceMs ?? SILENCE_LIMIT_MS;
					if (!initialized || ms > max) {
						max = ms;
						initialized = true;
					}
				}
				return max;
			},
			getFastMs: () => {
				let min: number | undefined;
				for (const sub of this.subscribers) {
					if (
						sub.fastMs !== undefined &&
						(min === undefined || sub.fastMs < min)
					) {
						min = sub.fastMs;
					}
				}
				return min;
			},
			getSlowMs: () => {
				let min: number | undefined;
				for (const sub of this.subscribers) {
					if (
						sub.slowMs !== undefined &&
						(min === undefined || sub.slowMs < min)
					) {
						min = sub.slowMs;
					}
				}
				return min;
			},
			onChange: (snap) => {
				for (const sub of this.subscribers) {
					sub.onChange(snap);
				}
			},
			...(reg?.now ? { now: reg.now } : {}),
			...(reg?.setTimer ? { setTimer: reg.setTimer } : {}),
			...(reg?.clearTimer ? { clearTimer: reg.clearTimer } : {}),
			hidden:
				reg?.hidden ??
				(() => (typeof document !== "undefined" ? document.hidden : false)),
		});
	}

	get snapshot(): LiveSnapshot<T> {
		return this.poller.snapshot;
	}

	get subscriberCount(): number {
		return this.subscribers.size;
	}

	subscribe(sub: SharedQuerySubscriber<T>): () => void {
		this.subscribers.add(sub);
		if (!this.started) {
			this.started = true;
			this.poller.start();
		} else {
			sub.onChange(this.poller.snapshot);
			this.poller.reevaluate();
		}
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			this.subscribers.delete(sub);
			if (this.disposed) return;
			if (this.subscribers.size === 0) {
				this.dispose();
				this.onEmpty();
			} else {
				this.poller.reevaluate();
			}
		};
	}

	refresh(explicit = false): void {
		this.poller.refresh(explicit);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.subscribers.clear();
		this.poller.dispose();
	}
}

export class LiveQueryRegistry {
	private readonly entries = new Map<string, SharedLivePoller<unknown>>();
	private readonly opts: LiveQueryRegistryOptions;
	private browserBound = false;
	private readonly onBrowserVisibility = () => {
		this.notifyFocus();
	};

	constructor(options: LiveQueryRegistryOptions = {}) {
		this.opts = options;
	}

	private isHidden(): boolean {
		if (this.opts.hidden) return this.opts.hidden();
		return typeof document !== "undefined" ? document.hidden : false;
	}

	private ensureBrowserListeners(): void {
		if (this.browserBound) return;
		if (this.opts.bindBrowserVisibility === false) return;
		if (typeof window === "undefined" || typeof document === "undefined")
			return;
		window.addEventListener("focus", this.onBrowserVisibility);
		document.addEventListener("visibilitychange", this.onBrowserVisibility);
		this.browserBound = true;
	}

	private removeBrowserListenersIfIdle(): void {
		if (!this.browserBound || this.entries.size > 0) return;
		if (typeof window !== "undefined") {
			window.removeEventListener("focus", this.onBrowserVisibility);
		}
		if (typeof document !== "undefined") {
			document.removeEventListener(
				"visibilitychange",
				this.onBrowserVisibility,
			);
		}
		this.browserBound = false;
	}

	get size(): number {
		return this.entries.size;
	}

	peekSnapshot<T>(depsKey: string): LiveSnapshot<T> | null {
		const existing = this.entries.get(depsKey) as
			| SharedLivePoller<T>
			| undefined;
		return existing ? existing.snapshot : null;
	}

	subscribe<T>(
		depsKey: string,
		keyFamily: string,
		subscriber: SharedQuerySubscriber<T>,
	): { entry: SharedLivePoller<T>; unsubscribe: () => void } {
		let entry = this.entries.get(depsKey) as SharedLivePoller<T> | undefined;
		if (!entry) {
			entry = new SharedLivePoller<T>({
				depsKey,
				keyFamily,
				registryOptions: this.opts,
				onEmpty: () => {
					if (this.entries.get(depsKey) === entry) {
						this.entries.delete(depsKey);
					}
					this.removeBrowserListenersIfIdle();
				},
			});
			this.entries.set(depsKey, entry as SharedLivePoller<unknown>);
			this.ensureBrowserListeners();
		}
		const unsubscribe = entry.subscribe(subscriber);
		return { entry, unsubscribe };
	}

	/** Explicit refresh across all active shared entries (e.g. after mutation or reconnect). */
	refreshAll(): void {
		for (const entry of this.entries.values()) {
			entry.refresh(true);
		}
	}

	/** Explicit refresh once per matching active depsKey for the requested key families. */
	invalidateQueries(keys: readonly string[]): void {
		if (keys.length === 0) return;
		const wanted = new Set<string>();
		for (const key of keys) {
			wanted.add(key);
			if (key.includes("-")) {
				wanted.add(
					key.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase()),
				);
			}
		}
		for (const entry of this.entries.values()) {
			if (wanted.has(entry.keyFamily)) {
				entry.refresh(true);
			}
		}
	}

	/** Called on window focus / visibility restore: revives outOfDate pollers once per shared entry. */
	notifyFocus(): void {
		if (this.isHidden()) return;
		for (const entry of this.entries.values()) {
			entry.refresh(true);
		}
	}

	reset(): void {
		for (const entry of this.entries.values()) {
			entry.dispose();
		}
		this.entries.clear();
		this.removeBrowserListenersIfIdle();
	}
}
