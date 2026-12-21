/**
 * Pure, domain-agnostic humanizer for provider batch failures, HTTP/LLM
 * transport errors, local SQLite contention, and background task failures.
 *
 * Keeps 100% of the verbatim raw error accessible inside a collapsible
 * "Technical details" disclosure while leading with a plain-English explanation
 * and actionable next step that any user can understand without developer context.
 */

export interface HumanizedError {
	headline: string;
	hint: string | null;
	raw: string | null;
	showTechnicalDetails: boolean;
}

function extractEmbeddedJsonMessage(raw: string): string | null {
	const firstBrace = raw.indexOf("{");
	const lastBrace = raw.lastIndexOf("}");
	if (firstBrace === -1 || lastBrace <= firstBrace) return null;
	try {
		const parsed = JSON.parse(raw.slice(firstBrace, lastBrace + 1)) as {
			error?: { message?: unknown; metadata?: { raw?: unknown } } | unknown;
			message?: unknown;
		};
		if (
			parsed &&
			typeof parsed === "object" &&
			parsed.error &&
			typeof parsed.error === "object"
		) {
			const errObj = parsed.error as {
				message?: unknown;
				metadata?: { raw?: unknown };
			};
			if (typeof errObj.message === "string" && errObj.message.trim()) {
				return errObj.message.trim();
			}
		}
		if (typeof parsed?.message === "string" && parsed.message.trim()) {
			return parsed.message.trim();
		}
	} catch {
		return null;
	}
	return null;
}

const RUN_FAILED_ENVELOPE_RE =
	/^Run failed:\s*(.+?)(?:\.\s*Partial data,\s*no verdict\.?)?$/is;
const STAGE_FAILED_PREFIX_RE = /^Stage\s+"([^"]+)"\s+failed(?::\s*|\s+)/i;
const STEP_SUFFIX_RE = /\s*\[(after\s+)?step\s+"([^"]+)"\]\s*$/i;

function unwrapStageContext(raw: string): {
	locationPrefix: string | null;
	coreText: string;
} {
	let text = raw.trim();
	const runEnv = RUN_FAILED_ENVELOPE_RE.exec(text);
	if (runEnv?.[1]) {
		text = runEnv[1].trim();
	}
	let stageId: string | null = null;
	const stageMatch = STAGE_FAILED_PREFIX_RE.exec(text);
	if (stageMatch?.[1]) {
		stageId = stageMatch[1];
		text = text.slice(stageMatch[0].length).trim();
	}
	let stepLabel: string | null = null;
	const stepMatch = STEP_SUFFIX_RE.exec(text);
	if (stepMatch?.[2]) {
		stepLabel = stepMatch[1]
			? `after step "${stepMatch[2]}"`
			: `step "${stepMatch[2]}"`;
		text = text.slice(0, stepMatch.index).trim();
	}
	const locationPrefix = stageId
		? stepLabel
			? `Stage "${stageId}" (${stepLabel})`
			: `Stage "${stageId}"`
		: stepLabel
			? `In ${stepLabel}`
			: null;
	return { locationPrefix, coreText: text || raw.trim() };
}

function withLocation(locationPrefix: string | null, headline: string): string {
	if (!locationPrefix) return headline;
	if (headline.toLowerCase().includes(locationPrefix.toLowerCase())) {
		return headline;
	}
	return `${locationPrefix}: ${headline}`;
}

