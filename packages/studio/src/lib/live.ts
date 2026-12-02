/**
 * Live-data layer (Phase D, owner @507/@527): polling ONLY while something
 * is in progress; settled data is static (research-states-density §A.4,
 * GitLab sync-panel reference). Determinate running progress + heartbeat
 * (§A.5). Pure helpers + a framework-agnostic LivePoller so the scheduling
 * contract is unit-testable without React; the hooks in mocks/data-access
 * wrap it (stale-while-revalidate, focus/visibility refetch, cleanup).
 *
 * In-progress detection derives from the enum presentation maps (lib/tones,
 * keyed by @aqven/db/enums) — never hardcoded status literals here.
 */
import type {
	CompareResult,
	DatasetDetail,
	OverviewData,
	ProbeDetail,
	RunDetail,
	StabilityReport,
	Step,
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
	silenceMs?: number;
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
	err instanceof Error ? err : new Error(String(err));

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

	private scheduleNext(changed: boolean): void {
		this.clearPendingTimer();
		if (this.disposed || !this.snap.live || this.opts.hidden()) return;
		const delay = changed
			? (this.opts.fastMs ?? POLL_FAST_MS)
			: (this.opts.slowMs ?? POLL_SLOW_MS);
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
		if (this.disposed || this.inFlight) return;
		this.inFlight = true;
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
				const silent =
					dataLive &&
					now - this.lastChange > (this.opts.silenceMs ?? SILENCE_LIMIT_MS);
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

	dispose(): void {
		this.disposed = true;
		this.seq++;
		this.clearPendingTimer();
	}
}
