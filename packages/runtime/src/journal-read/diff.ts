import type { DefinitionDiffEntry } from "./dto";

const KEY_FIELDS = [
	"itemKey",
	"zoneId",
	"sourceId",
	"batchId",
	"id",
	"key",
	"name",
];
const DIFF_CAP = 1000;

export function diffDefinitionContent(
	before: unknown,
	after: unknown,
): { changes: DefinitionDiffEntry[]; text: string; truncated: boolean } {
	const changes: DefinitionDiffEntry[] = [];
	const state = { cap: DIFF_CAP, truncated: false };
	diffJson(before, after, "$", changes, state);
	return {
		changes,
		text:
			changes.length === 0
				? "No differences."
				: changes.map(formatChange).join("\n"),
		truncated: state.truncated,
	};
}

function arrayKeyOf(value: unknown): string | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	const record = value as Record<string, unknown>;
	for (const field of KEY_FIELDS) {
		const candidate = record[field];
		if (typeof candidate === "string" && candidate)
			return `${field}=${candidate}`;
		if (typeof candidate === "number") return `${field}=${candidate}`;
	}
	return undefined;
}

function atCap(
	out: DefinitionDiffEntry[],
	state: { cap: number; truncated: boolean },
): boolean {
	if (out.length < state.cap) return false;
	state.truncated = true;
	return true;
}

function diffJson(
	before: unknown,
	after: unknown,
	path: string,
	out: DefinitionDiffEntry[],
	state: { cap: number; truncated: boolean },
): void {
	if (atCap(out, state)) return;
	if (Object.is(before, after)) return;
	const bothObjects =
		before !== null &&
		after !== null &&
		typeof before === "object" &&
		typeof after === "object";
	if (!bothObjects) {
		out.push({ path, kind: "changed", before, after });
		return;
	}
	const beforeIsArray = Array.isArray(before);
	const afterIsArray = Array.isArray(after);
	if (beforeIsArray !== afterIsArray) {
		out.push({ path, kind: "changed", before, after });
		return;
	}
	if (beforeIsArray && afterIsArray) {
		const beforeArray = before as unknown[];
		const afterArray = after as unknown[];
		const beforeKeys = beforeArray.map(arrayKeyOf);
		const afterKeys = afterArray.map(arrayKeyOf);
		const aligned =
			beforeArray.length > 0 &&
			afterArray.length > 0 &&
			beforeKeys.every(Boolean) &&
			afterKeys.every(Boolean) &&
			new Set(beforeKeys).size === beforeArray.length &&
			new Set(afterKeys).size === afterArray.length;
		if (aligned) {
			const beforeMap = new Map(
				beforeKeys.map((key, index) => [key as string, index]),
			);
			const afterMap = new Map(
				afterKeys.map((key, index) => [key as string, index]),
			);
			for (const [key, index] of beforeMap) {
				if (atCap(out, state)) return;
				if (!afterMap.has(key)) {
					out.push({
						path: `${path}[${key}]`,
						kind: "removed",
						before: beforeArray[index],
					});
				}
			}
			for (const [key, index] of afterMap) {
				if (atCap(out, state)) return;
				const beforeIndex = beforeMap.get(key);
				if (beforeIndex === undefined) {
					out.push({
						path: `${path}[${key}]`,
						kind: "added",
						after: afterArray[index],
					});
				} else {
					diffJson(
						beforeArray[beforeIndex],
						afterArray[index],
						`${path}[${key}]`,
						out,
						state,
					);
				}
			}
			return;
		}
		const max = Math.max(beforeArray.length, afterArray.length);
		for (let index = 0; index < max; index += 1) {
			if (atCap(out, state)) return;
			if (index >= beforeArray.length) {
				out.push({
					path: `${path}[${index}]`,
					kind: "added",
					after: afterArray[index],
				});
			} else if (index >= afterArray.length) {
				out.push({
					path: `${path}[${index}]`,
					kind: "removed",
					before: beforeArray[index],
				});
			} else {
				diffJson(
					beforeArray[index],
					afterArray[index],
					`${path}[${index}]`,
					out,
					state,
				);
			}
		}
		return;
	}
	const beforeRecord = before as Record<string, unknown>;
	const afterRecord = after as Record<string, unknown>;
	const keys = [
		...new Set([...Object.keys(beforeRecord), ...Object.keys(afterRecord)]),
	].sort();
	for (const key of keys) {
		if (atCap(out, state)) return;
		const inBefore = key in beforeRecord;
		const inAfter = key in afterRecord;
		if (inBefore && !inAfter) {
			out.push({
				path: `${path}.${key}`,
				kind: "removed",
				before: beforeRecord[key],
			});
		} else if (!inBefore && inAfter) {
			out.push({
				path: `${path}.${key}`,
				kind: "added",
				after: afterRecord[key],
			});
		} else {
			diffJson(
				beforeRecord[key],
				afterRecord[key],
				`${path}.${key}`,
				out,
				state,
			);
		}
	}
}

function formatChange(change: DefinitionDiffEntry): string {
	switch (change.kind) {
		case "added":
			return `+ ${change.path}\n  + ${formatValue(change.after)}`;
		case "removed":
			return `- ${change.path}\n  - ${formatValue(change.before)}`;
		case "changed":
			return `~ ${change.path}\n  - ${formatValue(change.before)}\n  + ${formatValue(change.after)}`;
	}
}

function formatValue(value: unknown): string {
	return JSON.stringify(value) ?? "undefined";
}
