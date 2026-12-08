/**
 * LlmQueue — platform-wide adaptive concurrency, rate-window, and circuit-breaker
 * queue per provider/model route backed by `p-queue`.
 *
 * Every LLM and embedding call acquires a slot per route (`provider|model`).
 * Supports three route strategies:
 * - `"auto"`: AIMD concurrency control + proactive rate-limit header pausing
 * - `"max"`: full target concurrency, window-pause on 429/exhaustion without reducing concurrency, head-of-line (`priority: 1`) 429 replay
 * - `"fixed"`: deterministic fixed concurrency cap
 */
import PQueue from "p-queue";

export type RouteStrategy = "auto" | "max" | "fixed";

export interface RouteLimit {
	/**
	 * Concurrency governance strategy:
	 * - "auto": adaptive AIMD + proactive provider rate-limit header tracking
	 * - "max": immediately saturates maxCapacity / rate window, pauses route until reset on 429/exhaustion without reducing concurrency, and replays 429s head-of-line
	 * - "fixed": strict fixed concurrency = capacity (default when explicit `capacity` is given without `strategy` or `maxCapacity`)
	 */
	strategy?: RouteStrategy;
	/** Fixed concurrency cap (or legacy cap when strategy is omitted). */
	capacity?: number;
	/** Starting concurrency for "auto" (default: capacity ?? 4). */
	initialCapacity?: number;
	/** Upper concurrency ceiling for "auto" (default: 16) and target concurrency for "max" (default: capacity ?? 32). */
	maxCapacity?: number;
	/** Max requests per minute (sliding window via PQueue `interval: 60_000, intervalCap: ratePerMinute, strict: true` when defined). */
	ratePerMinute?: number;
	/** Max cumulative wait time for 429 quota windows on a single request before giving up (default: 30 * 60_000 ms). */
	maxQuotaWaitMs?: number;
	/** Clean calls required per +1 concurrency step in "auto" AIMD (default: 8). */
	increaseEvery?: number;
}

export interface AcquireOptions {
	/** Priority in PQueue: 0 = normal FIFO (default), >=1 = head-of-line retry after 429. */
	priority?: number;
	signal?: AbortSignal;
}

export interface RateLimitSignal {
	retryAfterMs?: number;
	responseHeaders?: Record<string, string>;
}

export interface RouteDetailedStats {
	key: string;
	strategy: RouteStrategy;
	inFlight: number;
	capacity: number;
	maxCapacity: number;
	queued: number;
	state: "active" | "cooling_down" | "circuit_open";
	cooldownRemainingMs: number;
	windowRemaining?: number;
}

export interface LlmQueueOptions {
	/** Default limit when neither a route nor a provider rule matches. */
	defaultLimit?: RouteLimit;
	/** Per-provider rules; nested model entries narrow the provider limit. */
	providers?: Record<
		string,
		RouteLimit & { models?: Record<string, RouteLimit> }
	>;
}

export interface CircuitOptions {
	/** Consecutive transient upstream failures before opening the circuit (default 3). */
	failuresToOpen?: number;
	/** Initial cooldown before a health probe / fallback 429 pause, in ms. */
	baseCooldownMs?: number;
	/** Maximum cooldown cap, in ms (default 5 min). */
	maxCooldownMs?: number;
	/** Circuit state callback for journal/metrics. */
	onEvent?: (event: CircuitEvent) => void;
}

export interface CircuitEvent {
	route: string;
	state: "opened" | "half_open" | "closed";
	consecutiveFailures: number;
	cooldownMs: number;
	at: number;
}

export interface ResolvedRouteLimit {
	strategy: RouteStrategy;
	capacity: number;
	initialCapacity: number;
	maxCapacity: number;
	ratePerMinute?: number;
	maxQuotaWaitMs: number;
	increaseEvery: number;
}

export interface ParsedRateLimitHeaders {
	retryAfterMs?: number;
	remainingRequests?: number;
	resetRequestsMs?: number;
}

