/**
 * Monotonic OS Sleep / Wall-Clock Jump Guard (`ClockDriftMonitor`).
 *
 * Detects macOS lid-close sleep and NTP wall-clock jumps by comparing
 * `Date.now() - prevWall` against `performance.now() - prevMono` on every tick.
 * Enters a monotonic awake-time grace window (`45_000 ms` default) during which
 * false `heartbeat_timeout` worker `SIGKILL`s and run-lease TTL sweeps are suppressed.
 */

export const DEFAULT_CLOCK_JUMP_THRESHOLD_MS = 5_000;
export const DEFAULT_BACKWARD_CLOCK_JUMP_MS = -1_000;
export const DEFAULT_WAKE_GRACE_MS = 45_000;

export interface ClockDriftMonitorOptions {
	nowWall?: () => number;
	nowMono?: () => number;
	jumpThresholdMs?: number;
	backwardThresholdMs?: number;
	wakeGraceMs?: number;
}

export interface ClockDriftSample {
	jumped: boolean;
	driftMs: number;
	wallDeltaMs: number;
	monoDeltaMs: number;
	inWakeGrace: boolean;
	graceRemainingMs: number;
}

export class ClockDriftMonitor {
	private readonly nowWall: () => number;
	private readonly nowMono: () => number;
	private readonly jumpThresholdMs: number;
	private readonly backwardThresholdMs: number;
	private readonly wakeGraceMs: number;

	private prevWallMs: number;
	private prevMonoMs: number;
	private graceUntilMono = 0;
	private jumpCount = 0;
	private lastJumpAtIso: string | null = null;
	private lastDriftMs = 0;
	private totalForwardDriftMs = 0;

	constructor(options: ClockDriftMonitorOptions = {}) {
		this.nowWall = options.nowWall ?? (() => Date.now());
		this.nowMono = options.nowMono ?? (() => performance.now());
		this.jumpThresholdMs =
			options.jumpThresholdMs ?? DEFAULT_CLOCK_JUMP_THRESHOLD_MS;
		this.backwardThresholdMs =
			options.backwardThresholdMs ?? DEFAULT_BACKWARD_CLOCK_JUMP_MS;
		this.wakeGraceMs = options.wakeGraceMs ?? DEFAULT_WAKE_GRACE_MS;
		this.prevWallMs = this.nowWall();
		this.prevMonoMs = this.nowMono();
	}

	sample(
		nowWallMs = this.nowWall(),
		nowMonoMs = this.nowMono(),
	): ClockDriftSample {
		const wallDeltaMs = nowWallMs - this.prevWallMs;
		const monoDeltaMs = Math.max(0, nowMonoMs - this.prevMonoMs);
		const driftMs = wallDeltaMs - monoDeltaMs;

		this.prevWallMs = nowWallMs;
		this.prevMonoMs = nowMonoMs;

		const jumped =
			driftMs > this.jumpThresholdMs || wallDeltaMs < this.backwardThresholdMs;
		if (jumped) {
			this.graceUntilMono = Math.max(
				this.graceUntilMono,
				nowMonoMs + this.wakeGraceMs,
			);
			this.jumpCount += 1;
			this.lastJumpAtIso = new Date(nowWallMs).toISOString();
			this.lastDriftMs = driftMs;
			if (driftMs > 0) {
				this.totalForwardDriftMs += driftMs;
			}
		}

		const graceRemainingMs = this.graceRemainingMs(nowMonoMs);
		return {
			jumped,
			driftMs,
			wallDeltaMs,
			monoDeltaMs,
			inWakeGrace: graceRemainingMs > 0,
			graceRemainingMs,
		};
	}

	inWakeGrace(nowMonoMs = this.nowMono()): boolean {
		return this.graceUntilMono > 0 && nowMonoMs < this.graceUntilMono;
	}

	graceRemainingMs(nowMonoMs = this.nowMono()): number {
		if (this.graceUntilMono <= 0) return 0;
		return Math.max(0, this.graceUntilMono - nowMonoMs);
	}

	getJumpCount(): number {
		return this.jumpCount;
	}

	getLastJumpAt(): string | null {
		return this.lastJumpAtIso;
	}

	getLastDriftMs(): number {
		return this.lastDriftMs;
	}

	getTotalForwardDriftMs(): number {
		return this.totalForwardDriftMs;
	}
}
