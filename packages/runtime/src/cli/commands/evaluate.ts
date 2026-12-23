import { statSync, statfsSync } from "node:fs";
import path from "node:path";
import {
	createPlatformDb,
	createPlatformJournalWriteDb,
	createPlatformReadDb,
} from "@aqven/db";
import { Journal } from "@aqven/journal";
import {
	pruneWorkflowCheckpoints,
	resolveCheckpointRetentionDays,
} from "../../checkpoint-retention";
import { runStorageGc } from "../../checkpoints/storage-gc";
import { loadAqvenConfig } from "../../config";
import {
	type RecomputeEvaluationResult,
	recomputeRunEvaluation,
} from "../../lifecycle";
import {
	discoverPipelines,
	mergeRunnableDefinitions,
	resolvePipelinesDir,
} from "../../pipeline";
import { discoverProbes } from "../../registry";
import {
	type ParsedArgs,
	resolveCliDbUrl,
	resolveCliWorkspaceRoot,
	resolveProbesDir,
	resolveRunId,
} from "../env";

export async function evaluateCommand(parsed: ParsedArgs): Promise<number> {
	const subcommand = parsed.positionals[0];
	if (subcommand !== "recompute") {
		console.error(
			"evaluate recompute [<run-id>] [--probe <probe-id>] [--all] [--json]",
		);
		return 1;
	}
	const runIdArg = parsed.positionals[1];
	const probeFlag = parsed.flags.get("--probe");
	if (probeFlag === "true") {
		console.error("--probe requires a <probe-id> value");
		return 1;
	}
	const allFlag = parsed.flags.has("--all");
	const jsonFlag = parsed.flags.has("--json");
	const modeCount =
		(runIdArg ? 1 : 0) + (probeFlag ? 1 : 0) + (allFlag ? 1 : 0);
	if (modeCount !== 1) {
		console.error(
			"evaluate recompute requires exactly one of <run-id>, --probe <probe-id>, or --all",
		);
		return 1;
	}

	const probesDir = resolveProbesDir();
	const pipelinesDir = resolvePipelinesDir(probesDir);
	const [discovered, discoveredPipelines, config] = await Promise.all([
		discoverProbes(probesDir),
		discoverPipelines(pipelinesDir, probesDir),
		loadAqvenConfig(probesDir),
	]);
	const runnable = mergeRunnableDefinitions(
		discovered.probes,
		discoveredPipelines.pipelines,
	);
	if (probeFlag && !runnable.has(probeFlag)) {
		console.error(`Unknown probe "${probeFlag}".`);
		return 1;
	}

	const client = await createPlatformDb(resolveCliDbUrl());
	try {
		if (runIdArg) {
			const res = await recomputeRunEvaluation(runIdArg, {
				client,
				probes: runnable,
				pipelines: discoveredPipelines.pipelines,
				config,
			});
			if (jsonFlag) {
				console.log(
					JSON.stringify({ recomputed: 1, skipped: 0, runs: [res] }, null, 2),
				);
			} else {
				console.log(
					`  [1] ${res.runId.slice(0, 8)} (${res.probeId}): checks=${res.checksCount} metrics=${res.metricsCount}`,
				);
				console.log("recomputed 1 runs (0 skipped without result artifact)");
			}
			return 0;
		}

		const targetProbes = probeFlag ? [probeFlag] : [...runnable.keys()];
		if (targetProbes.length === 0) {
			if (jsonFlag) {
				console.log(
					JSON.stringify({ recomputed: 0, skipped: 0, runs: [] }, null, 2),
				);
			} else {
				console.log("recomputed 0 runs (0 skipped without result artifact)");
			}
			return 0;
		}

		const placeholders = targetProbes.map(() => "?").join(",");
		const rows = (
			await client.execute({
				sql: `SELECT r.run_id, r.probe_id,
				             EXISTS (
				               SELECT 1 FROM artifacts a
				               WHERE a.run_id = r.run_id AND a.name = 'result'
				             ) AS has_result
				      FROM runs r
				      WHERE (r.status = 'done' OR (r.status = 'error' AND r.error LIKE 'checks failed:%'))
				        AND r.probe_id IN (${placeholders})
				      ORDER BY r.started_at ASC, r.run_id ASC`,
				args: targetProbes,
			})
		).rows;

		const recomputed: RecomputeEvaluationResult[] = [];
		let skipped = 0;
		for (const row of rows) {
			if (!Number(row.has_result)) {
				skipped += 1;
				continue;
			}
			const res = await recomputeRunEvaluation(String(row.run_id), {
				client,
				probes: runnable,
				pipelines: discoveredPipelines.pipelines,
				config,
			});
			recomputed.push(res);
			if (!jsonFlag) {
				console.log(
					`  [${recomputed.length}] ${res.runId.slice(0, 8)} (${res.probeId}): checks=${res.checksCount} metrics=${res.metricsCount}`,
				);
			}
		}

		if (jsonFlag) {
			console.log(
				JSON.stringify(
					{ recomputed: recomputed.length, skipped, runs: recomputed },
					null,
					2,
				),
			);
		} else {
			console.log(
				`recomputed ${recomputed.length} runs (${skipped} skipped without result artifact)`,
			);
		}
		return 0;
	} finally {
		client.close();
	}
}