interface Route {
	key: string;
	limit: ResolvedRouteLimit;
	pqueue: PQueue;
	inFlight: number;
	/** AIMD state for `"auto"` strategy. */
	successCredit: number;
	ceilingProbeCredit: number;
	softCeiling?: number;
	/** Active 429 / proactive rate-window pause deadline (epoch ms, 0 when inactive). */
	cooldownUntil: number;
	cooldownTimer?: NodeJS.Timeout;
	lastWindowRemaining?: number;
	/** 5xx / transient upstream fault circuit breaker. */
	circuit: {
		open: boolean;
		consecutiveFailures: number;
		cooldownMs: number;
		nextProbeAt: number;
		probing: boolean;
		pumpTimer?: NodeJS.Timeout;
	};
}

const DEFAULT_MAX_QUOTA_WAIT_MS = 30 * 60_000;
const DEFAULT_INCREASE_EVERY = 8;
const DEFAULT_CIRCUIT_BASE_COOLDOWN_MS = 15_000;
const DEFAULT_RATE_LIMIT_FALLBACK_MS = 5_000;
const DEFAULT_MAX_COOLDOWN_MS = 300_000;
const RESET_WINDOW_JITTER_MS = 75;

const UPSTREAM_CIRCUIT_CLASSES = new Set([
	"provider_unavailable",
	"upstream_error",
	"timeout",
	"network",
]);

const GO_DURATION_RE =
	/^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?(?:(\d+(?:\.\d+)?)(?:us|\u00b5s))?$/i;

function clampPositiveInt(value: number | undefined, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
		return fallback;
	}
	return Math.max(1, Math.floor(value));
}

function parseDurationStringMs(raw: string): number | undefined {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return undefined;
	const match = GO_DURATION_RE.exec(trimmed);
	if (!match) return undefined;
	const [, hours, mins, secs, millis, micros] = match;
	if (
		hours === undefined &&
		mins === undefined &&
		secs === undefined &&
		millis === undefined &&
		micros === undefined
	) {
		return undefined;
	}
	const totalMs =
		(hours ? Number(hours) * 3_600_000 : 0) +
		(mins ? Number(mins) * 60_000 : 0) +
		(secs ? Number(secs) * 1_000 : 0) +
		(millis ? Number(millis) : 0) +
		(micros ? Number(micros) / 1_000 : 0);
	return Number.isFinite(totalMs) && totalMs >= 0
		? Math.ceil(totalMs)
		: undefined;
}

function parseResetValueMs(raw: string, now: number): number | undefined {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return undefined;

	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		const num = Number(trimmed);
		if (!Number.isFinite(num) || num < 0) return undefined;
		if (num >= 1e12) {
			return Math.max(0, Math.ceil(num - now));
		}
		if (num >= 1e9) {
			return Math.max(0, Math.ceil(num * 1_000 - now));
		}
		return Math.max(0, Math.ceil(num * 1_000));
	}

	const durationMs = parseDurationStringMs(trimmed);
	if (durationMs !== undefined) return durationMs;

	const parsedDate = Date.parse(trimmed);
	if (Number.isFinite(parsedDate)) {
		return Math.max(0, Math.ceil(parsedDate - now));
	}
	return undefined;
}

function parseRetryAfterValueMs(raw: string, now: number): number | undefined {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return undefined;

	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		const seconds = Number(trimmed);
		return Number.isFinite(seconds) && seconds >= 0
			? Math.ceil(seconds * 1_000)
			: undefined;
	}

	const durationMs = parseDurationStringMs(trimmed);
	if (durationMs !== undefined) return durationMs;

	const parsedDate = Date.parse(trimmed);
	if (Number.isFinite(parsedDate)) {
		return Math.max(0, Math.ceil(parsedDate - now));
	}
	return undefined;
}

