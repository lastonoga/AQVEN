/**
 * LlmQueue — platform-wide adaptive concurrency, rate-window, and circuit-breaker
 * queue per provider/model route backed by `p-queue`.
 *
 * Implements `LlmQueuePort` for polymorphic in-process (`LlmQueue`) and distributed
 * Worker Pod (`BrokeredLlmQueue` -> `LlmBroker`) execution.
 */
import PQueue from "p-queue";
import type {
	AcquireOptions,
	CircuitEvent,
	CircuitOptions,
	LlmQueueOptions,
	LlmQueuePort,
	LlmSlotLease,
	RateLimitSignal,
	RouteDetailedStats,
} from "../ports/llm-port";
import { parseRateLimitHeaders } from "./rate-headers";
import { type ResolvedRouteLimit, resolveRouteLimit } from "./route-config";

export type {
	AcquireOptions,
	CircuitEvent,
	CircuitOptions,
	LlmQueueOptions,
	LlmQueuePort,
	LlmSlotLease,
	RateLimitSignal,
	RouteDetailedStats,
};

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

export class LlmQueue implements LlmQueuePort {
	private readonly routes = new Map<string, Route>();
	private readonly activeSlotLeases = new Map<
		string,
		{ key: string; rateLimitReported: boolean }
	>();
	private nextLeaseSeq = 0;
	private options: LlmQueueOptions & CircuitOptions;

	constructor(options: LlmQueueOptions & CircuitOptions = {}) {
		this.options = { ...options };
	}

	/** Live hot-reload of route concurrency limits from `aqven.config.ts`. */
	updateOptions(nextOptions: LlmQueueOptions & CircuitOptions): void {
		this.options = {
			...nextOptions,
			...(nextOptions.onEvent === undefined && this.options.onEvent
				? { onEvent: this.options.onEvent }
				: {}),
		};
		for (const [key, route] of this.routes.entries()) {
			const prevStrategy = route.limit.strategy;
			const nextLimit = resolveRouteLimit(this.options, key);
			route.limit = nextLimit;
			if (nextLimit.strategy === "fixed" || nextLimit.strategy === "max") {
				route.pqueue.concurrency = nextLimit.capacity;
				route.softCeiling = undefined;
			} else if (prevStrategy !== "auto") {
				route.pqueue.concurrency = nextLimit.initialCapacity;
				route.softCeiling = undefined;
				route.successCredit = 0;
				route.ceilingProbeCredit = 0;
			} else {
				if (route.softCeiling !== undefined) {
					route.softCeiling = Math.min(
						route.softCeiling,
						nextLimit.maxCapacity,
					);
				}
				const ceiling = route.softCeiling ?? nextLimit.maxCapacity;
				const clamped = Math.min(
					Math.max(1, route.pqueue.concurrency),
					ceiling,
				);
				route.pqueue.concurrency =
					route.softCeiling === undefined && clamped < nextLimit.initialCapacity
						? nextLimit.initialCapacity
						: clamped;
			}
			this.syncRouteGate(route);
		}
	}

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
		const now = performance.now();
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
		const now = performance.now();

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
				const delay = Math.max(1, Math.ceil(route.cooldownUntil - now));
				route.cooldownTimer = setTimeout(() => {
					route.cooldownTimer = undefined;
					if (performance.now() >= route.cooldownUntil - 2) {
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
					const delay = Math.max(1, Math.ceil(circuit.nextProbeAt - now));
					circuit.pumpTimer = setTimeout(() => {
						circuit.pumpTimer = undefined;
						if (performance.now() >= circuit.nextProbeAt - 2) {
							circuit.nextProbeAt = performance.now();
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

	/** `LlmQueuePort` lease-based slot acquisition with wait timing and idempotent outcome release. */
	async acquireSlot(
		key: string,
		options?: AcquireOptions,
	): Promise<LlmSlotLease> {
		const queuedAtMono = performance.now();
		const rawRelease = await this.acquire(key, options);
		const queueWaitMs = Math.max(
			0,
			Math.round(performance.now() - queuedAtMono),
		);
		const maxQuotaWaitMs = this.maxQuotaWaitMsOf(key);
		const leaseId = `inproc-${++this.nextLeaseSeq}`;
		const leaseState = { key, rateLimitReported: false };
		this.activeSlotLeases.set(leaseId, leaseState);
		let released = false;
		return {
			leaseId,
			queueWaitMs,
			maxQuotaWaitMs,
			release: (outcome) => {
				if (released) return;
				released = true;
				this.activeSlotLeases.delete(leaseId);
				rawRelease();
				if (!leaseState.rateLimitReported) {
					this.reportOutcome(
						key,
						outcome?.failureClass,
						outcome?.responseHeaders,
					);
				} else {
					this.clearProbingAfterRateLimit(key);
				}
			},
		};
	}

	/** Reset half-open probe flag after a rate-limited probe slot releases without touching 5xx state. */
	clearProbingAfterRateLimit(key: string): void {
		const route = this.routes.get(key);
		if (route?.circuit.probing) {
			route.circuit.probing = false;
			this.syncRouteGate(route);
		}
	}

	/** Reset half-open probe flag when an abandoned worker lease is reclaimed on pod crash/exit. */
	releaseAbandonedSlot(key: string): void {
		const route = this.routes.get(key);
		if (route?.circuit.open && route.circuit.probing && route.inFlight === 0) {
			route.circuit.probing = false;
			this.syncRouteGate(route);
		}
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
	 * multiplicative decrease (`x0.7`) debounced once per cooldown epoch; in `"max"`
	 * and `"fixed"` modes, concurrency is unchanged.
	 */
	reportRateLimit(
		key: string,
		signal?: RateLimitSignal,
		leaseId?: string,
	): number {
		if (leaseId !== undefined) {
			const active = this.activeSlotLeases.get(leaseId);
			if (active) active.rateLimitReported = true;
		}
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
		const now = performance.now();
		const alreadyCoolingDown = route.cooldownUntil > now;

		// Debounce AIMD multiplicative decrease to at most ONCE per cooldown epoch so
		// sibling requests already in flight when a 429 hits do not collapse concurrency
		// N times in a row on the same burst.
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
				if (wasProbing || performance.now() >= route.cooldownUntil) {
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
			circuit.nextProbeAt = performance.now() + circuit.cooldownMs;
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
			circuit.nextProbeAt = performance.now() + circuit.cooldownMs;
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
		const now = performance.now();
		return [...this.routes.entries()].map(([key, route]) => {
			const rateCooldownRem = Math.max(
				0,
				Math.round(route.cooldownUntil - now),
			);
			const circuitCooldownRem = route.circuit.open
				? Math.max(0, Math.round(route.circuit.nextProbeAt - now))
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