export async function dbCommand(parsed: ParsedArgs): Promise<number> {
	const sub = parsed.positionals[0];
	if (sub === "gc" && parsed.positionals.length === 1) {
		const config = await loadAqvenConfig(process.env.PROBE_DIR);
		const dryRun = parsed.flags.has("--dry-run");
		const jsonOut = parsed.flags.has("--json");
		const vacuum = parsed.flags.has("--vacuum");
		if (vacuum && dryRun) {
			console.error("--vacuum cannot be combined with --dry-run");
			return 1;
		}
		const keepRaw = parsed.flags.get("--keep-days");
		const doneKeepRaw = parsed.flags.get("--done-keep-days");
		const failedDays =
			keepRaw !== undefined
				? Number(keepRaw)
				: (config?.retention?.checkpoints?.olderThanDays ?? 7);
		const doneDays =
			doneKeepRaw !== undefined
				? Number(doneKeepRaw)
				: keepRaw !== undefined
					? Number(keepRaw)
					: (config?.retention?.checkpoints?.doneOlderThanDays ?? 1);
		if (
			!Number.isSafeInteger(failedDays) ||
			failedDays < 0 ||
			!Number.isSafeInteger(doneDays) ||
			doneDays < 0
		) {
			console.error(
				"--keep-days and --done-keep-days must be non-negative integers",
			);
			return 1;
		}

		const dbUrl = resolveCliDbUrl();
		const workspaceRoot = resolveCliWorkspaceRoot();
		const runsDir = path.join(workspaceRoot, ".aqven", "runs");
		const client = dryRun
			? await createPlatformReadDb(dbUrl)
			: await createPlatformJournalWriteDb(dbUrl);
		try {
			const report = await runStorageGc(client, {
				dryRun,
				doneOlderThanDays: doneDays,
				failedOlderThanDays: failedDays,
				runsDir,
			});
			let vacuumed = false;
			let dbBytesAfter: number | null = null;
			if (vacuum && dbUrl.startsWith("file:")) {
				const dbFile = path.resolve(
					dbUrl.slice("file:".length).split("?")[0] as string,
				);
				const pageSize = Number(
					(await client.execute("PRAGMA page_size")).rows[0]?.page_size ?? 4096,
				);
				const pageCount = Number(
					(await client.execute("PRAGMA page_count")).rows[0]?.page_count ?? 0,
				);
				const freelist = Number(
					(await client.execute("PRAGMA freelist_count")).rows[0]
						?.freelist_count ?? 0,
				);
				const expectedFinal = Math.max(0, pageCount - freelist) * pageSize;
				const dirStat = statfsSync(path.dirname(dbFile));
				const free = dirStat.bavail * dirStat.bsize;
				const need = expectedFinal + 2 * 1024 * 1024 * 1024;
				if (free < need) {
					console.error(
						`insufficient disk space for VACUUM: free ${(free / 1073741824).toFixed(2)} GiB < required ${(need / 1073741824).toFixed(2)} GiB`,
					);
					return 1;
				}
				await client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
				await client.execute("VACUUM");
				await client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
				vacuumed = true;
				dbBytesAfter = statSync(dbFile).size;
			}
			if (jsonOut) {
				console.log(
					JSON.stringify({ ...report, vacuumed, dbBytesAfter }, null, 2),
				);
			} else {
				const mib = (b: number) => `${(b / (1024 * 1024)).toFixed(1)} MiB`;
				console.log(
					`storage gc (${dryRun ? "dry-run" : "apply"}): doneKeepDays=${doneDays}d failedKeepDays=${failedDays}d reclaimed~=${mib(report.reclaimedBytesEstimate)}`,
				);
				console.log(
					`  checkpoints: states=${report.checkpoints.statesCandidates}/${report.checkpoints.statesTotal} (deleted=${report.checkpoints.statesDeleted}) orphanPayloads=${report.checkpoints.payloadsOrphanCandidates ?? 0}/${report.checkpoints.payloadsTotal} (deleted=${report.checkpoints.payloadsOrphanDeleted}, ${mib(report.checkpoints.payloadsBytesSaved)})`,
				);
				console.log(
					`  batches: items=${report.settledBatches.itemCandidates} (compacted=${report.settledBatches.itemsCompacted}) syncCalls=${report.settledBatches.syncCallCandidates} (deleted=${report.settledBatches.syncCallsDeleted}, ${mib(report.settledBatches.bytesSaved)})`,
				);
				console.log(
					`  steps: oversizedHeads=${report.stepHeads.candidates} (updated=${report.stepHeads.updated}, ${mib(report.stepHeads.bytesSaved)}) stepFiles=${report.stepFiles.candidates} (compressed=${report.stepFiles.compressed}, ${mib(report.stepFiles.bytesSaved)})`,
				);
				console.log(
					`  embeddings: legacyText=${report.embeddingCache.textCandidates} (converted=${report.embeddingCache.converted}, ${mib(report.embeddingCache.bytesSaved)})`,
				);
				if (vacuumed && dbBytesAfter !== null) {
					console.log(`  vacuum: done (db=${mib(dbBytesAfter)})`);
				}
			}
			return 0;
		} finally {
			client.close();
		}
	}

	if (
		parsed.positionals.length !== 1 ||
		parsed.positionals[0] !== "prune-checkpoints"
	) {
		console.error(
			"db <gc|prune-checkpoints|info> [--keep-days N] [--done-keep-days N] [--older-than Nd] [--dry-run] [--vacuum] [--json]",
		);
		return 1;
	}
	const config = await loadAqvenConfig(process.env.PROBE_DIR);
	const olderThanDays = resolveCheckpointRetentionDays(
		parsed.flags.get("--older-than"),
		config?.retention?.checkpoints?.olderThanDays,
	);
	const dryRun = parsed.flags.has("--dry-run");
	const dbUrl = resolveCliDbUrl();
	const client = dryRun
		? await createPlatformReadDb(dbUrl)
		: await createPlatformJournalWriteDb(dbUrl);
	try {
		const report = await pruneWorkflowCheckpoints(client, {
			olderThanDays,
			dryRun,
		});
		console.log(
			`checkpoint prune (${dryRun ? "dry-run" : "apply"}): olderThan=${olderThanDays}d cutoff=${report.cutoff} table=${report.tablePresent ? "present" : "absent"}`,
		);
		console.log(
			`voltagent_memory_workflow_states: total=${report.total} candidates=${report.candidates} deleted=${report.deleted} estimated_bytes=${report.estimatedBytes}`,
		);
		console.log(
			`protected: non_terminal=${report.protected.non_terminal} recent=${report.protected.recent} lineage=${report.protected.lineage} unlinked=${report.protected.unlinked}`,
		);
		if (dryRun) console.log("dry-run: no writes; omit --dry-run to apply");
		return 0;
	} finally {
		client.close();
	}
}