/** Case-insensitively parse standard and provider-specific rate-limit response headers. */
export function parseRateLimitHeaders(
	headers?: Record<string, string>,
	now = Date.now(),
): ParsedRateLimitHeaders {
	if (!headers || typeof headers !== "object") return {};
	const lower = new Map<string, string>();
	for (const [key, value] of Object.entries(headers)) {
		if (typeof value === "string") {
			lower.set(key.toLowerCase(), value);
		}
	}

	let retryAfterMs: number | undefined;
	const rawRetryAfterMs = lower.get("retry-after-ms");
	if (rawRetryAfterMs !== undefined) {
		const parsed = Number(rawRetryAfterMs.trim());
		if (Number.isFinite(parsed) && parsed >= 0) {
			retryAfterMs = Math.ceil(parsed);
		}
	}
	if (retryAfterMs === undefined) {
		const rawRetryAfter = lower.get("retry-after");
		if (rawRetryAfter !== undefined) {
			retryAfterMs = parseRetryAfterValueMs(rawRetryAfter, now);
		}
	}

	let remainingRequests: number | undefined;
	for (const headerName of [
		"x-ratelimit-remaining-requests",
		"anthropic-ratelimit-requests-remaining",
		"x-ratelimit-remaining",
	]) {
		const raw = lower.get(headerName);
		if (raw === undefined) continue;
		const parsed = Number(raw.trim());
		if (Number.isFinite(parsed) && parsed >= 0) {
			remainingRequests = Math.floor(parsed);
			break;
		}
	}

	let resetRequestsMs: number | undefined;
	for (const headerName of [
		"x-ratelimit-reset-requests",
		"anthropic-ratelimit-requests-reset",
		"x-ratelimit-reset",
	]) {
		const raw = lower.get(headerName);
		if (raw === undefined) continue;
		const parsed = parseResetValueMs(raw, now);
		if (parsed !== undefined) {
			resetRequestsMs = parsed;
			break;
		}
	}

	return {
		...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
		...(remainingRequests !== undefined ? { remainingRequests } : {}),
		...(resetRequestsMs !== undefined ? { resetRequestsMs } : {}),
	};
}

export function routeKeyOf(input: {
	provider?: string;
	model?: string;
}): string {
	return `${input.provider ?? "default"}|${input.model ?? "unknown"}`;
}

function inferLayerStrategy(
	rule: RouteLimit | undefined,
): RouteStrategy | undefined {
	if (!rule) return undefined;
	if (rule.strategy !== undefined) return rule.strategy;
	if (rule.capacity !== undefined && rule.maxCapacity === undefined) {
		return "fixed";
	}
	if (rule.initialCapacity !== undefined || rule.maxCapacity !== undefined) {
		return "auto";
	}
	return undefined;
}

function hasCapacityOverride(rule: RouteLimit | undefined): boolean {
	return (
		rule !== undefined &&
		(rule.capacity !== undefined ||
			rule.initialCapacity !== undefined ||
			rule.maxCapacity !== undefined)
	);
}

/**
 * Cascading specificity order: `provider+model -> provider -> defaultLimit -> fallback`.
 * Child rules override strategy and capacity bounds when specified while inheriting
 * orthogonal route policies (`ratePerMinute`, `maxQuotaWaitMs`, `increaseEvery`,
 * and `strategy` when the child only tunes orthogonal knobs).
 */
