import { z } from "zod";
import { PatternContractError } from "./errors";

/** Non-blank string: the shared base for required non-empty text fields. */
export const nonBlankString = z
	.string()
	.min(1)
	.refine((value) => value.trim().length > 0, {
		message: "Must contain non-whitespace text",
	});

/**
 * Allowed-set enum: output ids constrained to the item's own ids
 * (dynamic per batch). Throws on empty/duplicate sets — an empty allowed
 * set is always a wiring bug, never a valid state.
 */
export function allowedEnum(values: readonly string[]) {
	if (values.length === 0) {
		throw new PatternContractError("Allowed set cannot be empty");
	}
	if (new Set(values).size !== values.length) {
		throw new PatternContractError("Allowed set contains duplicate values");
	}
	return z.enum(values as [string, ...string[]]);
}

/** Fixed-size chunking (batch planning primitive). */
export function chunkBySize<T>(items: T[], size: number): T[][] {
	if (!Number.isInteger(size) || size < 1) {
		throw new RangeError("chunk size must be a positive integer");
	}
	const chunks: T[][] = [];
	for (let offset = 0; offset < items.length; offset += size) {
		chunks.push(items.slice(offset, offset + size));
	}
	return chunks;
}

/** Greedy chunking by a per-item budget (e.g. character count). */
export function chunkByBudget<T>(
	items: T[],
	budgetOf: (item: T) => number,
	maxBudget: number,
): T[][] {
	const chunks: T[][] = [];
	let current: T[] = [];
	let currentBudget = 0;
	const flush = () => {
		if (current.length === 0) return;
		chunks.push(current);
		current = [];
		currentBudget = 0;
	};
	for (const item of items) {
		const budget = budgetOf(item);
		if (current.length > 0 && currentBudget + budget > maxBudget) {
			flush();
		}
		current.push(item);
		currentBudget += budget;
	}
	flush();
	return chunks;
}
