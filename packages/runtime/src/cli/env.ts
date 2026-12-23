import { existsSync } from "node:fs";
import path from "node:path";
import { DEFAULT_DB_URL, type createPlatformDb } from "@aqven/db";
import { RuntimeConfigError } from "../errors";
import { PROBE_DIR_CANDIDATES } from "../journal-read/commands";
import { type ParsedArgs, parseArgs } from "../parse-args";

export { type ParsedArgs, parseArgs };

export const USAGE = `Usage:
  aqven run <probe-id> --dataset <path> [options]
  aqven run <run-id> [--trace] [--steps] [--attempts] [--recompute] [--golden [--recompute]] [--json]   read a run; --recompute refreshes probe.evaluate checks/metrics; --golden = persisted run-vs-golden report
  aqven step <step-row-id|run-id:step-id[#N]> [--input] [--output] [--attempts] [--out <path>] [--json]
  aqven list [--probe <probe-id>]
  aqven probes
  aqven probe test <id> --dataset <path> [--limit N] [--chaos N] [--keep-db]
  aqven probe validate <id>
  aqven pipelines
  aqven pipeline validate <id> [--batch] [--json]
  aqven pipeline test <id> --dataset <path> [--limit N] [--auto-action <action>] [--batch] [--simulate-disconnect]
  aqven pipeline run <id> --dataset <path> [--smoke N|--full] [--batch|--batch-detach] [--mode settle|fail_fast|auto] [--on-check-fail block|continue|suspend] [--only k1,k2] [--from-run <id> [--stage <id>] [--reason <code>]]
  aqven pipeline resume <pipeline-run-id> --action <name> [--stage <id>] [--reason <code>] [--items k1,k2]
  aqven pipeline retry <pipeline-run-id> [--stage <stage-id>] [--items <k1,k2>] [--model <id>] [--force-danger] [--json]
  aqven pipeline export <pipeline-run-id> --out <dir> [--include-media] [--items <k1,k2>] [--compact] [--overwrite] [--json]
  aqven batch list [--pipeline-run <id>] [--active] [--json]
  aqven batch sync [--pipeline-run <id>] [--batch <id>] [--no-resume] [--json]
  aqven batch retry <batch-job-id> [--provider <slug>|--auto-provider|--fallback-sync] [--json]
  aqven batch cancel <batch-job-id>
  aqven resume <run-id> [--action <name>] [--step <id>] [--restart] [--force-danger]
  aqven evaluate recompute [<run-id>] [--probe <probe-id>] [--all] [--json]
  aqven note --run <run-id> <conclusion text>
  aqven history <probe-id> [--limit N]
  aqven compare --run <run-id> --golden <name> [--version N] [--artifact result]
  aqven golden queue --run <run-id> [--artifact result] [--kind item]
  aqven golden ingest --file <review.jsonl> [--kind item] [--run <run-id>]
  aqven golden build --name <name> [--kind item]
  aqven golden approve --set <golden-id>
  aqven golden fork --set <golden-id>
  aqven golden list
  aqven stabilize <probe-id> --dataset <path> [-n 10]
  aqven stability recompute <matrix-id>
  aqven db gc [--keep-days N] [--done-keep-days N] [--dry-run] [--vacuum] [--json]
  aqven db prune-checkpoints [--older-than Nd] [--dry-run]
  aqven controller [start|stop|status|logs] [--lines N] [--json]
  aqven studio [--port 4174] launch bundled AQVEN Studio SPA + JSON API
  aqven ui [--port 4173]
  aqven api [--port 4174]   read-only JSON API for studio (separate from ui)
  aqven mcp [--enable-finalize]

Options for run:
  --smoke N            smoke run (kind=smoke), input.limit = N
  --full               full run; requires a done smoke with the same probe_hash
  --force              bypass the smoke gate (recorded in the run)
  --model <id>         override the probe's model for this run
  --retry <p>          standard | aggressive | none
  --matrix <id>        matrix group id (compare columns in UI)
  --variant <k=v,..>   variant coordinates of this matrix cell

Concurrency & rate-limit strategies are configured once in aqven.config.ts
(providers, defaultLimit, and workflows.maxInFlight).

Review loop (human-in-the-loop, pre-UI):
  1. golden queue   → JSONL per run item; fill verdict/correction/rationale
  2. golden ingest  → writes verdicts (only lines with verdict keep|drop|fix)
  3. golden build   → draft golden set: keep → candidate, fix → correction
  4. golden approve → set becomes immutable (fork to change it later)
  5. compare        → run vs golden: artifact golden-comparison + metric golden_match
`;

let cachedProbesKey: string | undefined;
let cachedProbesDir: string | undefined;