export function resolveRouteLimit(
	options: LlmQueueOptions,
	key: string,
): ResolvedRouteLimit {
	const sepIndex = key.indexOf("|");
	const provider = sepIndex >= 0 ? key.slice(0, sepIndex) : key;
	const model = sepIndex >= 0 ? key.slice(sepIndex + 1) : undefined;
	const defaultRule = options.defaultLimit;
	const dotIndex = provider.indexOf(".");
	const vendorPrefix = dotIndex > 0 ? provider.slice(0, dotIndex) : undefined;
	const providerRule =
		options.providers?.[provider] ??
		(vendorPrefix !== undefined
			? options.providers?.[vendorPrefix]
			: undefined);
	const modelRule =
		model && model !== "unknown" ? providerRule?.models?.[model] : undefined;

	const strategy: RouteStrategy =
		inferLayerStrategy(modelRule) ??
		inferLayerStrategy(providerRule) ??
		inferLayerStrategy(defaultRule) ??
		"auto";

	// Resolve capacity bounds from the most specific layer that declares any capacity knob
	// so outer strategy bounds (e.g. defaultLimit.maxCapacity=16) never pollute an inner
	// fixed override (e.g. modelRule={ capacity: 2 }), while allowing pure ratePerMinute
	// overrides to inherit outer capacity bounds cleanly.
	const capSource: RouteLimit = hasCapacityOverride(modelRule)
		? (modelRule as RouteLimit)
		: hasCapacityOverride(providerRule)
			? (providerRule as RouteLimit)
			: (defaultRule ?? {});

	let initialCapacity: number;
	let maxCapacity: number;
	let capacity: number;

	if (strategy === "fixed") {
		capacity = clampPositiveInt(
			capSource.capacity ?? capSource.maxCapacity ?? capSource.initialCapacity,
			8,
		);
		initialCapacity = capacity;
		maxCapacity = capacity;
	} else if (strategy === "max") {
		capacity = clampPositiveInt(
			capSource.maxCapacity ?? capSource.capacity,
			32,
		);
		initialCapacity = capacity;
		maxCapacity = capacity;
	} else {
		initialCapacity = clampPositiveInt(
			capSource.initialCapacity ?? capSource.capacity,
			4,
		);
		maxCapacity = Math.max(
			initialCapacity,
			clampPositiveInt(capSource.maxCapacity, 16),
		);
		capacity = initialCapacity;
	}

	const rawRatePerMinute =
		modelRule?.ratePerMinute ??
		providerRule?.ratePerMinute ??
		defaultRule?.ratePerMinute;
	const ratePerMinute =
		typeof rawRatePerMinute === "number" &&
		Number.isFinite(rawRatePerMinute) &&
		rawRatePerMinute >= 1
			? Math.floor(rawRatePerMinute)
			: undefined;

	const rawMaxQuotaWaitMs =
		modelRule?.maxQuotaWaitMs ??
		providerRule?.maxQuotaWaitMs ??
		defaultRule?.maxQuotaWaitMs;
	const maxQuotaWaitMs =
		typeof rawMaxQuotaWaitMs === "number" &&
		Number.isFinite(rawMaxQuotaWaitMs) &&
		rawMaxQuotaWaitMs >= 0
			? Math.floor(rawMaxQuotaWaitMs)
			: DEFAULT_MAX_QUOTA_WAIT_MS;

	const rawIncreaseEvery =
		modelRule?.increaseEvery ??
		providerRule?.increaseEvery ??
		defaultRule?.increaseEvery;
	const increaseEvery = clampPositiveInt(
		rawIncreaseEvery,
		DEFAULT_INCREASE_EVERY,
	);

	return {
		strategy,
		capacity,
		initialCapacity,
		maxCapacity,
		...(ratePerMinute !== undefined ? { ratePerMinute } : {}),
		maxQuotaWaitMs,
		increaseEvery,
	};
}

export class LlmQueue {
	private readonly routes = new Map<string, Route>();

	constructor(
		private readonly options: LlmQueueOptions & CircuitOptions = {},
	) {}

	private emit(event: CircuitEvent): void {
		this.options.onEvent?.(event);
	}

