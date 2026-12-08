/**
 * Provider-agnostic HTTP rate-limit header parsers.
 * Supports standard `retry-after-ms`, `retry-after`, OpenAI/x-ratelimit and
 * Anthropic headers, Go duration strings (`1m30s`, `450ms`), ISO timestamps,
 * and Unix epoch seconds/milliseconds.
 */

export interface ParsedRateLimitHeaders {
	retryAfterMs?: number;
	remainingRequests?: number;
	resetRequestsMs?: number;
}

const GO_DURATION_RE =
	/^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?(?:(\d+(?:\.\d+)?)(?:us|\u00b5s))?$/i;

export function parseDurationStringMs(raw: string): number | undefined {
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

export function parseResetValueMs(
	raw: string,
	now: number,
): number | undefined {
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

export function parseRetryAfterValueMs(
	raw: string,
	now: number,
): number | undefined {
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