export function humanizeTechnicalError(
	rawError: string | null | undefined,
): HumanizedError {
	const raw = rawError?.trim() ?? "";
	if (!raw) {
		return {
			headline: "Operation failed without an error message",
			hint: "Retry from the last saved checkpoint or check the logs for details.",
			raw: null,
			showTechnicalDetails: false,
		};
	}

	const { locationPrefix, coreText } = unwrapStageContext(raw);
	const lower = coreText.toLowerCase();
	const rawLower = raw.toLowerCase();

	// 0. Generic historical stage placeholder without detail
	if (
		/^\((?:error|cancelled|failed)\)$/i.test(coreText) &&
		locationPrefix !== null
	) {
		return {
			headline: `${locationPrefix} stopped due to an internal step error`,
			hint: "Open the Steps & Attempts tab below to inspect completed steps, or retry from the saved checkpoint.",
			raw,
			showTechnicalDetails: raw !== `${locationPrefix} failed`,
		};
	}

	// 0b. Local cancellation when provider disables or lacks remote `/cancel`
	if (
		rawLower.includes(
			"cancelled locally — provider did not cancel remote job",
		) ||
		rawLower.includes("batch cancellation is not enabled")
	) {
		return {
			headline:
				"Detached locally — provider does not support remote batch cancellation",
			hint: "AQVEN stopped waiting on this batch so you can run its items immediately via the live API. Note: the provider may still finish the already-submitted remote batch in the background.",
			raw,
			showTechnicalDetails: true,
		};
	}

	// 1. Provider credit balance / quota hold
	if (
		lower.includes("exceeds your available balance") ||
		lower.includes("insufficient_quota") ||
		lower.includes("insufficient credits") ||
		lower.includes("add credits") ||
		/\bhttp\s*402\b/i.test(raw) ||
		/\bstatus\s*402\b/i.test(raw)
	) {
		return {
			headline: withLocation(
				locationPrefix,
				"Not enough provider credits for this batch",
			),
			hint: "The provider's estimated credit hold exceeds your current account balance. Top up credits, retry in smaller batch chunks, or run failed items via the live API.",
			raw,
			showTechnicalDetails: true,
		};
	}

	// 2. Provider / pin does not support async batch endpoint
	if (
		lower.includes(":batch") ||
		lower.includes("batch endpoint") ||
		lower.includes("does not have an eligible") ||
		lower.includes("no endpoints found") ||
		lower.includes("provider.only")
	) {
		return {
			headline: withLocation(
				locationPrefix,
				"Selected provider does not support batch mode for this model",
			),
			hint: "Retry as batch (auto-switches to an eligible provider if configured) or run these items immediately via the live API.",
			raw,
			showTechnicalDetails: true,
		};
	}

	// 3. Rate limit / temporary upstream overload
	if (
		/\bhttp\s*(429|502|503|504|529)\b/i.test(raw) ||
		lower.includes("rate limit") ||
		lower.includes("too many requests") ||
		lower.includes("overloaded") ||
		lower.includes("service unavailable")
	) {
		return {
			headline: withLocation(
				locationPrefix,
				"Provider is temporarily busy or rate-limited",
			),
			hint: "Safe to retry — completed items are already saved and will not be billed again.",
			raw,
			showTechnicalDetails: true,
		};
	}

	// 4. Network connectivity / DNS / socket / EPIPE / timeout
	if (
		lower.includes("fetch failed") ||
		lower.includes("econnreset") ||
		lower.includes("econnrefused") ||
		lower.includes("epipe") ||
		lower.includes("broken pipe") ||
		lower.includes("enotfound") ||
		lower.includes("enetdown") ||
		lower.includes("enetunreach") ||
		lower.includes("ehostunreach") ||
		lower.includes("etimedout") ||
		lower.includes("socket hang up") ||
		lower.includes("network is down") ||
		lower.includes("timed out") ||
		lower.includes("timeouterror")
	) {
		const isLocalPipe =
			lower.includes("write epipe") || lower.includes("controller rpc");
		return {
			headline: withLocation(
				locationPrefix,
				isLocalPipe
					? "Temporary worker connection drop (broken socket pipe)"
					: "Temporary network connection drop while contacting provider",
			),
			hint: "The socket closed mid-request before the step finished. Safe to retry in place — completed stages and LLM calls are saved in checkpoints.",
			raw,
			showTechnicalDetails: true,
		};
	}

	// 4b. Worker process interrupted / lease expired
	if (
		lower.includes("orphaned: execution lease expired") ||
		lower.includes("worker process exited")
	) {
		return {
			headline: withLocation(
				locationPrefix,
				"Worker process restarted or was interrupted before finishing",
			),
			hint: "Safe to retry in place — completed upstream stages remain saved in checkpoints.",
			raw,
			showTechnicalDetails: true,
		};
	}

	// 4c. Quality check failure
	if (
		lower.includes("checks failed:") ||
		lower.includes("failed checks [") ||
		rawLower.includes("pipeline halted at stage")
	) {
		return {
			headline: coreText,
			hint: "Inspect the failed quality check details below to decide whether to retry or review.",
			raw,
			showTechnicalDetails: raw !== coreText,
		};
	}

	// 5. Authentication / API key
	if (
		/\bhttp\s*(401|403)\b/i.test(raw) ||
		lower.includes("invalid api key") ||
		lower.includes("unauthorized") ||
		lower.includes("authentication failed")
	) {
		return {
			headline: withLocation(
				locationPrefix,
				"Provider API key or permission was rejected",
			),
			hint: "Verify your API key and provider permissions in .env / aqven.config.ts, then retry.",
			raw,
			showTechnicalDetails: true,
		};
	}

	// 6. Local SQLite write lock contention
	if (lower.includes("sqlite_busy") || lower.includes("database is locked")) {
		return {
			headline: withLocation(
				locationPrefix,
				"Temporary local database write contention",
			),
			hint: "Two local tasks attempted to write at the exact same moment. Safe to retry in place.",
			raw,
			showTechnicalDetails: true,
		};
	}

	// 7. Auto-restart limit reached (CrashLoopBackOff)
	if (lower.includes("crashloopbackoff") || lower.includes("max_crashes")) {
		return {
			headline: withLocation(
				locationPrefix,
				"Stopped after reaching the automatic restart limit",
			),
			hint: "Automatic restarts paused so the task does not loop forever. Inspect technical details below and retry when ready.",
			raw,
			showTechnicalDetails: true,
		};
	}

	// 8. Model context window exceeded
	if (
		lower.includes("context_length") ||
		lower.includes("maximum context length") ||
		lower.includes("prompt is too long")
	) {
		return {
			headline: withLocation(
				locationPrefix,
				"Input exceeded the model's context window",
			),
			hint: "Shorten the input context or retry with a larger-context model override.",
			raw,
			showTechnicalDetails: true,
		};
	}

	// 9. Extract inner JSON message if wrapped in raw HTTP payload
	const extracted = extractEmbeddedJsonMessage(coreText);
	if (extracted && extracted !== raw) {
		return {
			headline: withLocation(locationPrefix, extracted),
			hint: null,
			raw,
			showTechnicalDetails: true,
		};
	}

	const candidateText = withLocation(locationPrefix, coreText);
	const looksTechnical =
		raw.length > 140 ||
		raw.includes("{") ||
		raw.includes("https://") ||
		raw.includes("Error:") ||
		raw.includes("\n") ||
		candidateText !== raw;

	if (!looksTechnical) {
		return {
			headline: candidateText,
			hint: null,
			raw,
			showTechnicalDetails: false,
		};
	}

	const firstLine = candidateText.split("\n")[0]?.trim() ?? candidateText;
	return {
		headline:
			firstLine.length > 140 ? `${firstLine.slice(0, 137)}…` : firstLine,
		hint: null,
		raw,
		showTechnicalDetails: true,
	};
}
