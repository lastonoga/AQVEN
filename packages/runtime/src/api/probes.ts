/**
 * Probe reads (backend-gaps #1/#2/#3/#6): ProbeSummary / ProbeDetail /
 * ProbeVersion[] from the journal + persisted reports + live registry.
 * Quality first (P1): coverage/ARI from persisted run_golden reports only;
 * trend = honest null gaps (no invented series, §5.10); cost = Σ attempts of
 * the latest 12 done runs (§8.9); regression = real coverage drop between the
 * two latest persisted points (never invented).
 */
import path from "node:path";
import type {
	KpiDescriptor,
	ProbeDetail,
	ProbeSummary,
	ProbeVersion,
} from "@aqven/shared";
import type { Freshness } from "@aqven/shared";
import type { Client } from "@libsql/client";
import { decodeStoredBody, storedJson } from "../journal-read/dto";
import { diffFingerprintInputs, readStabilityReportMeta } from "../lifecycle";
import { validateProbeDefinition } from "../probe-validate";
import {
	embedderModelOf,
	embedderOf,
	goldenStateOf,
	lifecycleCtx,
	probeOf,
} from "./context";
import type { ApiContext } from "./context";
import { latestDefinition, probeDefinitionOf } from "./definition";
import {
	buildStaleReasons,
	freshnessOf,
	recomputeAvailability,
} from "./freshness";
import { goldenBindingOf } from "./golden";
import {
	type RunRecord,
	datasetLabelOf,
	datasetMeta,
	msBetween,
	resolveCoverageThreshold,
	round4,
} from "./journal";
import { readRunGoldenView, runGoldenFreshnessOf } from "./runs";

type Row = Record<string, unknown>;

const usd = (v: number): string => `$${v.toFixed(4)}`;
const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

export interface ProbeAggregates {
	probeId: string;
	runs: RunRecord[];
	done: RunRecord[];
	latestRun: RunRecord | null;
	latestReportRun: RunRecord | null;
	rollup: {
		runs: number;
		done: number;
		error: number;
		aborted: number;
		running: number;
	};
	costLatest12Done: number;
	versions: number;
	datasets: Array<{ ref: string; label: string; note?: string }>;
	primaryDatasetRef: string;
	description: string;
	hash: string;
	model: string;
}

export async function probeAggregatesOf(
	ctx: ApiContext,
	probeId: string,
	index: RunRecord[],
): Promise<ProbeAggregates> {
	const runs = index.filter((run) => run.probeId === probeId);
	const done = runs.filter((run) => run.status === "done");
	const latestRun = runs[0] ?? null;
	const latestReportRun = runs.find((run) => run.golden != null) ?? null;
	const snapshot = await latestDefinition(ctx.client, probeId);
	const versionCount = Number(
		(
			await ctx.client.execute({
				sql: "SELECT count(*) AS n FROM definitions WHERE id = ? AND kind = 'probe'",
				args: [probeId],
			})
		).rows[0]?.n ?? 0,
	);
	const refCounts = new Map<string, { count: number; lastUsed: string }>();
	for (const run of runs) {
		const entry = refCounts.get(run.datasetRef) ?? { count: 0, lastUsed: "" };
		entry.count += 1;
		if (run.startedAt > entry.lastUsed) entry.lastUsed = run.startedAt;
		refCounts.set(run.datasetRef, entry);
	}
	const datasets = [...refCounts.entries()]
		.sort(
			(a, b) =>
				b[1].count - a[1].count || b[1].lastUsed.localeCompare(a[1].lastUsed),
		)
		.map(([ref]) => ({
			ref,
			label: datasetLabelOf(ref),
			note: datasetMeta(ref).note,
		}));
	const content = snapshot?.content ?? {};
	const inferences = (content.inferences ?? []) as Array<{
		agent?: { model?: unknown };
	}>;
	return {
		probeId,
		runs,
		done,
		latestRun,
		latestReportRun,
		rollup: {
			runs: runs.length,
			done: done.length,
			error: runs.filter((run) => run.status === "error").length,
			aborted: runs.filter((run) => run.status === "aborted").length,
			running: runs.filter((run) => run.status === "running").length,
		},
		costLatest12Done: done
			.slice(0, 12)
			.reduce((sum, run) => sum + run.costUsd, 0),
		versions: versionCount,
		datasets,
		primaryDatasetRef: datasets[0]?.ref ?? "",
		description:
			typeof content.description === "string" ? content.description : probeId,
		hash: snapshot?.hash ?? "",
		model:
			latestRun?.modelRequested ??
			(inferences.find((inf) => typeof inf.agent?.model === "string")?.agent
				?.model as string | undefined) ??
			"",
	};
}