export async function noteCommand(parsed: ParsedArgs): Promise<number> {
	const runIdArg = parsed.flags.get("--run");
	const text = parsed.positionals.join(" ").trim();
	if (!runIdArg || !text) {
		console.error(
			"note --run <run-id> <conclusion text> — human conclusion attached to the run (hypothesis, decision, what to change next)",
		);
		return 1;
	}
	const client = await createPlatformDb(resolveCliDbUrl());
	const journal = new Journal(client);
	try {
		const runId = await resolveRunId(client, runIdArg);
		if (!runId) {
			console.error(`no unique run matches "${runIdArg}"`);
			return 1;
		}
		await journal.addNote(runId, "human", text);
		console.log(`note attached to run ${runId.slice(0, 8)}`);
		return 0;
	} finally {
		client.close();
	}
}

export async function historyCommand(parsed: ParsedArgs): Promise<number> {
	const probeId = parsed.positionals[0];
	if (!probeId) {
		console.error(
			"history <probe-id> [--limit N] — iteration chain: runs, deltas, notes",
		);
		return 1;
	}
	const limitRaw = parsed.flags.get("--limit");
	let limit: number | undefined;
	if (limitRaw !== undefined) {
		const parsedLimit = Number(limitRaw);
		if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
			console.error(`Invalid --limit value: ${limitRaw}`);
			return 1;
		}
		limit = parsedLimit;
	}
	const client = await createPlatformDb(resolveCliDbUrl());
	const journal = new Journal(client);
	try {
		const chain = await journal.getRunChain(probeId);
		if (chain.length === 0) {
			console.log(`no runs for probe "${probeId}"`);
			return 0;
		}
		const selected = limit !== undefined ? chain.slice(0, limit) : chain;
		if (selected.length < chain.length) {
			console.log(
				`showing ${selected.length} of ${chain.length} runs (use --limit to adjust)`,
			);
		}
		for (const run of [...selected].reverse()) {
			console.log(
				`${run.startedAt}  ${run.runId.slice(0, 8)}  ${run.kind.padEnd(5)} ${run.status.padEnd(10)} hash=${run.probeHash.slice(0, 8)} ${run.modelRequested ?? ""}`,
			);
			for (const note of await journal.listNotes(run.runId)) {
				console.log(`    [${note.kind}] ${note.text}`);
			}
		}
		return 0;
	} finally {
		client.close();
	}
}

