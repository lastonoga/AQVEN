import { AsyncLocalStorage } from "node:async_hooks";

export const OPERATOR_GUIDANCE_MARKER =
	"## Operator guidance (Human-in-the-Loop retry)";

export interface OperatorGuidanceFailedCheck {
	name: string;
	details?: unknown;
}

export interface OperatorGuidance {
	note: string;
	stageId?: string;
	priorReason?: string;
	failedChecks?: ReadonlyArray<OperatorGuidanceFailedCheck>;
}

const operatorGuidanceAls = new AsyncLocalStorage<OperatorGuidance>();

export function withOperatorGuidance<T>(
	guidance: OperatorGuidance,
	fn: () => T,
): T {
	return operatorGuidanceAls.run(guidance, fn);
}

export function currentOperatorGuidance(): OperatorGuidance | undefined {
	return operatorGuidanceAls.getStore();
}

export function hasActiveOperatorGuidance(): boolean {
	const guidance = operatorGuidanceAls.getStore();
	return Boolean(
		guidance &&
			typeof guidance.note === "string" &&
			guidance.note.trim().length > 0,
	);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarizeFailedCheckDetails(details: unknown): string | undefined {
	if (details === undefined || details === null) return undefined;
	if (typeof details === "string") {
		const trimmed = details.trim();
		return trimmed.length > 0 ? trimmed.slice(0, 400) : undefined;
	}
	if (isPlainRecord(details)) {
		for (const key of ["message", "reason", "error", "summary"]) {
			const candidate = details[key];
			if (typeof candidate === "string" && candidate.trim().length > 0) {
				return candidate.trim().slice(0, 400);
			}
		}
		try {
			const serialized = JSON.stringify(details);
			return serialized.length <= 400
				? serialized
				: `${serialized.slice(0, 397)}...`;
		} catch {
			return undefined;
		}
	}
	try {
		const serialized = JSON.stringify(details);
		return serialized.length <= 400
			? serialized
			: `${serialized.slice(0, 397)}...`;
	} catch {
		return undefined;
	}
}

export function formatOperatorGuidanceSection(
	guidance: OperatorGuidance,
): string {
	const trimmedNote = guidance.note.trim();
	const lines: string[] = [OPERATOR_GUIDANCE_MARKER];

	if (guidance.stageId && guidance.stageId.trim().length > 0) {
		lines.push(`Stage: ${guidance.stageId.trim()}`);
	}
	if (guidance.priorReason && guidance.priorReason.trim().length > 0) {
		lines.push(`Previous pass paused: ${guidance.priorReason.trim()}`);
	}
	if (guidance.failedChecks && guidance.failedChecks.length > 0) {
		lines.push("Failed validation checks from previous pass:");
		for (const check of guidance.failedChecks) {
			const detailText = summarizeFailedCheckDetails(check.details);
			lines.push(
				detailText ? `- ${check.name}: ${detailText}` : `- ${check.name}`,
			);
		}
	}

	lines.push("", "Human operator instruction:", trimmedNote, "");
	lines.push(
		"Follow the human operator instruction above while strictly satisfying all required output schema rules.",
	);

	return lines.join("\n");
}

function messageContainsMarker(msg: unknown): boolean {
	if (!isPlainRecord(msg)) return false;
	const content = msg.content;
	if (typeof content === "string") {
		return content.includes(OPERATOR_GUIDANCE_MARKER);
	}
	if (Array.isArray(content)) {
		return content.some(
			(part) =>
				isPlainRecord(part) &&
				typeof part.text === "string" &&
				part.text.includes(OPERATOR_GUIDANCE_MARKER),
		);
	}
	return false;
}

/**
 * Inject active `OperatorGuidance` into AI SDK `ModelMessage[]` without mutating
 * the input array in place:
 * - Appends to the last `"user"` message's text content when a `"user"` message exists, or
 * - Appends a trailing `"user"` text message when no `"user"` message is present.
 * - Idempotent if `OPERATOR_GUIDANCE_MARKER` is already present in `modelMessages`.
 */
export function injectOperatorGuidanceIntoModelMessages<T>(
	modelMessages: readonly T[],
	guidance: OperatorGuidance,
): T[] {
	if (
		typeof guidance.note !== "string" ||
		guidance.note.trim().length === 0 ||
		!Array.isArray(modelMessages)
	) {
		return [...modelMessages];
	}
	if (modelMessages.some(messageContainsMarker)) {
		return [...modelMessages];
	}

	const section = formatOperatorGuidanceSection(guidance);
	const next = [...modelMessages];

	let lastUserIdx = -1;
	for (let idx = next.length - 1; idx >= 0; idx -= 1) {
		const msg = next[idx];
		if (isPlainRecord(msg) && msg.role === "user") {
			lastUserIdx = idx;
			break;
		}
	}

	if (lastUserIdx >= 0) {
		const target = next[lastUserIdx] as Record<string, unknown>;
		const content = target.content;
		if (typeof content === "string") {
			next[lastUserIdx] = {
				...target,
				content: content.length > 0 ? `${content}\n\n${section}` : section,
			} as T;
			return next;
		}
		if (Array.isArray(content)) {
			const parts = [...content];
			let lastTextIdx = -1;
			for (let pIdx = parts.length - 1; pIdx >= 0; pIdx -= 1) {
				const part = parts[pIdx];
				if (
					isPlainRecord(part) &&
					part.type === "text" &&
					typeof part.text === "string"
				) {
					lastTextIdx = pIdx;
					break;
				}
			}
			if (lastTextIdx >= 0) {
				const textPart = parts[lastTextIdx] as Record<string, unknown>;
				const prevText = String(textPart.text ?? "");
				parts[lastTextIdx] = {
					...textPart,
					text: prevText.length > 0 ? `${prevText}\n\n${section}` : section,
				};
			} else {
				parts.push({ type: "text", text: section });
			}
			next[lastUserIdx] = {
				...target,
				content: parts,
			} as T;
			return next;
		}
	}

	next.push({
		role: "user",
		content: [{ type: "text", text: section }],
	} as unknown as T);
	return next;
}