/** Probe-level freshness: latest persisted run_golden report, else the latest
 *  matrix report. Read errors degrade to null (never a fake state). */
async function probeFreshness(
	ctx: ApiContext,
	agg: ProbeAggregates,
): Promise<{ freshness: Freshness | null; stale: boolean }> {
	const definition = probeOf(ctx, agg.probeId);
	try {
		if (agg.latestReportRun) {
			const freshness = await runGoldenFreshnessOf(
				ctx,
				agg.latestReportRun.id,
				agg.probeId,
				agg.latestReportRun.status,
			);
			if (freshness) {
				return { freshness, stale: freshness.state === "stale" };
			}
		}
		const matrixIds = [
			...new Set(
				agg.runs
					.filter((run) => run.matrixId)
					.map((run) => run.matrixId as string),
			),
		];
		if (matrixIds.length > 0) {
			const latestMatrix = matrixIds
				.map((matrixId) => ({
					matrixId,
					lastStarted: Math.max(
						...agg.runs
							.filter((run) => run.matrixId === matrixId)
							.map((run) => Date.parse(run.startedAt)),
					),
				}))
				.sort((a, b) => b.lastStarted - a.lastStarted)[0];
			if (latestMatrix) {
				const golden = await goldenStateOf(ctx, agg.probeId);
				const read = await readStabilityReportMeta(
					latestMatrix.matrixId,
					lifecycleCtx(ctx),
					golden,
				);
				if (read.state !== "not_computed") {
					const loaded = ctx.probes.get(agg.probeId);
					const inputDiff =
						read.state === "stale" && read.storedInputs
							? diffFingerprintInputs(read.storedInputs, read.currentInputs)
							: [];
					const staleReasons =
						inputDiff.length > 0
							? inputDiff
							: await buildStaleReasons(read.state, {
									computedAt: read.computedAt,
									...(loaded
										? { probeDir: path.join(ctx.probeDir, loaded.dir) }
										: {}),
									...(definition?.golden?.file
										? { goldenFile: definition.golden.file }
										: {}),
									storedEmbeddingModel: read.embeddingModel,
									currentEmbeddingModel: embedderModelOf(
										embedderOf(ctx, definition),
									),
								});
					const freshness = freshnessOf(
						read.state,
						read.computedAt,
						staleReasons,
						recomputeAvailability(ctx, definition?.stability),
					);
					return { freshness, stale: read.state === "stale" };
				}
			}
		}
	} catch {
		/* freshness unreadable (e.g. golden file gone) — honest null */
	}
	return { freshness: null, stale: false };
}

/** Honest trend: coverage of the latest 12 runs in chronological order
 *  ([oldest, ..., newest]), null without a persisted run_golden report
 *  or an empty golden set (never interpolate). */
export function trendOf(runs: RunRecord[]): (number | null)[] {
	return runs
		.slice(0, 12)
		.reverse()
		.map((run) =>
			run.coverage && run.coverage.total > 0
				? run.coverage.matched / run.coverage.total
				: null,
		);
}

/* Perf (owner @669/@676): NO response cache. Summaries are cheap now — the
 * run index reads persisted stats_json (no attempts scan), freshness reads
 * preloaded golden + persisted result hashes (no blob re-hash). Every request
 * computes live from invariants; nothing is masked behind a TTL. */
export async function probeSummariesOf(
	ctx: ApiContext,
	index: RunRecord[],
): Promise<ProbeSummary[]> {
	const probeIds = [...new Set(index.map((run) => run.probeId))].sort();
	const summaries: ProbeSummary[] = await Promise.all(
		probeIds.map(async (probeId) => {
			const agg = await probeAggregatesOf(ctx, probeId, index);
			const { stale } = await probeFreshness(ctx, agg);
			const reportRun = agg.latestReportRun;
			const report = reportRun?.golden ?? null;
			const coveragePoints = agg.runs.filter(
				(run) => run.coverage != null && run.coverage.total > 0,
			);
			const latestCoverage = coveragePoints[0]?.coverage;
			const previousCoverage = coveragePoints[1]?.coverage;
			const regression =
				latestCoverage != null &&
				previousCoverage != null &&
				latestCoverage.matched / latestCoverage.total <
					previousCoverage.matched / previousCoverage.total;
			return {
				id: probeId,
				description: agg.description,
				datasets: agg.datasets,
				latestRun: agg.latestRun
					? {
							id: agg.latestRun.id,
							status: agg.latestRun.status as NonNullable<
								ProbeSummary["latestRun"]
							>["status"],
							startedAt: agg.latestRun.startedAt,
						}
					: null,
				runsTotal: agg.rollup.runs,
				runsOk: agg.rollup.done,
				versions: agg.versions,
				coverage: reportRun?.coverage ?? null,
				ari: report?.partition?.status === "ok" ? report.partition.ari : null,
				costUsd: round4(agg.costLatest12Done),
				regression,
				stale,
				trend: trendOf(agg.runs),
			};
		}),
	);
	return summaries;
}