	private route(key: string): Route {
		let route = this.routes.get(key);
		if (!route) {
			const limit = resolveRouteLimit(this.options, key);
			const pqueue = new PQueue({
				concurrency: limit.capacity,
				...(limit.ratePerMinute !== undefined
					? {
							interval: 60_000,
							intervalCap: limit.ratePerMinute,
							strict: true,
						}
					: {}),
			});
			const created: Route = {
				key,
				limit,
				pqueue,
				inFlight: 0,
				successCredit: 0,
				ceilingProbeCredit: 0,
				cooldownUntil: 0,
				circuit: {
					open: false,
					consecutiveFailures: 0,
					cooldownMs:
						this.options.baseCooldownMs ?? DEFAULT_CIRCUIT_BASE_COOLDOWN_MS,
					nextProbeAt: 0,
					probing: false,
				},
			};
			const syncRefs = () => this.syncTimerRefs(created);
			pqueue.addEventListener("add", syncRefs);
			pqueue.addEventListener("active", syncRefs);
			pqueue.addEventListener("next", syncRefs);
			pqueue.addEventListener("empty", syncRefs);
			this.routes.set(key, created);
			route = created;
		}
		return route;
	}

	/**
	 * Keep cooldown/circuit timers referenced only while tasks are waiting in queue,
	 * so waiting callers keep Node alive while idle cooldowns never block process exit.
	 */
	private syncTimerRefs(route: Route): void {
		const hasWaiters = route.pqueue.size > 0;
		if (route.cooldownTimer) {
			if (hasWaiters) route.cooldownTimer.ref?.();
			else route.cooldownTimer.unref?.();
		}
		if (route.circuit.pumpTimer) {
			if (hasWaiters) route.circuit.pumpTimer.ref?.();
			else route.circuit.pumpTimer.unref?.();
		}
	}

	private applyCooldownPause(route: Route, waitMs: number): void {
		if (!Number.isFinite(waitMs) || waitMs <= 0) return;
		const now = Date.now();
		const targetUntil = now + Math.ceil(waitMs);
		if (targetUntil > route.cooldownUntil) {
			route.cooldownUntil = targetUntil;
			if (route.cooldownTimer) {
				clearTimeout(route.cooldownTimer);
				route.cooldownTimer = undefined;
			}
		}
		this.syncRouteGate(route);
	}

	private syncRouteGate(route: Route): void {
		const now = Date.now();

		if (route.cooldownUntil > 0 && now >= route.cooldownUntil) {
			route.cooldownUntil = 0;
			if (route.cooldownTimer) {
				clearTimeout(route.cooldownTimer);
				route.cooldownTimer = undefined;
			}
		}

		if (route.cooldownUntil > now) {
			route.pqueue.pause();
			if (!route.cooldownTimer) {
				const delay = Math.max(1, route.cooldownUntil - now);
				route.cooldownTimer = setTimeout(() => {
					route.cooldownTimer = undefined;
					if (Date.now() >= route.cooldownUntil - 2) {
						route.cooldownUntil = 0;
					}
					this.syncRouteGate(route);
				}, delay);
			}
			this.syncTimerRefs(route);
			return;
		}

		const circuit = route.circuit;
		if (circuit.open) {
			if (circuit.probing) {
				route.pqueue.pause();
				if (circuit.pumpTimer) {
					clearTimeout(circuit.pumpTimer);
					circuit.pumpTimer = undefined;
				}
				return;
			}
			if (now < circuit.nextProbeAt) {
				route.pqueue.pause();
				if (!circuit.pumpTimer) {
					const delay = Math.max(1, circuit.nextProbeAt - now);
					circuit.pumpTimer = setTimeout(() => {
						circuit.pumpTimer = undefined;
						if (Date.now() >= circuit.nextProbeAt - 2) {
							circuit.nextProbeAt = Date.now();
						}
						this.syncRouteGate(route);
					}, delay);
				}
				this.syncTimerRefs(route);
				return;
			}
			if (circuit.pumpTimer) {
				clearTimeout(circuit.pumpTimer);
				circuit.pumpTimer = undefined;
			}
			if (route.pqueue.size > 0) {
				route.pqueue.start();
			} else {
				route.pqueue.pause();
			}
			return;
		}

		route.pqueue.start();
	}

