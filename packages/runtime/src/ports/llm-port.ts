/**
 * Port contracts for LLM rate-limit/concurrency governance and call interception.
 * Decouples `execution/` from both `llm/` (`InProcessLlmQueue` vs `BrokeredLlmQueue`)
 * and `batch/` (`BatchCallInterceptor`).
 */

export type RouteStrategy = "auto" | "max" | "fixed";

export interface RouteLimit {
	strategy?: RouteStrategy;
	capacity?: number;
	initialCapacity?: number;
	maxCapacity?: number;
	ratePerMinute?: number;
	maxQuotaWaitMs?: number;
	increaseEvery?: number;
}

export interface AcquireOptions {
	priority?: number;
	signal?: AbortSignal;
	jobId?: string;
	runId?: string;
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
	defaultLimit?: RouteLimit;
	providers?: Record<
		string,
		RouteLimit & { models?: Record<string, RouteLimit> }
	>;
}

export interface CircuitEvent {
	route: string;
	state: "opened" | "half_open" | "closed";
	consecutiveFailures: number;
	cooldownMs: number;
	at: number;
}

export interface CircuitOptions {
	failuresToOpen?: number;
	baseCooldownMs?: number;
	maxCooldownMs?: number;
	onEvent?: (event: CircuitEvent) => void;
}

export interface LlmSlotLease {
	readonly leaseId: string;
	readonly queueWaitMs: number;
	readonly maxQuotaWaitMs: number;
	release(outcome?: {
		failureClass?: string;
		responseHeaders?: Record<string, string>;
	}): Promise<void> | void;
}

/**
 * Polymorphic LLM queue port implemented by both `LlmQueue` (in-process `$0` tests
 * and Central `LlmBroker`) and `BrokeredLlmQueue` (Worker Pod RPC client).
 */
export interface LlmQueuePort {
	acquireSlot(key: string, options?: AcquireOptions): Promise<LlmSlotLease>;
	reportRateLimit(
		key: string,
		signal?: RateLimitSignal,
		leaseId?: string,
	): Promise<number> | number;
	reportHeaders?(
		key: string,
		headers?: Record<string, string>,
	): Promise<void> | void;
	reportOutcome?(
		key: string,
		failureClass?: string,
		headers?: Record<string, string>,
	): Promise<void> | void;
	waitForBackpressure(key?: string): Promise<void>;
	maxQuotaWaitMsOf(key: string): number;
	detailedStats?(): Promise<RouteDetailedStats[]> | RouteDetailedStats[];
}

export interface LlmCallInterceptInput {
	agentName: string;
	provider?: string;
	modelId: string;
	providerPin?: string;
	callOptions: unknown;
	signal?: AbortSignal;
}

export const SYNC_CACHE_TOKEN_SYMBOL = Symbol.for("aqven.batch.syncCacheToken");

export type LlmCallInterceptOutcome =
	| { kind: "proceed_sync"; [SYNC_CACHE_TOKEN_SYMBOL]?: unknown }
	| { kind: "hydrated"; result: unknown };

/**
 * Optional interceptor injected into `execution/model-middleware.ts` so `execution/`
 * never imports `batch/` directly.
 */
export interface LlmCallInterceptor {
	beforeGenerate(
		input: LlmCallInterceptInput,
	): Promise<LlmCallInterceptOutcome>;
	afterGenerate?(token: unknown, outcome: unknown): Promise<void>;
	isControlSignal?(error: unknown): boolean;
}