export async function probeDetailOf(
	ctx: ApiContext,
	probeId: string,
	index: RunRecord[],
): Promise<ProbeDetail | null> {
	if (!index.some((run) => run.probeId === probeId) && !probeOf(ctx, probeId)) {
		return null;
	}
	const agg = await probeAggregatesOf(ctx, probeId, index);
	const { freshness } = await probeFreshness(ctx, agg);
	const reportRun = agg.latestReportRun;
	const view = reportRun
		? await readRunGoldenView(ctx, reportRun.id, probeId, reportRun.status)
		: null;
	const report = view?.kind === "ok" ? view.report : null;
	const golden = await goldenBindingOf(ctx, probeId);
	const definition = await probeDefinitionOf(ctx, probeId);
	if (!definition) return null;

	const ariClause =
		report?.partition?.status === "ok"
			? ` (ARI ${report.partition.ari.toFixed(3)})`
			: "";
	const runsClause = `Runs: ${agg.rollup.done} of ${agg.rollup.runs} done, ${agg.rollup.error} error, ${agg.rollup.aborted} aborted, ${agg.rollup.running} running.`;
	const headline: ProbeDetail["headline"] = report
		? freshness?.state === "stale"
			? {
					tone: "warning",
					/* R63 (@572): the stale badge + reasons live in the freshness
					   strip ONLY — the verdict carries the decision (saved numbers),
					   never a second copy of the reasons. */
					sentence: `Saved numbers from the last computation: ${report.totals.matched} of ${report.totals.golden} reference items found${ariClause}, ${report.totals.missing} missing. ${runsClause}`,
					links: [
						{ label: "Open latest run", to: `/runs/${reportRun?.id ?? ""}` },
					],
				}
			: {
					tone: "success",
					sentence: `${report.totals.matched} of ${report.totals.golden} reference items found${ariClause}, ${report.totals.missing} missing. ${runsClause}`,
					links: [
						{ label: "Open latest run", to: `/runs/${reportRun?.id ?? ""}` },
					],
				}
		: agg.latestRun?.status === "error"
			? {
					tone: "error",
					sentence: "Latest run failed. Partial data, no verdict.",
				}
			: agg.latestRun?.status === "running" ||
					agg.latestRun?.status === "evaluating"
				? { tone: "info", sentence: "Run in progress. No verdict yet." }
				: agg.latestRun
					? {
							tone: "success",
							sentence: `Probe is healthy: ${agg.rollup.done} of ${agg.rollup.runs} runs successful.`,
						}
					: null;

	const qualityKpis: KpiDescriptor[] = [];
	const coverageThreshold = resolveCoverageThreshold({
		goldenTargets: definition.goldenTargets ?? golden.targets,
		contractChecks: definition.checks,
	});
	if (report) {
		qualityKpis.push({
			label: "Found from reference",
			termKey: "coverage",
			value: `${report.totals.matched}/${report.totals.golden}`,
			meter: {
				kind: "ratio",
				value: report.totals.golden
					? report.totals.matched / report.totals.golden
					: 0,
				...(coverageThreshold !== undefined
					? { threshold: coverageThreshold }
					: {}),
			},
			secondary:
				coverageThreshold !== undefined
					? `${report.totals.missing} missing (threshold ${Math.round(coverageThreshold * 100)}%)`
					: `${report.totals.missing} missing`,
			link: {
				label: "open Golden →",
				to: `/runs/${reportRun?.id ?? ""}?tab=golden`,
			},
		});
		if (report.partition?.status === "ok") {
			qualityKpis.push({
				label: "Grouping agreement",
				termKey: "ari",
				value: round4(report.partition.ari),
				meter: { kind: "ari", value: report.partition.ari },
				secondary: `F1 ${round4(report.partition.f1)}`,
			});
		}
	}
	const checksRun =
		agg.done.find((run) => run.checks.length > 0) ?? agg.latestRun;
	if (checksRun && checksRun.checks.length > 0) {
		const passed = checksRun.checks.filter((c) => c.status === "passed").length;
		qualityKpis.push({
			label: "Contract checks",
			termKey: "checks",
			value: `${passed}/${checksRun.checks.length}`,
			meter: {
				kind: "ratio",
				value: passed / checksRun.checks.length,
			},
			secondary: checksRun.checks.map((c) => c.name).join(", "),
		});
	}
	const processKpis: KpiDescriptor[] = [
		{
			label: "Cost",
			termKey: "cost",
			value: usd(agg.costLatest12Done),
			secondary: "latest 12 done runs",
		},
		{ label: "Versions", value: agg.versions },
	];
	if (agg.latestRun) {
		processKpis.push(
			{
				label: "Attempts",
				termKey: "attempts",
				value: `${agg.latestRun.attempts.ok}/${agg.latestRun.attempts.total} ok`,
			},
			{
				label: "Duration",
				termKey: "duration",
				value: secs(
					msBetween(agg.latestRun.startedAt, agg.latestRun.finishedAt),
				),
			},
		);
	}
	const primary = agg.primaryDatasetRef;
	/* R75: the SAME validate the CLI runs (probe-validate.ts), with a journal
	 * loader so golden SET bindings are checked against the live DB too.
	 * Additive: only probes with issues/warnings carry the field (healthy
	 * payloads byte-identical). A validate read error degrades to absent —
	 * never a fake state (same convention as probeFreshness). */
	let validation: ProbeDetail["validation"];
	const liveDefinition = probeOf(ctx, probeId);
	if (liveDefinition) {
		try {
			const result = await validateProbeDefinition(liveDefinition, {
				config: ctx.config,
				allProbes: [...ctx.probes.values()].map((entry) => entry.definition),
				loadGoldenSetRows: async (setName) => {
					const set = (
						await ctx.client.execute({
							sql: `SELECT golden_id FROM golden_sets
							      WHERE name = ? AND status = 'approved'
							      ORDER BY version DESC LIMIT 1`,
							args: [setName],
						})
					).rows[0];
					if (!set) return [];
					const items = await ctx.client.execute({
						sql: "SELECT item_key, payload_json FROM golden_items WHERE golden_id = ?",
						args: [String(set.golden_id)],
					});
					return items.rows.map((row) => ({
						item_key: String(row.item_key),
						payload_json: row.payload_json,
					}));
				},
			});
			if (result.issues.length > 0 || result.warnings.length > 0) {
				validation = { issues: result.issues, warnings: result.warnings };
			}
		} catch {
			/* validate unreadable (e.g. golden file gone) — honest absence */
		}
	}
	return {
		id: probeId,
		hash: agg.hash.slice(0, 8),
		description: agg.description,
		model: agg.model,
		dataset: primary
			? { ref: primary, ...datasetMeta(primary) }
			: { ref: "", label: "", note: "" },
		rollup: agg.rollup,
		status: (agg.latestRun?.status ?? "done") as ProbeDetail["status"],
		freshness,
		golden,
		headline,
		qualityKpis,
		processKpis,
		definition,
		...(validation ? { validation } : {}),
	};
}