export function resolveProbesDir(): string {
	const cacheKey = `${process.env.PROBE_DIR ?? ""}::${process.cwd()}`;
	if (cachedProbesDir && cachedProbesKey === cacheKey) {
		return cachedProbesDir;
	}
	if (process.env.PROBE_DIR) {
		const dir = path.resolve(process.env.PROBE_DIR);
		if (!existsSync(dir)) {
			throw new RuntimeConfigError(
				`PROBE_DIR "${dir}" does not exist. Set PROBE_DIR to a readable probes directory.`,
			);
		}
		cachedProbesKey = cacheKey;
		cachedProbesDir = dir;
		return dir;
	}
	for (const candidate of PROBE_DIR_CANDIDATES) {
		const dir = path.resolve(candidate);
		if (existsSync(dir)) {
			console.error(
				`[aqven] PROBE_DIR unset — auto-discovered ${candidate} (set PROBE_DIR to override)`,
			);
			cachedProbesKey = cacheKey;
			cachedProbesDir = dir;
			return dir;
		}
	}
	throw new RuntimeConfigError(
		`No probe directory found (tried: ${PROBE_DIR_CANDIDATES.join(", ")}). Set PROBE_DIR explicitly.`,
	);
}

export function resolveCliDbUrl(): string {
	return (
		process.env.PLATFORM_DB_URL ?? process.env.AQVEN_DB_URL ?? DEFAULT_DB_URL
	);
}

export function resolveCliWorkspaceRoot(): string {
	if (process.env.AQVEN_WORKSPACE_ROOT) {
		return path.resolve(process.env.AQVEN_WORKSPACE_ROOT);
	}
	const dbUrl = resolveCliDbUrl();
	if (dbUrl.startsWith("file:") && dbUrl !== DEFAULT_DB_URL) {
		const dbFile = path.resolve(dbUrl.slice("file:".length));
		const parent = path.dirname(dbFile);
		return path.basename(parent) === ".aqven" ? path.dirname(parent) : parent;
	}
	return process.cwd();
}

export function shouldDelegateToController(parsed: ParsedArgs): boolean {
	if (
		process.env.AQVEN_IN_PROCESS === "1" ||
		parsed.flags.has("--in-process")
	) {
		return false;
	}
	if (
		process.env.AQVEN_USE_CONTROLLER === "1" ||
		parsed.flags.has("--controller")
	) {
		return true;
	}
	if (process.env.NODE_TEST_CONTEXT) {
		return false;
	}
	return true;
}

export function parseVariant(
	raw: string | undefined,
): Record<string, string> | undefined {
	if (!raw) return undefined;
	const variant: Record<string, string> = {};
	for (const pair of raw.split(",")) {
		const [key, value] = pair.split("=");
		if (!key || value === undefined) {
			throw new RuntimeConfigError(
				`Invalid --variant entry: ${pair} (expected k=v)`,
			);
		}
		variant[key] = value;
	}
	return variant;
}

export function installSignalHandlers(
	onSignal: (signal: "SIGINT" | "SIGTERM") => Promise<void>,
): () => void {
	const onSigint = () => {
		void onSignal("SIGINT");
	};
	const onSigterm = () => {
		void onSignal("SIGTERM");
	};
	process.on("SIGINT", onSigint);
	process.on("SIGTERM", onSigterm);
	return () => {
		process.off("SIGINT", onSigint);
		process.off("SIGTERM", onSigterm);
	};
}

export async function resolveRunId(
	client: Awaited<ReturnType<typeof createPlatformDb>>,
	runIdArg: string,
): Promise<string | null> {
	const matches = await client.execute({
		sql: "SELECT run_id FROM runs WHERE run_id = ? OR substr(run_id, 1, ?) = ? LIMIT 2",
		args: [runIdArg, runIdArg.length, runIdArg],
	});
	if (matches.rows.length !== 1) return null;
	return String(matches.rows[0].run_id);
}

type ItemLike = Record<string, unknown>;

function itemKeyOf(item: unknown, index: number): string {
	if (item && typeof item === "object") {
		const record = item as ItemLike;
		for (const field of ["itemKey", "id", "key"]) {
			const value = record[field];
			if (typeof value === "string" && value.length > 0) return value;
		}
	}
	return String(index);
}

export function artifactItems(
	value: unknown,
): Array<{ key: string; payload: unknown }> {
	const raw = Array.isArray(value)
		? value
		: value && typeof value === "object"
			? (Object.values(value).find(
					(entry) =>
						Array.isArray(entry) &&
						entry.length > 0 &&
						entry.every(
							(item) => item && typeof item === "object" && "itemKey" in item,
						),
				) ??
				Object.values(value).find(
					(entry) =>
						Array.isArray(entry) &&
						entry.length > 0 &&
						entry.every((item) => item && typeof item === "object"),
				) ??
				[])
			: [];
	return raw.map((item: unknown, index: number) => ({
		key: itemKeyOf(item, index),
		payload: item,
	}));
}
