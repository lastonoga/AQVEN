import type { DefinitionDiffEntry } from "./dto";

const KEY_FIELDS = ["itemKey", "id", "key"];
const KEY_SUFFIX_RE = /(?:Id|_id|Key|_key)$/;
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

function arrayKeyOf(
	value: unknown,
	explicitField?: string,
): string | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	const record = value as Record<string, unknown>;
	if (explicitField !== undefined) {
		const candidate = record[explicitField];
		if (typeof candidate === "string" && candidate)
			return `${explicitField}=${candidate}`;
		if (typeof candidate === "number" && Number.isFinite(candidate))
			return `${explicitField}=${candidate}`;
		return undefined;
	}
	for (const field of KEY_FIELDS) {
		const candidate = record[field];
		if (typeof candidate === "string" && candidate)
			return `${field}=${candidate}`;
		if (typeof candidate === "number" && Number.isFinite(candidate))
			return `${field}=${candidate}`;
	}
	for (const field of Object.keys(record)) {
		if (!KEY_SUFFIX_RE.test(field)) continue;
		const candidate = record[field];
		if (typeof candidate === "string" && candidate)
			return `${field}=${candidate}`;
		if (typeof candidate === "number" && Number.isFinite(candidate))
			return `${field}=${candidate}`;
	}
	return undefined;
}

function resolveAlignedArrayKeys(
	beforeArray: unknown[],
	afterArray: unknown[],
): { beforeKeys: string[]; afterKeys: string[] } | undefined {
	if (beforeArray.length === 0 || afterArray.length === 0) return undefined;
	const firstBefore = beforeArray[0];
	const firstAfter = afterArray[0];
	if (
		!firstBefore ||
		typeof firstBefore !== "object" ||
		Array.isArray(firstBefore) ||
		!firstAfter ||
		typeof firstAfter !== "object" ||
		Array.isArray(firstAfter)
	) {
		return undefined;
	}
	const sampleProps: string[] = [];
	const seenProps = new Set<string>();
	for (const el of [...beforeArray, ...afterArray]) {
		if (!el || typeof el !== "object" || Array.isArray(el)) continue;
		for (const key of Object.keys(el as Record<string, unknown>)) {
			if (!seenProps.has(key)) {
				seenProps.add(key);
				sampleProps.push(key);
			}
		}
	}
	const candidates = [
		...KEY_FIELDS,
		...sampleProps.filter((k) => KEY_SUFFIX_RE.test(k)),
		...sampleProps,
	];
	for (const field of new Set(candidates)) {
		const beforeKeys = beforeArray.map((el) => arrayKeyOf(el, field));
		const afterKeys = afterArray.map((el) => arrayKeyOf(el, field));
		if (
			beforeKeys.every(Boolean) &&
			afterKeys.every(Boolean) &&
			new Set(beforeKeys).size === beforeArray.length &&
			new Set(afterKeys).size === afterArray.length
		) {
			return {
				beforeKeys: beforeKeys as string[],
				afterKeys: afterKeys as string[],
			};
		}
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
		const aligned = resolveAlignedArrayKeys(beforeArray, afterArray);
		if (aligned) {
			const beforeMap = new Map(
				aligned.beforeKeys.map((key, index) => [key, index]),
			);
			const afterMap = new Map(
				aligned.afterKeys.map((key, index) => [key, index]),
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
