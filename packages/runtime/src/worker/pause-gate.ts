/**
 * Cooperative Worker Pod `PauseGate`.
 *
 * Allows a Worker Pod to pause cleanly between steps, stages, LLM slot
 * acquisitions, and matrix repeats without dropping in-flight TCP connections,
 * and unblocks immediately on `unpause()` or `abort()`.
 */
import { JobCancelledError } from "../llm/broker";

interface PauseWaiter {
	resolve: () => void;
	reject: (error: unknown) => void;
}

function signalAbortReason(signal: AbortSignal): unknown {
	return (
		signal.reason ??
		new DOMException("The operation was aborted.", "AbortError")
	);
}

export class PauseGate {
	private paused = false;
	private aborted = false;
	private abortError: unknown = null;
	private observedGeneration = 0;
	private readonly waiters = new Set<PauseWaiter>();

	constructor(private readonly jobId = "unknown") {}

	isPaused(): boolean {
		return this.paused && !this.aborted;
	}

	getObservedGeneration(): number {
		return this.observedGeneration;
	}

	pause(specGeneration?: number): void {
		if (this.aborted) return;
		this.paused = true;
		if (
			typeof specGeneration === "number" &&
			specGeneration > this.observedGeneration
		) {
			this.observedGeneration = specGeneration;
		}
	}

	unpause(specGeneration?: number): void {
		this.paused = false;
		if (
			typeof specGeneration === "number" &&
			specGeneration > this.observedGeneration
		) {
			this.observedGeneration = specGeneration;
		}
		if (this.waiters.size === 0) return;
		const snapshot = [...this.waiters];
		this.waiters.clear();
		for (const waiter of snapshot) {
			waiter.resolve();
		}
	}

	abort(reason?: unknown): void {
		if (this.aborted) return;
		this.aborted = true;
		this.paused = false;
		this.abortError =
			reason instanceof Error
				? reason
				: new JobCancelledError(
						this.jobId,
						typeof reason === "string" ? reason : undefined,
					);
		if (this.waiters.size === 0) return;
		const snapshot = [...this.waiters];
		this.waiters.clear();
		for (const waiter of snapshot) {
			waiter.reject(this.abortError);
		}
	}

	waitIfPaused(signal?: AbortSignal): Promise<void> {
		if (this.aborted) {
			return Promise.reject(
				this.abortError ?? new JobCancelledError(this.jobId),
			);
		}
		if (!this.paused) {
			return Promise.resolve();
		}
		if (signal?.aborted) {
			return Promise.reject(signalAbortReason(signal));
		}

		return new Promise<void>((resolve, reject) => {
			let cleanupSignal: (() => void) | undefined;
			const waiter: PauseWaiter = {
				resolve: () => {
					cleanupSignal?.();
					resolve();
				},
				reject: (err) => {
					cleanupSignal?.();
					reject(err);
				},
			};
			this.waiters.add(waiter);

			if (signal) {
				const onAbort = () => {
					this.waiters.delete(waiter);
					reject(signalAbortReason(signal));
				};
				signal.addEventListener("abort", onAbort, { once: true });
				cleanupSignal = () => signal.removeEventListener("abort", onAbort);
			}
		});
	}
}
