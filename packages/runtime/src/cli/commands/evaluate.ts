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
	if (
		parsed.positionals.length !== 1 ||
		parsed.positionals[0] !== "prune-checkpoints"
	) {
		console.error(
			"db prune-checkpoints [--older-than Nd] [--dry-run] — remove old terminal standalone VoltAgent states",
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
