/**
 * LlmQueue — the platform-wide FIFO throttle for LLM calls (owner decision
 * 2026-11-20: "there must be a queue: a request enters the queue and starts
 * running as soon as capacity frees up").
 *
 * Every LLM call passes through the model layer (timedModel), which acquires
 * a slot here per ROUTE (provider/model). Callers never see the queue: a
 * request enqueues, and when capacity frees it is granted IN ORDER (FIFO —
 * no stack jumps). Two layers compose: the workflow's andForEach
 * concurrency pushes work in; the queue admits it by provider capacity —
 * that is what keeps a loaded provider (DeepInfra 500 storms) from being
 * hammered by our own parallelism.
 */

export interface RouteLimit {
	/** Max concurrent calls per route. */
	capacity?: number;
	/** Max requests per minute (sliding window); unlimited when omitted. */
	ratePerMinute?: number;
}

export interface LlmQueueOptions {
	/** Default limit when neither a route nor a provider rule matches
	 * (default: capacity 8, no rate limit). */
	defaultLimit?: RouteLimit;
	/** Per-provider rules; nested model entries narrow the provider limit. */
	providers?: Record<
		string,
		RouteLimit & { models?: Record<string, RouteLimit> }
	>;
}

interface Route {
	limit: { capacity: number; ratePerMinute?: number };
	inFlight: number;
	window: number[]; // timestamps of recent calls (sliding window)
	windowTimer?: NodeJS.Timeout;
	fifo: Array<() => void>;
	/** Circuit breaker: provider down -> queue pauses, no requests are sent. */
	circuit: {
		open: boolean;
		consecutiveFailures: number;
		cooldownMs: number;
		nextProbeAt: number;
		probing: boolean;
		pumpTimer?: NodeJS.Timeout;
	};
}

export interface CircuitOptions {
	/** Consecutive transient failures before opening the circuit (default 3). */
	failuresToOpen?: number;
	/** Initial cooldown before a health probe, in ms (default 15_000). */
	baseCooldownMs?: number;
	/** Maximum cooldown cap, in ms (default 5 min). */
	maxCooldownMs?: number;
	/** Circuit state callback for journal/metrics. */
	onEvent?: (event: CircuitEvent) => void;
}

export function routeKeyOf(input: {
	provider?: string;
	model?: string;
}): string {
	return `${input.provider ?? "default"}|${input.model ?? "unknown"}`;
}

/** Specificity order: provider+model -> provider -> defaultLimit. */
export function resolveRouteLimit(
	options: LlmQueueOptions,
	key: string,
): { capacity: number; ratePerMinute?: number } {
	const fallback = { capacity: 8, ratePerMinute: undefined };
	const [provider, model] = key.split("|");
	const providerRule = options.providers?.[provider];
	const modelRule =
		model && model !== "unknown"
			? providerRule?.models?.[
					`${provider ? "" : ""}${key.slice(provider.length + 1)}`
				]
			: undefined;
	const base = modelRule ?? providerRule ?? options.defaultLimit ?? fallback;
	return {
		capacity: base.capacity ?? 8,
		...(base.ratePerMinute !== undefined
			? { ratePerMinute: base.ratePerMinute }
			: {}),
	};
}

const TRANSIENT_CLASSES = new Set([
	"provider_unavailable",
	"upstream_error",
	"timeout",
	"network",
	"rate_limited",
]);