	/**
	 * Enqueue and wait for a slot (FIFO within priority; higher `priority` runs first).
	 * Resolves with `release()` — invoke it once when the call settles.
	 */
	acquire(key: string, options?: AcquireOptions): Promise<() => void> {
		if (options?.signal?.aborted) {
			return Promise.reject(
				options.signal.reason ??
					new DOMException("The operation was aborted.", "AbortError"),
			);
		}
		const route = this.route(key);
		this.syncRouteGate(route);

		return new Promise<() => void>((resolveAcquire, rejectAcquire) => {
			let waitAbortCleanup: (() => void) | undefined;
			let waitController: AbortController | undefined;
			if (options?.signal) {
				const userSignal = options.signal;
				const controller = new AbortController();
				waitController = controller;
				const onAbort = () => {
					controller.abort(
						userSignal.reason ??
							new DOMException("The operation was aborted.", "AbortError"),
					);
				};
				userSignal.addEventListener("abort", onAbort, { once: true });
				waitAbortCleanup = () => {
					userSignal.removeEventListener("abort", onAbort);
				};
			}

			const taskPromise = route.pqueue.add(
				() =>
					new Promise<void>((resolveSlot) => {
						waitAbortCleanup?.();
						waitAbortCleanup = undefined;

						if (route.circuit.open && !route.circuit.probing) {
							route.circuit.probing = true;
							route.pqueue.pause();
							this.emit({
								route: route.key,
								state: "half_open",
								consecutiveFailures: route.circuit.consecutiveFailures,
								cooldownMs: route.circuit.cooldownMs,
								at: Date.now(),
							});
						}

						route.inFlight += 1;
						let released = false;
						resolveAcquire(() => {
							if (released) return;
							released = true;
							route.inFlight -= 1;
							resolveSlot();
						});
					}),
				{
					priority: options?.priority ?? 0,
					...(waitController ? { signal: waitController.signal } : {}),
				},
			);

			this.syncRouteGate(route);

			taskPromise.catch((err) => {
				waitAbortCleanup?.();
				waitAbortCleanup = undefined;
				this.syncTimerRefs(route);
				rejectAcquire(err);
			});
		});
	}

	/**
	 * Track provider rate-limit headers; in `"auto"` and `"max"` modes, proactively
	 * pause the route when remaining requests drop to 0 with a positive reset window.
	 */
	reportHeaders(key: string, headers?: Record<string, string>): void {
		if (!headers) return;
		const route = this.route(key);
		const parsed = parseRateLimitHeaders(headers);
		if (parsed.remainingRequests !== undefined) {
			route.lastWindowRemaining = parsed.remainingRequests;
		}
		if (
			(route.limit.strategy === "auto" || route.limit.strategy === "max") &&
			parsed.remainingRequests !== undefined &&
			parsed.remainingRequests <= 0
		) {
			const resetMs = parsed.resetRequestsMs ?? parsed.retryAfterMs;
			if (resetMs !== undefined && resetMs > 0) {
				const maxCooldown =
					this.options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS;
				this.applyCooldownPause(route, Math.min(maxCooldown, resetMs));
			}
		}
	}

