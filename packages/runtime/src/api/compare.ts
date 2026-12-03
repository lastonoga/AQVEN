/**
 * Compare aggregate (backend-gaps #10, owner §8.11): BOTH persisted
 * run_golden reports aligned by goldenId (one golden file), item-diff
 * added/removed/moved/unchanged + run-only sets, metrics A/B/Δ, guards,
 * full structural result diff — NO cap (owner rule 2026-11-23). No live
 * matcher/embedder: persisted reports only (the live `compare --run` path
 * is the ±1-jitter artifact, §0.1).
 */
import { contentHash, stableStringify } from "@aqven/core";
import type {
	CheckStatus,
	CompareResult,
	ContentDescriptor,
	MetricContract,
	MetricPolarity,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import { bodyValue, decodeStoredBody, storedJson } from "../journal-read/dto";
import { getArtifact } from "../journal-read/model";
import type { RunGoldenComparisonDto, RunGoldenRowDto } from "../run-golden";
import { probeOf } from "./context";
import type { ApiContext } from "./context";
import { contentDescriptorsOf } from "./definition";
import {
	type RunRecord,
	diffCount,
	displayOfFields,
	metricSegment,
	msBetween,
	numericMetricLeaves,
	round4,
	selectPrimaryMetricName,
	toRunSummary,
} from "./journal";

type Row = Record<string, unknown>;

function formatClusterFields(
	fields: Record<string, unknown> | null | undefined,
	keys: readonly string[],
): string {
	if (!fields || keys.length === 0) return "—";
	const parts = keys
		.map((key) => fields[key])
		.filter((value) => value !== undefined && value !== null)
		.map((value) =>
			typeof value === "string" ||
			typeof value === "number" ||
			typeof value === "boolean"
				? String(value)
				: stableStringify(value),
		);
	return parts.length > 0 ? parts.join(", ") : "—";
}

const KEY_CANDIDATE_RE = /(?:Id|_id|Key|_key)$/;

function isNonEmptyKeyScalar(value: unknown): value is string | number {
	return (
		(typeof value === "string" && value.length > 0) ||
		(typeof value === "number" && Number.isFinite(value))
	);
}

/** Require candidate `keyField` values to be present and unique across EACH array
 *  before aligning; otherwise returns `null` (never falsely aligns duplicate keys). */
export function inferUniqueKeyField(
	arrayA: readonly Record<string, unknown>[],
	arrayB: readonly Record<string, unknown>[],
	explicitCandidates?: readonly string[],
): string | null {
	if (arrayA.length === 0 || arrayB.length === 0) return null;
	const sampleKeys: string[] = [];
	const seenSampleKeys = new Set<string>();
	for (const item of [...arrayA, ...arrayB]) {
		for (const key of Object.keys(item ?? {})) {
			if (!seenSampleKeys.has(key)) {
				seenSampleKeys.add(key);
				sampleKeys.push(key);
			}
		}
	}
	const candidates = explicitCandidates ?? [
		"itemKey",
		"id",
		"key",
		...sampleKeys.filter((k) => KEY_CANDIDATE_RE.test(k)),
		...sampleKeys,
	];
	const checked = new Set<string>();
	for (const candidate of candidates) {
		if (checked.has(candidate)) continue;
		checked.add(candidate);
		const valsA = arrayA.map((item) => item[candidate]);
		const valsB = arrayB.map((item) => item[candidate]);
		if (
			!valsA.every(isNonEmptyKeyScalar) ||
			!valsB.every(isNonEmptyKeyScalar)
		) {
			continue;
		}
		if (
			new Set(valsA.map(String)).size !== arrayA.length ||
			new Set(valsB.map(String)).size !== arrayB.length
		) {
			continue;
		}
		return candidate;
	}
	return null;
}

export function inferComparisonKeys(
	pairs: Array<{ ra: RunGoldenRowDto; rb: RunGoldenRowDto }>,
	clusterBy?: string | readonly string[],
): string[] {
	if (clusterBy !== undefined) {
		return typeof clusterBy === "string" ? [clusterBy] : [...clusterBy];
	}
	const changed: string[] = [];
	const seen = new Set<string>();
	for (const { ra, rb } of pairs) {
		if (
			!ra.matched ||
			!rb.matched ||
			!ra.candidateFields ||
			!rb.candidateFields
		)
			continue;
		const keys = new Set([
			...Object.keys(ra.candidateFields),
			...Object.keys(rb.candidateFields),
		]);
		for (const key of keys) {
			if (
				stableStringify(ra.candidateFields[key]) !==
					stableStringify(rb.candidateFields[key]) &&
				!seen.has(key)
			) {
				seen.add(key);
				changed.push(key);
			}
		}
	}
	if (changed.length > 0) return changed;
	const matchedA = pairs
		.map((p) => p.ra.candidateFields)
		.filter((f): f is Record<string, unknown> => !!f);
	const matchedB = pairs
		.map((p) => p.rb.candidateFields)
		.filter((f): f is Record<string, unknown> => !!f);
	for (const { ra, rb } of pairs) {
		const sample = ra.candidateFields ?? rb.candidateFields;
		if (!sample) continue;
		const fallbackKeys = Object.keys(sample).filter((key) => {
			if (String(sample[key] ?? "") === ra.goldenText) return false;
			if (
				(matchedA.length > 1 || matchedB.length > 1) &&
				KEY_CANDIDATE_RE.test(key) &&
				inferUniqueKeyField(matchedA, matchedB, [key]) === key
			) {
				return false;
			}
			return true;
		});
		if (fallbackKeys.length > 0) {
			return [fallbackKeys[fallbackKeys.length - 1] as string];
		}
	}
	return [];
}

export interface ItemDiffOptions {
	identityField?: string;
	contentByField?: Readonly<Record<string, ContentDescriptor>>;
}

/** Item-level diff aligned by goldenId (Phase A realItemDiff mechanic). */
export function itemDiffOf(
	a: RunGoldenComparisonDto,
	b: RunGoldenComparisonDto,
	clusterBy?: string | readonly string[],
	options?: ItemDiffOptions,
): CompareResult["itemDiff"] {
	const rows: CompareResult["itemDiff"]["rows"] = [];
	let added = 0;
	let removed = 0;
	let moved = 0;
	let unchanged = 0;
	const queueByIdB = new Map<string, RunGoldenRowDto[]>();
	for (const row of b.rows) {
		const list = queueByIdB.get(row.goldenId);
		if (list) list.push(row);
		else queueByIdB.set(row.goldenId, [row]);
	}
	const pairs: Array<{ ra: RunGoldenRowDto; rb: RunGoldenRowDto }> = [];
	const initialKeys =
		clusterBy !== undefined
			? typeof clusterBy === "string"
				? [clusterBy]
				: [...clusterBy]
			: [];
	for (const ra of a.rows) {
		const list = queueByIdB.get(ra.goldenId);
		const rb = list?.shift();
		if (rb) {
			pairs.push({ ra, rb });
		} else if (ra.matched) {
			removed += 1;
			const ga = formatClusterFields(ra.candidateFields, initialKeys);
			rows.push({ name: ra.goldenText, change: "removed", a: ga, b: null });
		}
	}
	for (const remaining of queueByIdB.values()) {
		for (const rb of remaining) {
			if (!rb.matched) continue;
			added += 1;
			const gb = formatClusterFields(rb.candidateFields, initialKeys);
			rows.push({ name: rb.goldenText, change: "added", a: null, b: gb });
		}
	}
	const keys = inferComparisonKeys(pairs, clusterBy);
	for (const { ra, rb } of pairs) {
		const ga = ra.matched
			? formatClusterFields(ra.candidateFields, keys)
			: null;
		const gb = rb.matched
			? formatClusterFields(rb.candidateFields, keys)
			: null;
		if (ra.matched && !rb.matched) {
			removed += 1;
			rows.push({ name: ra.goldenText, change: "removed", a: ga, b: null });
		} else if (!ra.matched && rb.matched) {
			added += 1;
			rows.push({ name: rb.goldenText, change: "added", a: null, b: gb });
		} else if (ra.matched && rb.matched && ga !== gb) {
			moved += 1;
			rows.push({ name: ra.goldenText, change: "moved", a: ga, b: gb });
		} else if (ra.matched && rb.matched) {
			unchanged += 1;
		}
	}

	const countRunOnly = (
		entries: RunGoldenComparisonDto["runOnly"],
	): Map<string, number> => {
		const counts = new Map<string, number>();
		for (const entry of entries) {
			const weight =
				typeof entry.count === "number" && entry.count > 0 ? entry.count : 1;
			counts.set(entry.text, (counts.get(entry.text) ?? 0) + weight);
		}
		return counts;
	};
	const runOnlyA = countRunOnly(a.runOnly);
	const runOnlyB = countRunOnly(b.runOnly);
	const allRunOnlyTexts = new Set([...runOnlyA.keys(), ...runOnlyB.keys()]);
	for (const text of allRunOnlyTexts) {
		const ca = runOnlyA.get(text) ?? 0;
		const cb = runOnlyB.get(text) ?? 0;
		if (cb > ca) {
			for (let i = 0; i < cb - ca; i += 1) {
				added += 1;
				rows.push({ name: text, change: "added", a: null, b: "run-only" });
			}
		} else if (ca > cb) {
			for (let i = 0; i < ca - cb; i += 1) {
				removed += 1;
				rows.push({ name: text, change: "removed", a: "run-only", b: null });
			}
		}
	}

	const valueLabel = keys.length > 0 ? keys.join(", ") : undefined;
	const identityContent = options?.identityField
		? options.contentByField?.[options.identityField]
		: undefined;
	const clusterContent =
		keys.length === 1 && keys[0]
			? options?.contentByField?.[keys[0]]
			: undefined;

	return {
		removed,
		added,
		moved,
		unchanged,
		...(valueLabel ? { valueLabel } : {}),
		...(identityContent ? { identityContent } : {}),
		...(clusterContent ? { clusterContent } : {}),
		rows,
	};
}

function extractResultItemArray(
	result: unknown,
	itemizer?: (res: unknown) => Array<Record<string, unknown>>,
): Record<string, unknown>[] | null {
	if (itemizer) {
		try {
			const items = itemizer(result);
			if (Array.isArray(items)) return items;
		} catch {
			/* fall back to structural array extraction */
		}
	}
	if (
		Array.isArray(result) &&
		result.every((el) => !!el && typeof el === "object" && !Array.isArray(el))
	) {
		return result as Record<string, unknown>[];
	}
	if (result && typeof result === "object" && !Array.isArray(result)) {
		const rec = result as Record<string, unknown>;
		for (const val of Object.values(rec)) {
			if (
				Array.isArray(val) &&
				val.every((el) => !!el && typeof el === "object" && !Array.isArray(el))
			) {
				return val as Record<string, unknown>[];
			}
		}
	}
	return null;
}

export function itemDiffFromArrays(
	arrayA: readonly Record<string, unknown>[],
	arrayB: readonly Record<string, unknown>[],
	options?: {
		identityField?: string;
		clusterBy?: string | readonly string[];
		contentByField?: Readonly<Record<string, ContentDescriptor>>;
	},
): { keyField: string | null; diff: CompareResult["itemDiff"] } {
	const explicitCandidates = options?.identityField
		? [options.identityField]
		: undefined;
	const keyField =
		inferUniqueKeyField(arrayA, arrayB, explicitCandidates) ??
		(explicitCandidates ? inferUniqueKeyField(arrayA, arrayB) : null);
	if (!keyField) {
		return {
			keyField: null,
			diff: { removed: 0, added: 0, moved: 0, unchanged: 0, rows: [] },
		};
	}
	const mapA = new Map(arrayA.map((item) => [String(item[keyField]), item]));
	const mapB = new Map(arrayB.map((item) => [String(item[keyField]), item]));
	const clusterKeys =
		options?.clusterBy !== undefined
			? typeof options.clusterBy === "string"
				? [options.clusterBy]
				: [...options.clusterBy]
			: (() => {
					const changed: string[] = [];
					const seen = new Set<string>();
					for (const [k, ia] of mapA) {
						const ib = mapB.get(k);
						if (!ib) continue;
						for (const prop of new Set([
							...Object.keys(ia),
							...Object.keys(ib),
						])) {
							if (prop === keyField || seen.has(prop)) continue;
							if (stableStringify(ia[prop]) !== stableStringify(ib[prop])) {
								seen.add(prop);
								changed.push(prop);
							}
						}
					}
					if (changed.length > 0) return changed;
					const sample = arrayA[0] ?? arrayB[0] ?? {};
					const rest = Object.keys(sample).filter((p) => p !== keyField);
					return rest.length > 0 ? [rest[0] as string] : [];
				})();

	const rows: CompareResult["itemDiff"]["rows"] = [];
	let added = 0;
	let removed = 0;
	let moved = 0;
	let unchanged = 0;
	const nameOf = (item: Record<string, unknown>, k: string) =>
		displayOfFields(item, k, [keyField]);
	for (const [k, ia] of mapA) {
		const ib = mapB.get(k);
		if (!ib) {
			removed += 1;
			rows.push({
				name: nameOf(ia, k),
				change: "removed",
				a: formatClusterFields(ia, clusterKeys),
				b: null,
			});
			continue;
		}
		const va = formatClusterFields(ia, clusterKeys);
		const vb = formatClusterFields(ib, clusterKeys);
		if (va !== vb) {
			moved += 1;
			rows.push({ name: nameOf(ib, k), change: "moved", a: va, b: vb });
		} else {
			unchanged += 1;
		}
	}
	for (const [k, ib] of mapB) {
		if (mapA.has(k)) continue;
		added += 1;
		rows.push({
			name: nameOf(ib, k),
			change: "added",
			a: null,
			b: formatClusterFields(ib, clusterKeys),
		});
	}
	const valueLabel =
		clusterKeys.length > 0 ? clusterKeys.join(", ") : undefined;
	const identityContent = options?.contentByField?.[keyField];
	const clusterContent =
		clusterKeys.length === 1 && clusterKeys[0]
			? options?.contentByField?.[clusterKeys[0]]
			: undefined;
	return {
		keyField,
		diff: {
			removed,
			added,
			moved,
			unchanged,
			...(valueLabel ? { valueLabel } : {}),
			...(identityContent ? { identityContent } : {}),
			...(clusterContent ? { clusterContent } : {}),
			rows,
		},
	};
}

interface StepIo {
	stepId: string;
	inputHash: string;
	outputHash: string;
	input: unknown;
	output: unknown;
}

async function stepIos(client: Client, runId: string): Promise<StepIo[]> {
	const rows = (
		await client.execute({
			sql: `SELECT step_id,
			             CAST(input_json AS BLOB) AS input_json, typeof(input_json) AS input_json_storage,
			             CAST(output_json AS BLOB) AS output_json, typeof(output_json) AS output_json_storage
			      FROM steps WHERE run_id = ? ORDER BY started_at, step_row_id`,
			args: [runId],
		})
	).rows as unknown as Row[];
	return rows.map((row) => {
		const inputRaw = decodeStoredBody(row.input_json, row.input_json_storage);
		const outputRaw = decodeStoredBody(
			row.output_json,
			row.output_json_storage,
		);
		const inputText = inputRaw == null ? "" : String(inputRaw);
		const outputText = outputRaw == null ? "" : String(outputRaw);
		return {
			stepId: String(row.step_id),
			inputHash: contentHash(inputText),
			outputHash: contentHash(outputText),
			input: storedJson(inputRaw),
			output: storedJson(outputRaw),
		};
	});
}

async function checkDetailsByRun(
	client: Client,
	runId: string,
	fallback: ReadonlyArray<{ name: string; status: string }>,
): Promise<Map<string, { status: string; details?: unknown }>> {
	const map = new Map<string, { status: string; details?: unknown }>();
	for (const c of fallback) {
		map.set(c.name, { status: c.status });
	}
	try {
		const rows = (
			await client.execute({
				sql: `SELECT name, status, CAST(details_json AS BLOB) AS details_json,
				             typeof(details_json) AS details_json_storage
				      FROM checks WHERE run_id = ? ORDER BY created_at, check_id`,
				args: [runId],
			})
		).rows as unknown as Row[];
		for (const row of rows) {
			const details = storedJson(
				decodeStoredBody(row.details_json, row.details_json_storage),
			);
			map.set(String(row.name), {
				status: String(row.status),
				...(details !== undefined && details !== null ? { details } : {}),
			});
		}
	} catch {
		/* keep fallback checks from RunRecord */
	}
	return map;
}

async function resultOf(client: Client, runId: string): Promise<unknown> {
	try {
		const artifact = await getArtifact(client, runId, "result");
		return bodyValue(artifact.raw, true);
	} catch {
		return null;
	}
}

const usd = (v: number): string => `$${v.toFixed(4)}`;

export async function compareOf(
	ctx: ApiContext,
	aId: string,
	bId: string,
	index: RunRecord[],
): Promise<CompareResult | null> {
	const find = (id: string): RunRecord | undefined =>
		index.find((run) => run.id === id || run.id.slice(0, 8) === id);
	const a = find(aId);
	const b = find(bId);
	if (!a || !b) return null;
	const summaryA = toRunSummary(a);
	const summaryB = toRunSummary(b);
	const rgA = a.golden;
	const rgB = b.golden;

	const bindingOf = (probeId: string): string => {
		const binding = probeOf(ctx, probeId)?.golden;
		return binding?.file ?? binding?.set ?? "";
	};
	const sameDataset = a.datasetRef === b.datasetRef;
	const sameGolden =
		rgA && rgB
			? rgA.goldenTarget === rgB.goldenTarget
			: bindingOf(a.probeId) === bindingOf(b.probeId);
	const sameHash = a.probeHash === b.probeHash;
	const guards: string[] = [];
	if (!sameHash) {
		guards.push(
			`probe_hash A (${a.probeHash.slice(0, 8)}) ≠ B (${b.probeHash.slice(0, 8)}) — quality delta is not trustworthy; pick a run of the same version`,
		);
	}
	if (!sameDataset) {
		guards.push(
			"runs use different datasets — one dataset = one comparison series",
		);
	}
	if (!sameGolden) {
		guards.push("runs compare against different golden references");
	}
	if (!rgA)
		guards.push(`no persisted run_golden report for A (${a.id.slice(0, 8)})`);
	if (!rgB)
		guards.push(`no persisted run_golden report for B (${b.id.slice(0, 8)})`);

	const contractMetrics: readonly MetricContract[] =
		b.contractMetrics ?? a.contractMetrics ?? [];
	const contractByName = new Map(contractMetrics.map((c) => [c.name, c]));

	/* metrics A/B/Δ — structured v0.1.1 flattening + polarity/unit/primary + infrastructure. */
	const metricsA = numericMetricLeaves(a.metrics, a.contractMetrics);
	const metricsB = numericMetricLeaves(b.metrics, b.contractMetrics);
	const presentMetricNames = new Set(
		[...metricsA, ...metricsB]
			.map((m) => m.metricName)
			.filter((n): n is string => Boolean(n)),
	);
	const primaryMetricName = selectPrimaryMetricName(
		presentMetricNames,
		contractMetrics,
	);
	const names = [
		...new Set([...metricsA, ...metricsB].map((m) => m.name)),
	].sort();
	const userMetricsAB: CompareResult["metricsAB"] = names.map((name) => {
		const leafA = metricsA.find((m) => m.name === name);
		const leafB = metricsB.find((m) => m.name === name);
		const va = leafA?.value ?? null;
		const vb = leafB?.value ?? null;
		const metricName = leafB?.metricName ?? leafA?.metricName;
		const leafKey = leafB?.key ?? leafA?.key;
		const contract = metricName ? contractByName.get(metricName) : undefined;
		const seg = metricName ? metricSegment(metricName) : "";
		const isPrimary =
			primaryMetricName !== undefined &&
			metricName === primaryMetricName &&
			(!contract?.headlineKey
				? name === seg ||
					name === `${seg}.value` ||
					name === `${seg}.mean` ||
					name === `${seg}.total`
				: leafKey === contract.headlineKey);
		const polarity = contract?.polarity;
		const unit = contract?.unit;
		return {
			name,
			a: va,
			b: vb,
			delta: va == null || vb == null ? null : round4(vb - va),
			...(isPrimary ? { primary: true } : {}),
			...(polarity !== undefined
				? { polarity, invert: polarity === "lower" }
				: {}),
			...(unit !== undefined ? { unit } : {}),
		};
	});
	userMetricsAB.sort(
		(x, y) => Number(Boolean(y.primary)) - Number(Boolean(x.primary)),
	);

	const costA = round4(a.costUsd);
	const costB = round4(b.costUsd);
	const durA = round4(msBetween(a.startedAt, a.finishedAt) / 1000);
	const durB = round4(msBetween(b.startedAt, b.finishedAt) / 1000);
	const metricsAB: CompareResult["metricsAB"] = [
		...userMetricsAB,
		{
			name: "infrastructure.cost",
			a: costA,
			b: costB,
			delta: round4(costB - costA),
			invert: true,
			polarity: "lower",
			unit: "usd",
			origin: "infrastructure",
		},
		{
			name: "infrastructure.durationS",
			a: durA,
			b: durB,
			delta: round4(durB - durA),
			invert: true,
			polarity: "lower",
			unit: "s",
			origin: "infrastructure",
		},
	];

	const goldenAB: CompareResult["goldenAB"] = [];
	if (rgA && rgB) {
		const push = (
			measure: string,
			va: number,
			vb: number,
			invert: boolean,
		): void => {
			goldenAB.push({
				measure,
				a: va,
				b: vb,
				delta: round4(vb - va),
				invert,
			});
		};
		push("matched", rgA.totals.matched, rgB.totals.matched, false);
		push("missing", rgA.totals.missing, rgB.totals.missing, true);
		push(
			"run-only",
			rgA.totals.runOnlyClusters,
			rgB.totals.runOnlyClusters,
			true,
		);
		push(
			"run-only near-misses",
			rgA.totals.runOnlyLinked,
			rgB.totals.runOnlyLinked,
			true,
		);
		if (rgA.partition?.status === "ok" && rgB.partition?.status === "ok") {
			push("partition ARI", rgA.partition.ari, rgB.partition.ari, false);
			push("partition F1", rgA.partition.f1, rgB.partition.f1, false);
		}
	}

	const probeDef = probeOf(ctx, b.probeId) ?? probeOf(ctx, a.probeId);
	const partition = probeDef?.stability?.partition;
	const clusterBy =
		partition && !("extract" in partition) ? partition.clusterBy : undefined;
	const identityField =
		typeof probeDef?.stability?.identity === "string"
			? probeDef.stability.identity
			: undefined;
	const contentByField = contentDescriptorsOf(undefined, probeDef);

	/* checks diffs + step diffs + full result diff (no cap). */
	const [stepsA, stepsB, resultA, resultB, checksMapA, checksMapB] =
		await Promise.all([
			stepIos(ctx.client, a.id),
			stepIos(ctx.client, b.id),
			resultOf(ctx.client, a.id),
			resultOf(ctx.client, b.id),
			checkDetailsByRun(ctx.client, a.id, a.checks),
			checkDetailsByRun(ctx.client, b.id, b.checks),
		]);

	const allCheckNames = [
		...new Set([...checksMapA.keys(), ...checksMapB.keys()]),
	];
	const checkDiffs: NonNullable<CompareResult["checkDiffs"]> =
		allCheckNames.map((name) => {
			const ca = checksMapA.get(name);
			const cb = checksMapB.get(name);
			const statusA = (ca?.status ?? null) as CheckStatus | null;
			const statusB = (cb?.status ?? null) as CheckStatus | null;
			return {
				name,
				statusA,
				statusB,
				changed:
					statusA !== statusB ||
					stableStringify(ca?.details ?? null) !==
						stableStringify(cb?.details ?? null),
				...(ca?.details !== undefined ? { detailsA: ca.details } : {}),
				...(cb?.details !== undefined ? { detailsB: cb.details } : {}),
			};
		});
	const checkFlips = checkDiffs.filter(
		(c) => c.statusA !== null && c.statusB !== null && c.statusA !== c.statusB,
	).length;

	const itemDiff: CompareResult["itemDiff"] =
		rgA && rgB
			? itemDiffOf(rgA, rgB, clusterBy, { identityField, contentByField })
			: (() => {
					const itemsA =
						resultA != null
							? extractResultItemArray(resultA, probeDef?.stability?.items)
							: null;
					const itemsB =
						resultB != null
							? extractResultItemArray(resultB, probeDef?.stability?.items)
							: null;
					if (!itemsA || !itemsB) {
						return { removed: 0, added: 0, moved: 0, unchanged: 0, rows: [] };
					}
					return itemDiffFromArrays(itemsA, itemsB, {
						identityField,
						clusterBy,
						contentByField,
					}).diff;
				})();

	const stepIds = [...new Set([...stepsA, ...stepsB].map((s) => s.stepId))];
	const stepDiffs: CompareResult["stepDiffs"] = stepIds.map((stepId) => {
		const sa = stepsA.find((s) => s.stepId === stepId);
		const sb = stepsB.find((s) => s.stepId === stepId);
		return {
			stepId,
			deltaIn: sa && sb ? diffCount(sa.input, sb.input) : 0,
			deltaOut: sa && sb ? diffCount(sa.output, sb.output) : 0,
			changed:
				(sa?.inputHash ?? "") !== (sb?.inputHash ?? "") ||
				(sa?.outputHash ?? "") !== (sb?.outputHash ?? ""),
		};
	});
	const changedSteps = stepDiffs.filter((step) => step.changed).length;
	const resultDiffCount =
		resultA != null && resultB != null ? diffCount(resultA, resultB) : 0;

	/* verdict from the REAL deltas (no invented narrative), rounding delta with round4 and respecting polarity. */
	const covA = rgA?.totals.matched ?? null;
	const covB = rgB?.totals.matched ?? null;
	const coverageClause =
		covA != null && covB != null && rgA && rgB
			? covA === covB
				? `the same coverage ${covB}/${rgB.totals.golden}`
				: `coverage ${covA}/${rgA.totals.golden} → ${covB}/${rgB.totals.golden}`
			: "no persisted coverage comparison";
	const headlineA = a.headline.value;
	const headlineB = b.headline.value;
	const headlineDelta =
		headlineA != null && headlineB != null
			? round4(headlineB - headlineA)
			: null;
	const headlineMetricRow = userMetricsAB.find(
		(m) => m.name === b.headline.source || m.primary === true,
	);
	const headlinePolarity: MetricPolarity | undefined =
		headlineMetricRow?.polarity;
	const headlineDirectionWord =
		headlineDelta != null && headlineDelta !== 0
			? headlinePolarity === "lower"
				? headlineDelta < 0
					? "Lower"
					: "Higher"
				: headlineDelta > 0
					? "More"
					: "Fewer"
			: "";
	const headlineClause =
		headlineA == null || headlineB == null
			? "Headline metric unavailable for comparison"
			: a.headline.source !== b.headline.source
				? `Headline metric changed: ${a.headline.label} ${headlineA} (${a.headline.source}) → ${b.headline.label} ${headlineB} (${b.headline.source})`
				: headlineDelta !== null && headlineDelta !== 0
					? `${headlineDirectionWord} ${b.headline.label.toLowerCase()} (${headlineA} → ${headlineB}, ${headlineDelta > 0 ? "+" : ""}${headlineDelta})`
					: `${summaryB.headline.label} unchanged (${headlineB})`;
	const costClause =
		costB < costA
			? `cheaper: ${usd(costA)} → ${usd(costB)}`
			: costB > costA
				? `costlier: ${usd(costA)} → ${usd(costB)}`
				: `same cost ${usd(costB)}`;
	const headlineTone =
		headlineDelta == null || headlineDelta === 0 || !headlinePolarity
			? "neutral"
			: headlinePolarity === "lower"
				? headlineDelta < 0
					? "success"
					: "warning"
				: headlinePolarity === "higher"
					? headlineDelta > 0
						? "success"
						: "warning"
					: "neutral";
	const verdict: CompareResult["verdict"] = !sameHash
		? {
				tone: "warning",
				sentence:
					"Comparison in question: runs on different definition versions. Numbers shown but the quality delta is not trustworthy.",
			}
		: {
				tone:
					covA != null && covB != null
						? covB > covA
							? "success"
							: covB < covA
								? "warning"
								: costB <= costA
									? "success"
									: "warning"
						: headlineTone,
				sentence: `${headlineClause} at ${coverageClause} — ${costClause}, ${durA}s → ${durB}s.`,
			};

	return {
		a: summaryA,
		b: summaryB,
		comparability: { sameDataset, sameGolden, sameHash, guards },
		verdict,
		counters: { improved: itemDiff.added, regressed: itemDiff.removed },
		checkFlips,
		changedSteps,
		metricsAB,
		goldenAB,
		checkDiffs,
		itemDiff,
		stepDiffs,
		resultDiffCount,
	};
}