/* ---------- versions (real hashes, labels v2–v7, content-derived changes) ---------- */

export async function probeVersionsOf(
	client: Client,
	probeId: string,
): Promise<ProbeVersion[]> {
	const rows = (
		await client.execute({
			sql: `SELECT hash, version, created_at,
			             CAST(content_json AS BLOB) AS content_json,
			             typeof(content_json) AS content_json_storage
			      FROM definitions WHERE id = ? AND kind = 'probe'
			      ORDER BY created_at ASC`,
			args: [probeId],
		})
	).rows as unknown as Row[];
	const contents = rows.map((row) =>
		storedJson(decodeStoredBody(row.content_json, row.content_json_storage)),
	);
	return rows
		.map((row, index) => {
			let changes = "initial import";
			if (index > 0) {
				const prev = (contents[index - 1] ?? {}) as Record<string, unknown>;
				const current = (contents[index] ?? {}) as Record<string, unknown>;
				const keys = [
					...new Set([...Object.keys(prev), ...Object.keys(current)]),
				];
				const changed = keys.filter(
					(key) => JSON.stringify(prev[key]) !== JSON.stringify(current[key]),
				);
				changes =
					changed.length > 0
						? `changed: ${changed.join(", ")}`
						: "content identical (re-hash)";
			}
			return {
				label: `v${String(row.version)}${index === rows.length - 1 ? " (current)" : ""}`,
				hash: String(row.hash).slice(0, 8),
				date: String(row.created_at),
				changes,
			};
		})
		.reverse();
}