export interface CircuitEvent {
	route: string;
	state: "opened" | "half_open" | "closed";
	consecutiveFailures: number;
	cooldownMs: number;
	at: number;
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
			route = {
				limit: resolveRouteLimit(this.options, key),
				inFlight: 0,
				window: [],
				fifo: [],
				circuit: {
					open: false,
					consecutiveFailures: 0,
					cooldownMs: this.options.baseCooldownMs ?? 15_000,
					nextProbeAt: 0,
					probing: false,
				},
			};
			this.routes.set(key, route);
		}
		return route;
	}

	private windowOk(route: Route, now: number): boolean {
		if (route.limit.ratePerMinute === undefined) return true;
		const cutoff = now - 60_000;
		route.window = route.window.filter((t) => t > cutoff);
		return route.window.length < route.limit.ratePerMinute;
	}

	private canGrant(route: Route, now: number): boolean {
		if (route.circuit.open) {
			// Circuit is open: admit only ONE health probe after cooldown
			// (half-open). Remaining requests stay in FIFO rather than hitting
			// a failing provider.
			if (route.circuit.probing || now < route.circuit.nextProbeAt) {
				return false;
			}
			route.circuit.probing = true;
			this.emit({
				route: "",
				state: "half_open",
				consecutiveFailures: route.circuit.consecutiveFailures,
				cooldownMs: route.circuit.cooldownMs,
				at: now,
			});
			return true;
		}
		return route.inFlight < route.limit.capacity && this.windowOk(route, now);
	}

	/** A pending Promise does not keep Node alive. Keep the cooldown referenced
	 * while callers wait in FIFO, but let an idle process exit naturally. */
	private scheduleCircuitPump(route: Route): void {
		const circuit = route.circuit;
		if (!circuit.open || circuit.probing) return;
		if (circuit.pumpTimer) {
			if (route.fifo.length > 0) circuit.pumpTimer.ref?.();
			else circuit.pumpTimer.unref?.();
			return;
		}
		const waitMs = Math.max(1, circuit.nextProbeAt - Date.now() + 5);
		const timer = setTimeout(() => {
			circuit.pumpTimer = undefined;
			this.pump(route);
		}, waitMs);
		circuit.pumpTimer = timer;
		if (route.fifo.length === 0) timer.unref?.();
	}

	/**
	 * Enqueue and wait for a slot (FIFO). Resolves with release() — call it
	 * exactly once when the call settles; the next waiting request is then
	 * granted immediately.
	 */
	acquire(key: string): Promise<() => void> {
		const route = this.route(key);
		return new Promise((resolve) => {
			const grant = () => {
				route.inFlight += 1;
				if (route.limit.ratePerMinute !== undefined) {
					route.window.push(Date.now());
				}
				let released = false;
				resolve(() => {
					if (released) return;
					released = true;
					route.inFlight -= 1;
					this.pump(route);
				});
			};
			if (route.fifo.length === 0 && this.canGrant(route, Date.now())) {
				grant();
			} else {
				route.fifo.push(grant);
				this.scheduleCircuitPump(route);
				this.scheduleWindowPump(route);
			}
		});
	}

	/** After release or rate-window shift: grant slots to waiters strictly in FIFO order. */
	private pump(route: Route): void {
		while (route.fifo.length > 0 && this.canGrant(route, Date.now())) {
			const next = route.fifo.shift();
			next?.();
		}
		if (route.fifo.length > 0) {
			this.scheduleCircuitPump(route);
			this.scheduleWindowPump(route);
		} else {
			route.circuit.pumpTimer?.unref?.();
			route.windowTimer?.unref?.();
		}
	}

	/** When blocked only by the rate window, schedule a wakeup once the window shifts. */
	private scheduleWindowPump(route: Route): void {
		// While the circuit is open its cooldown owns the wait. Re-scheduling an
		// already expired rate window would otherwise spin the event loop at 1ms.
		if (route.circuit.open) return;
		if (route.limit.ratePerMinute === undefined) return;
		if (route.window.length < route.limit.ratePerMinute) return;
		const oldest = route.window[0];
		if (oldest === undefined) return;
		if (route.windowTimer) {
			if (route.fifo.length > 0) route.windowTimer.ref?.();
			else route.windowTimer.unref?.();
			return;
		}
		const waitMs = Math.max(1, oldest + 60_000 - Date.now() + 5);
		const timer = setTimeout(() => {
			route.windowTimer = undefined;
			this.pump(route);
		}, waitMs);
		route.windowTimer = timer;
		if (route.fifo.length === 0) timer.unref?.();
	}

	/** Report call outcome to the circuit breaker (error class from the unified registry). */
	reportOutcome(key: string, failureClass?: string): void {
		const route = this.route(key);
		const circuit = route.circuit;
		const transient =
			failureClass !== undefined && TRANSIENT_CLASSES.has(failureClass);
		if (!transient) {
			// Success (or non-transient error): close the circuit and resume the queue.
			if (circuit.open || circuit.consecutiveFailures > 0) {
				const wasOpen = circuit.open;
				if (circuit.pumpTimer) {
					clearTimeout(circuit.pumpTimer);
					circuit.pumpTimer = undefined;
				}
				circuit.open = false;
				circuit.nextProbeAt = 0;
				circuit.consecutiveFailures = 0;
				circuit.cooldownMs = this.options.baseCooldownMs ?? 15_000;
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
			this.pump(route);
			return;
		}
		circuit.probing = false;
		circuit.consecutiveFailures += 1;
		if (
			!circuit.open &&
			circuit.consecutiveFailures >= (this.options.failuresToOpen ?? 3)
		) {
			circuit.open = true;
			circuit.nextProbeAt = Date.now() + circuit.cooldownMs;
			this.emit({
				route: key,
				state: "opened",
				consecutiveFailures: circuit.consecutiveFailures,
				cooldownMs: circuit.cooldownMs,
				at: Date.now(),
			});
			this.scheduleCircuitPump(route);
		} else if (circuit.open) {
			// Health probe failed: double cooldown up to the cap.
			circuit.cooldownMs = Math.min(
				circuit.cooldownMs * 2,
				this.options.maxCooldownMs ?? 300_000,
			);
			circuit.nextProbeAt = Date.now() + circuit.cooldownMs;
			this.scheduleCircuitPump(route);
		}
	}

	/** Observability for metrics/UI: snapshot of every route. */
	stats(): Array<{
		key: string;
		inFlight: number;
		capacity: number;
		queued: number;
	}> {
		return [...this.routes.entries()].map(([key, route]) => ({
			key,
			inFlight: route.inFlight,
			capacity: route.limit.capacity,
			queued: route.fifo.length,
		}));
	}
}