	/**
	 * Handle a 429 rate-limit signal: pause the route until the retry/reset window
	 * expires without opening the 5xx circuit breaker. In `"auto"` mode, applies
	 * multiplicative decrease (`×0.7`) and records a soft plateau; in `"max"` and
	 * `"fixed"` modes, concurrency is unchanged.
	 */
	reportRateLimit(key: string, signal?: RateLimitSignal): number {
		const route = this.route(key);
		const maxCooldown = this.options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS;
		const parsed = parseRateLimitHeaders(signal?.responseHeaders);
		if (parsed.remainingRequests !== undefined) {
			route.lastWindowRemaining = parsed.remainingRequests;
		}

		let rawWaitMs: number;
		if (
			signal?.retryAfterMs !== undefined &&
			Number.isFinite(signal.retryAfterMs) &&
			signal.retryAfterMs > 0
		) {
			rawWaitMs = Math.ceil(signal.retryAfterMs);
		} else if (parsed.retryAfterMs !== undefined && parsed.retryAfterMs > 0) {
			rawWaitMs = parsed.retryAfterMs;
		} else if (
			parsed.resetRequestsMs !== undefined &&
			parsed.resetRequestsMs > 0
		) {
			rawWaitMs = parsed.resetRequestsMs + RESET_WINDOW_JITTER_MS;
		} else {
			rawWaitMs = this.options.baseCooldownMs ?? DEFAULT_RATE_LIMIT_FALLBACK_MS;
		}

		const waitMs = Math.max(1, Math.min(maxCooldown, rawWaitMs));
		const now = Date.now();
		const alreadyCoolingDown = route.cooldownUntil > now;

		// Debounce AIMD multiplicative decrease to at most ONCE per cooldown epoch so
		// 10 sibling requests already in flight when a 429 hits do not collapse concurrency
		// 10 times in a row (10 -> 7 -> 4 -> 2 -> 1) on the same burst.
		if (route.limit.strategy === "auto" && !alreadyCoolingDown) {
			const currentBeforeDrop = route.pqueue.concurrency;
			const reduced = Math.max(1, Math.floor(currentBeforeDrop * 0.7));
			route.pqueue.concurrency = reduced;
			route.softCeiling = Math.max(1, currentBeforeDrop - 1);
			route.successCredit = 0;
			route.ceilingProbeCredit = 0;
		}

		this.applyCooldownPause(route, waitMs);
		return waitMs;
	}

	/** Report call outcome to the flow controller and 5xx circuit breaker. */
	reportOutcome(
		key: string,
		failureClass?: string,
		responseHeaders?: Record<string, string>,
	): void {
		const route = this.route(key);
		const circuit = route.circuit;

		if (failureClass === "rate_limited") {
			circuit.probing = false;
			this.reportRateLimit(key, { responseHeaders });
			return;
		}

		const transientUpstream =
			failureClass !== undefined && UPSTREAM_CIRCUIT_CLASSES.has(failureClass);

		if (!transientUpstream) {
			const wasProbing = circuit.probing;
			if (circuit.open || circuit.consecutiveFailures > 0) {
				const wasOpen = circuit.open;
				if (circuit.pumpTimer) {
					clearTimeout(circuit.pumpTimer);
					circuit.pumpTimer = undefined;
				}
				circuit.open = false;
				circuit.nextProbeAt = 0;
				circuit.consecutiveFailures = 0;
				circuit.cooldownMs =
					this.options.baseCooldownMs ?? DEFAULT_CIRCUIT_BASE_COOLDOWN_MS;
				if (wasOpen) {
					this.emit({
						route: key,
						state: "closed",
						consecutiveFailures: 0,
						cooldownMs: circuit.cooldownMs,
						at: Date.now(),
					});
				}
			}
			circuit.probing = false;

			if (!failureClass) {
				if (wasProbing || Date.now() >= route.cooldownUntil) {
					route.cooldownUntil = 0;
					if (route.cooldownTimer) {
						clearTimeout(route.cooldownTimer);
						route.cooldownTimer = undefined;
					}
				}
				this.reportHeaders(key, responseHeaders);

				if (route.limit.strategy === "auto") {
					const ceiling = route.softCeiling ?? route.limit.maxCapacity;
					if (route.pqueue.concurrency < ceiling) {
						route.successCredit += 1;
						if (route.successCredit >= route.limit.increaseEvery) {
							route.successCredit = 0;
							route.pqueue.concurrency = Math.min(
								ceiling,
								route.pqueue.concurrency + 1,
							);
						}
					} else if (
						route.softCeiling !== undefined &&
						route.softCeiling < route.limit.maxCapacity
					) {
						route.ceilingProbeCredit += 1;
						if (route.ceilingProbeCredit >= route.limit.increaseEvery * 4) {
							route.ceilingProbeCredit = 0;
							route.softCeiling = Math.min(
								route.limit.maxCapacity,
								route.softCeiling + 1,
							);
							route.pqueue.concurrency = Math.min(
								route.softCeiling,
								route.pqueue.concurrency + 1,
							);
						}
					}
				}
			}

			this.syncRouteGate(route);
			return;
		}

		circuit.probing = false;
		circuit.consecutiveFailures += 1;
		if (
			!circuit.open &&
			circuit.consecutiveFailures >= (this.options.failuresToOpen ?? 3)
		) {
			if (circuit.pumpTimer) {
				clearTimeout(circuit.pumpTimer);
				circuit.pumpTimer = undefined;
			}
			circuit.open = true;
			circuit.nextProbeAt = Date.now() + circuit.cooldownMs;
			this.emit({
				route: key,
				state: "opened",
				consecutiveFailures: circuit.consecutiveFailures,
				cooldownMs: circuit.cooldownMs,
				at: Date.now(),
			});
			this.syncRouteGate(route);
		} else if (circuit.open) {
			if (circuit.pumpTimer) {
				clearTimeout(circuit.pumpTimer);
				circuit.pumpTimer = undefined;
			}
			circuit.cooldownMs = Math.min(
				circuit.cooldownMs * 2,
				this.options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS,
			);
			circuit.nextProbeAt = Date.now() + circuit.cooldownMs;
			this.syncRouteGate(route);
		}
	}