export async function concludeCommand(parsed: ParsedArgs): Promise<number> {
	const runIdArg = parsed.positionals[0];
	if (!runIdArg) {
		console.error(
			"conclude <run-id> — consolidated context + steps for a run conclusion",
		);
		return 1;
	}
	const client = await createPlatformDb(resolveCliDbUrl());
	const journal = new Journal(client);
	try {
		const runId = await resolveRunId(client, runIdArg);
		if (!runId) {
			console.error(`no unique run matches "${runIdArg}"`);
			return 1;
		}
		const run = (
			await client.execute({
				sql: "SELECT probe_id, kind, status, dataset_ref, model_requested, probe_hash, started_at, error FROM runs WHERE run_id = ?",
				args: [runId],
			})
		).rows[0];
		if (!run) {
			console.error(`run ${runId} not found`);
			return 1;
		}
		const checks = (
			await client.execute({
				sql: "SELECT name, status, details_json FROM checks WHERE run_id = ? ORDER BY (status = 'failed') DESC, name",
				args: [runId],
			})
		).rows;
		const metrics = (
			await client.execute({
				sql: "SELECT name, value_json FROM metrics WHERE run_id = ? ORDER BY name",
				args: [runId],
			})
		).rows;
		const notes = await journal.listNotes(runId);
		const failedAttempts = (
			await client.execute({
				sql: `SELECT item_key, error, substr(prompt, 1, 200) AS prompt, substr(raw_output, 1, 200) AS raw
				      FROM attempts WHERE run_id = ? AND status IN ('error', 'retried')
				      ORDER BY attempt_seq LIMIT 5`,
				args: [runId],
			})
		).rows;
		const stats = await journal.runStats(runId);

		console.log(`RUN ${runId.slice(0, 8)}`);
		console.log(
			`  probe=${run.probe_id} kind=${run.kind} status=${run.status} hash=${String(run.probe_hash).slice(0, 8)}`,
		);
		console.log(
			`  dataset=${run.dataset_ref} model=${run.model_requested ?? "?"} started=${run.started_at}`,
		);
		if (run.error) console.log(`  error=${run.error}`);
		console.log(
			`  attempts: total=${stats.attempts.total} ok=${stats.attempts.ok} retried=${stats.attempts.retried} error=${stats.attempts.error}${stats.attempts.runaway > 0 ? ` runaway=${stats.attempts.runaway}` : ""} tokens=${stats.usage.inputTokens}→${stats.usage.outputTokens}`,
		);

		console.log("\nCHECKS:");
		for (const check of checks) {
			console.log(
				`  ${check.status === "failed" ? "✗" : check.status === "skipped" ? "−" : "✓"} ${check.name}: ${check.status} ${check.details_json ?? ""}`,
			);
		}

		console.log("\nMETRICS:");
		for (const metric of metrics) {
			console.log(`  ${metric.name}: ${metric.value_json}`);
		}

		if (notes.length > 0) {
			console.log("\nNOTES (iteration conclusions so far):");
			for (const note of notes) {
				console.log(`  [${note.kind}] ${note.text}`);
			}
		}

		if (failedAttempts.length > 0) {
			const totalFailed = stats.attempts.error + stats.attempts.retried;
			const countLabel =
				totalFailed > failedAttempts.length
					? `showing ${failedAttempts.length} of ${totalFailed}, inspect first`
					: "inspect first";
			console.log(`\nFAILED ATTEMPTS (${countLabel}):`);
			for (const attempt of failedAttempts) {
				console.log(`  item=${attempt.item_key}`);
				console.log(`    error: ${attempt.error}`);
				if (attempt.prompt) console.log(`    prompt: ${attempt.prompt}…`);
				if (attempt.raw) console.log(`    raw: ${attempt.raw}…`);
			}
		}

		console.log("\nHOW TO CONCLUDE (steps):");
		console.log(
			"  1. Classify each failure above: prompt issue | schema issue | data issue | provider flake. Evidence is in prompt/raw pairs, not in guesses.",
		);
		console.log(
			"  2. Check the delta vs the previous run (auto note above) — what improved, what regressed. No delta line = first run in chain.",
		);
		console.log(
			`  3. If a golden set exists: npx tsx --env-file=.env packages/runtime/src/cli.ts compare --run ${runId.slice(0, 8)} --golden <name> — mismatches are your next fixes.`,
		);
		console.log(
			"  4. Decide ONE variable to change next (prompt | schema | batching | model). One run must isolate one variable.",
		);
		console.log(
			`  5. Record the conclusion: aqven note --run ${runId.slice(0, 8)} "<what you learned + hypothesis + the one change>"`,
		);
		console.log(
			"  6. Apply the change, bump probe version, run smoke again — the next run's auto note measures your decision.",
		);
		console.log(
			"  Methodology: packages/harness/skills/probe-iteration/SKILL.md in this repo.",
		);
		return 0;
	} finally {
		client.close();
	}
}