	/** Await backpressure relief on a single route or across all saturated routes. */
	async waitForBackpressure(key?: string): Promise<void> {
		if (key !== undefined) {
			const route = this.routes.get(key);
			if (route && (route.pqueue.isSaturated || route.pqueue.isPaused)) {
				await route.pqueue.onSizeLessThan(
					Math.max(1, route.pqueue.concurrency),
				);
			}
			return;
		}

		const saturated = [...this.routes.values()].filter(
			(route) =>
				(route.pqueue.isSaturated || route.pqueue.isPaused) &&
				route.pqueue.size >= Math.max(1, route.pqueue.concurrency),
		);
		if (saturated.length > 0) {
			await Promise.all(
				saturated.map((route) =>
					route.pqueue.onSizeLessThan(Math.max(1, route.pqueue.concurrency)),
				),
			);
		}
	}

	/** Max cumulative quota-window wait budget for 429 retries on `key` (ms). */
	maxQuotaWaitMsOf(key: string): number {
		const existing = this.routes.get(key);
		if (existing) return existing.limit.maxQuotaWaitMs;
		return resolveRouteLimit(this.options, key).maxQuotaWaitMs;
	}

	/** Compact route snapshot for backward-compatible metrics and tests. */
	stats(): Array<{
		key: string;
		inFlight: number;
		capacity: number;
		queued: number;
	}> {
		return [...this.routes.entries()].map(([key, route]) => ({
			key,
			inFlight: route.inFlight,
			capacity: route.pqueue.concurrency,
			queued: route.pqueue.size,
		}));
	}

	/** Extended route snapshot including strategy, ceiling, cooldown, and header state. */
	detailedStats(): RouteDetailedStats[] {
		const now = Date.now();
		return [...this.routes.entries()].map(([key, route]) => {
			const rateCooldownRem = Math.max(0, route.cooldownUntil - now);
			const circuitCooldownRem = route.circuit.open
				? Math.max(0, route.circuit.nextProbeAt - now)
				: 0;
			const state: RouteDetailedStats["state"] = route.circuit.open
				? "circuit_open"
				: rateCooldownRem > 0
					? "cooling_down"
					: "active";
			const cooldownRemainingMs = route.circuit.open
				? Math.max(circuitCooldownRem, rateCooldownRem)
				: rateCooldownRem;
			return {
				key,
				strategy: route.limit.strategy,
				inFlight: route.inFlight,
				capacity: route.pqueue.concurrency,
				maxCapacity: route.limit.maxCapacity,
				queued: route.pqueue.size,
				state,
				cooldownRemainingMs,
				...(route.lastWindowRemaining !== undefined
					? { windowRemaining: route.lastWindowRemaining }
					: {}),
			};
		});
	}
}
