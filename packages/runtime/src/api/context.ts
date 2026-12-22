/**
 * Phase B JSON API — bootstrap context (backend-gaps #1–#12, #17–#20).
 *
 * READ-ONLY by construction: createPlatformReadDb (SQLite URI mode=ro +
 * query_only, see db/journal-client.ts) — no DDL, no migrations, no writes.
 * No embedder call ever happens on a read path (readRunGoldenReport /
 * readStabilityReport are the persisted-report reads).
 *
 * PROBE_DIR is resolved EXPLICITLY (gap #12): env PROBE_DIR, else the project
 * convention `probes` (or `packages/boilerplate/template/probes` in monorepo dev).
 * A missing directory is a loud startup error — never the silent legacy `src/probes`
 * fallback that degrades golden reads to no_probe (pitfall ui-server--silent-legacy-probe-dir).
 */
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { createPlatformReadDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import {
	type AqvenConfig,
	loadAqvenConfig,
	projectEmbedderOf,
} from "../config";
import { ControllerClient, ControllerRpcError } from "../controller/client";
import {
	ensureControllerRunning,
	readControllerStatus,
} from "../controller/ensure-controller";
import { RuntimeConfigError } from "../errors";
import { withHotImportScope } from "../hot-import";
import {
	type GoldenState,
	type LifecycleContext,
	loadGoldenState,
} from "../lifecycle";
import {
	type DiscoveredPipelines,
	type LoadedPipeline,
	compilePipelineItemProbe,
	discoverPipelines,
	resolvePipelinesDir,
} from "../pipeline";
import {
	type DiscoveredProbes,
	computeProbeSourceHash,
	discoverProbes,
	readProbeContractMeta,
} from "../registry";
import type { ProbeDefinition } from "../runtime";

/** A preloaded golden invariant + the cheap signal that detects a change
 * (file mtime:size, or approved set goldenId:version). The golden CONTENT is
 * loaded once; per request only the signal is re-checked (a stat / one small
 * SQL), never the file read + itemize + contentHash (owner @669/@676). */
export interface GoldenPreload {
	state: GoldenState;
	signal: string;
}

export interface ApiContext {
	client: Client;
	probes: Map<string, { definition: ProbeDefinition; dir: string }>;
	probeErrors: DiscoveredProbes["errors"];
	pipelines?: Map<string, LoadedPipeline>;
	pipelineErrors?: DiscoveredPipelines["errors"];
	pipelineDir?: string;
	config: AqvenConfig | undefined;
	probeDir: string;
	dbUrl: string;
	/** Project root for the launch registry (.aqven/ui-processes.json) and
	 *  orphan reconcile. Defaults to process.cwd(); tests isolate it. */
	cwd?: string;
	/** Preloaded golden-state per probe (createApiContext). Optional so
	 * hand-built contexts (tests) lazy-load + memoize through goldenStateOf. */
	goldenStates?: Map<string, GoldenPreload>;
	/** Connected workspace Unified Controller client when `enableController` is active. */
	controller?: ControllerClient;
	/** When true, `withApiController` automatically reconnects / respawns `aqven controller` after daemon `SIGKILL` or idle TTL shutdown. */
	controllerEnabled?: boolean;
	/** All local user files traversed during the last hot-import epoch (probes, pipelines, shared agents/schemas/utils, aqven.config.ts) in ANY project directory. */
	watchedDefinitionFiles?: Set<string>;
}

export const DEFAULT_API_PROBE_DIR = "probes";

export function resolveApiProbeDir(explicit?: string): string {
	const raw =
		explicit ??
		process.env.PROBE_DIR ??
		(existsSync(path.resolve(DEFAULT_API_PROBE_DIR))
			? DEFAULT_API_PROBE_DIR
			: existsSync(path.resolve("packages/boilerplate/template/probes"))
				? "packages/boilerplate/template/probes"
				: DEFAULT_API_PROBE_DIR);
	const dir = path.resolve(raw);
	if (!existsSync(dir)) {
		throw new RuntimeConfigError(
			`PROBE_DIR "${dir}" does not exist. Set PROBE_DIR explicitly (project convention: ${DEFAULT_API_PROBE_DIR}). The API never falls back to the legacy src/probes silently (backend-gaps #12).`,
		);
	}
	return dir;
}

export async function createApiContext(options?: {
	probeDir?: string;
	pipelineDir?: string;
	dbUrl?: string;
	cwd?: string;
}): Promise<ApiContext> {
	const probeDir = resolveApiProbeDir(options?.probeDir);
	const pipelineDir = resolvePipelinesDir(probeDir, options?.pipelineDir);
	const dbUrl =
		options?.dbUrl ??
		process.env.PLATFORM_DB_URL ??
		"file:./.aqven/platform.db";
	const {
		result: { discovered, discoveredPipelines, config },
		watchedFiles,
	} = await withHotImportScope(async (importer) => {
		const [discProbes, discPipelines] = await Promise.all([
			discoverProbes(probeDir, { importer }),
			discoverPipelines(pipelineDir, probeDir, { importer }),
		]);
		const cfg = await loadAqvenConfig(probeDir, { importer });
		return {
			discovered: discProbes,
			discoveredPipelines: discPipelines,
			config: cfg,
		};
	});
	if (discovered.probes.size === 0) {
		const detail =
			discovered.errors.length > 0
				? `Load errors: ${discovered.errors.map((e) => `${e.dir}: ${e.error}`).join("; ")}`
				: "The directory contains no <name>/probe.ts with a `probe` export.";
		throw new RuntimeConfigError(
			`No probes loaded from PROBE_DIR "${probeDir}" — cannot serve probe/golden reads. ${detail}`,
		);
	}
	const client = await createPlatformReadDb(dbUrl);
	// Preload the golden invariant once per probe (owner @669/@676): the
	// golden file/approved set is immutable within the process; freshness
	// reads reuse this instead of re-reading + re-hashing it per request.
	const goldenStates = new Map<string, GoldenPreload>();
	for (const [probeId, { definition }] of discovered.probes) {
		if (!definition.golden) continue;
		const state = await loadGoldenState(
			client,
			definition,
			definition.stability,
		);
		goldenStates.set(probeId, {
			state,
			signal: await goldenSignal(client, definition),
		});
	}
	return {
		client,
		probes: discovered.probes,
		probeErrors: discovered.errors,
		pipelines: discoveredPipelines.pipelines,
		pipelineErrors: discoveredPipelines.errors,
		pipelineDir,
		config,
		probeDir,
		dbUrl,
		...(options?.cwd ? { cwd: options.cwd } : {}),
		goldenStates,
		watchedDefinitionFiles: new Set(watchedFiles),
	};
}

/** Cheap change signal for a probe's golden binding — a stat (file) or one
 * small SQL (approved set version). Never reads the golden content. */
async function goldenSignal(
	client: Client,
	definition: ProbeDefinition,
): Promise<string> {
	const binding = definition.golden;
	if (!binding) return "";
	if (binding.file) {
		const info = await stat(binding.file);
		return `${info.mtimeMs}:${info.size}`;
	}
	if (binding.set) {
		const row = (
			await client.execute({
				sql: `SELECT golden_id, version FROM golden_sets
				      WHERE name = ? AND status = 'approved'
				      ORDER BY version DESC LIMIT 1`,
				args: [binding.set],
			})
		).rows[0];
		return row ? `${String(row.golden_id)}:${Number(row.version)}` : "none";
	}
	return "";
}

/** The probe's golden invariant for read paths. Returns the preloaded state
 * when the cheap signal is unchanged; reloads only on a real golden change.
 * Hand-built contexts without a preload lazy-load + memoize (still an
 * invariant precompute, not a TTL cache). Undefined when the probe is unknown;
 * a no-binding probe yields the empty golden state loadGoldenState would. */
export async function goldenStateOf(
	ctx: ApiContext,
	probeId: string,
): Promise<GoldenState | undefined> {
	const entry = ctx.probes.get(probeId);
	if (!entry) return undefined;
	const { definition } = entry;
	if (!definition.golden) return { items: [], fingerprint: "none" };
	ctx.goldenStates ??= new Map();
	const signal = await goldenSignal(ctx.client, definition);
	const cached = ctx.goldenStates.get(probeId);
	if (cached && cached.signal === signal) return cached.state;
	const state = await loadGoldenState(
		ctx.client,
		definition,
		definition.stability,
	);
	ctx.goldenStates.set(probeId, { state, signal });
	return state;
}

export function lifecycleCtx(ctx: ApiContext): LifecycleContext {
	return { client: ctx.client, probes: ctx.probes, config: ctx.config };
}

export function probeOf(
	ctx: ApiContext,
	probeId: string,
): ProbeDefinition | undefined {
	return ctx.probes.get(probeId)?.definition;
}

/**
 * Resolve either a registered `ProbeDefinition` or a compiled item-level
 * `ProbeDefinition` for a `PipelineDefinition` (used by `loadRunIndex` and
 * `runDetailOf` so pipeline item runs resolve their declared checks/metrics
 * without appearing as standalone probes in `ctx.probes`).
 */
export function runnableDefinitionsOf(
	ctx: ApiContext,
): Map<string, { definition: ProbeDefinition }> {
	if (!ctx.pipelines || ctx.pipelines.size === 0) {
		return ctx.probes;
	}
	const merged = new Map<string, { definition: ProbeDefinition }>(ctx.probes);
	for (const [id, loaded] of ctx.pipelines) {
		if (!merged.has(id)) {
			merged.set(id, {
				definition: compilePipelineItemProbe(loaded.definition),
			});
		}
	}
	return merged;
}

export function runnableDefinitionOf(
	ctx: ApiContext,
	id: string,
): ProbeDefinition | undefined {
	const direct = ctx.probes.get(id)?.definition;
	if (direct) return direct;
	const loadedPipeline = ctx.pipelines?.get(id);
	return loadedPipeline
		? compilePipelineItemProbe(loadedPipeline.definition)
		: undefined;
}

/** Resolved embedder for a probe (spec.embedder wins over project config) —
 *  used ONLY for identity/model labels and recompute availability, never called. */
export function embedderOf(ctx: ApiContext, definition?: ProbeDefinition) {
	return projectEmbedderOf(ctx.config, definition?.stability?.embedder);
}

/** Extract a display model label from any Embedder, EmbeddingAdapterLike, or AiSdkEmbeddingModelLike. */
export function embedderModelOf(embedder: unknown): string | null {
	if (!embedder) return null;
	if (typeof embedder === "object" || typeof embedder === "function") {
		const record = embedder as {
			model?: unknown;
			getModelName?: unknown;
			modelId?: unknown;
			identity?: unknown;
		};
		if (
			record.model !== undefined &&
			record.model !== null &&
			String(record.model).length > 0
		) {
			return String(record.model);
		}
		if (typeof record.getModelName === "function") {
			const name = (record.getModelName as () => unknown)();
			if (typeof name === "string" && name.length > 0) return name;
		}
		if (typeof record.modelId === "string" && record.modelId.length > 0) {
			return record.modelId;
		}
		if (typeof record.identity === "string" && record.identity.length > 0) {
			return record.identity;
		}
	}
	return "unlabelled";
}

/**
 * Full in-process hot-reload of probes, pipelines, and `aqven.config.ts` in an
 * isolated ESM namespace — zero API process restart, zero Controller/worker disruption,
 * works identically in any project folder layout.
 */
export async function reloadApiDefinitions(ctx: ApiContext): Promise<void> {
	const hasProbesDir = Boolean(ctx.probeDir && existsSync(ctx.probeDir));
	const hasPipelinesDir = Boolean(
		ctx.pipelineDir && existsSync(ctx.pipelineDir),
	);
	if (!hasProbesDir && !hasPipelinesDir) return;

	const {
		result: { discovered, discoveredPipelines, nextConfig, configFailed },
		watchedFiles,
	} = await withHotImportScope(async (importer) => {
		const [discProbes, discPipelines] = await Promise.all([
			hasProbesDir
				? discoverProbes(ctx.probeDir, { importer })
				: Promise.resolve(null),
			hasPipelinesDir && ctx.pipelineDir
				? discoverPipelines(ctx.pipelineDir, ctx.probeDir, { importer })
				: Promise.resolve(null),
		]);
		let cfg: AqvenConfig | undefined;
		let cfgFailed = false;
		if (hasProbesDir) {
			try {
				cfg = await loadAqvenConfig(ctx.probeDir, { importer });
			} catch {
				// Preserve last valid config during mid-save syntax errors
				cfgFailed = true;
			}
		}
		return {
			discovered: discProbes,
			discoveredPipelines: discPipelines,
			nextConfig: cfg,
			configFailed: cfgFailed,
		};
	});

	if (discovered) {
		for (const [id, loaded] of discovered.probes) {
			const prevHash = ctx.probes.get(id)?.definition.sourceHash;
			ctx.probes.set(id, loaded);
			if (prevHash !== loaded.definition.sourceHash) {
				ctx.goldenStates?.delete(id);
			}
		}
		// Remove only probes whose on-disk directory was actually deleted; preserve
		// last-known definition during transient syntax errors (still refreshing its
		// on-disk folder sourceHash) while surfacing probeErrors.
		for (const [id, existingEntry] of [...ctx.probes.entries()]) {
			if (!discovered.probes.has(id) && existingEntry.dir) {
				const fullProbeDir = path.join(ctx.probeDir, existingEntry.dir);
				if (!existsSync(fullProbeDir)) {
					ctx.probes.delete(id);
					ctx.goldenStates?.delete(id);
				} else {
					try {
						const [sourceHash, contractMeta] = await Promise.all([
							computeProbeSourceHash(fullProbeDir, existingEntry.definition),
							readProbeContractMeta(fullProbeDir),
						]);
						existingEntry.definition = {
							...existingEntry.definition,
							sourceHash,
							...(contractMeta ? { contractMeta } : {}),
						};
						ctx.goldenStates?.delete(id);
					} catch {
						/* ignore mid-write race */
					}
				}
			}
		}
		ctx.probeErrors = discovered.errors;
	}

	if (discoveredPipelines) {
		ctx.pipelines ??= new Map();
		for (const [id, loaded] of discoveredPipelines.pipelines) {
			ctx.pipelines.set(id, loaded);
		}
		for (const [id, existingEntry] of [...ctx.pipelines.entries()]) {
			if (
				!discoveredPipelines.pipelines.has(id) &&
				existingEntry.dir &&
				ctx.pipelineDir &&
				!existsSync(path.join(ctx.pipelineDir, existingEntry.dir))
			) {
				ctx.pipelines.delete(id);
			}
		}
		ctx.pipelineErrors = discoveredPipelines.errors;
	}

	if (hasProbesDir && !configFailed) {
		ctx.config = nextConfig;
	}

	if (watchedFiles.length > 0) {
		if (!ctx.watchedDefinitionFiles) {
			ctx.watchedDefinitionFiles = new Set(watchedFiles);
		} else {
			// Keep previously tracked files if a mid-save syntax error prevented traversal,
			// while pruning deleted files and adding newly imported files.
			const hadSyntaxErrors =
				(discovered?.errors.length ?? 0) > 0 ||
				(discoveredPipelines?.errors.length ?? 0) > 0 ||
				configFailed;
			if (!hadSyntaxErrors) {
				ctx.watchedDefinitionFiles = new Set(watchedFiles);
			} else {
				for (const f of watchedFiles) ctx.watchedDefinitionFiles.add(f);
				for (const f of [...ctx.watchedDefinitionFiles]) {
					if (!existsSync(f)) ctx.watchedDefinitionFiles.delete(f);
				}
			}
		}
	}
}

/** Refresh on-disk probe sourceHash, contractMeta sidecar, and golden signal
 *  for `probeId` (or all loaded probes) so the long-lived API server never
 *  compares a freshly worker-recomputed report against a stale startup
 *  `sourceHash`. */
export async function refreshApiProbeState(
	ctx: ApiContext,
	probeId?: string,
): Promise<void> {
	if (!ctx.probeDir || !existsSync(ctx.probeDir)) return;
	if (probeId && !ctx.probes.has(probeId)) {
		await reloadApiDefinitions(ctx);
		return;
	}
	const targetIds = probeId ? [probeId] : [...ctx.probes.keys()];
	for (const id of targetIds) {
		const entry = ctx.probes.get(id);
		if (!entry) continue;
		const fullProbeDir = path.join(ctx.probeDir, entry.dir);
		if (!existsSync(fullProbeDir)) continue;
		try {
			const [sourceHash, contractMeta] = await Promise.all([
				computeProbeSourceHash(fullProbeDir, entry.definition),
				readProbeContractMeta(fullProbeDir),
			]);
			entry.definition = {
				...entry.definition,
				sourceHash,
				...(contractMeta ? { contractMeta } : {}),
			};
		} catch {
			/* keep existing entry if transient write/rename is in progress */
		}
		ctx.goldenStates?.delete(id);
	}
}

function isStaleControllerConnectionError(err: unknown): boolean {
	if (err instanceof ControllerRpcError && err.status === 401) {
		return true;
	}
	const code =
		err && typeof err === "object" && "code" in err
			? String((err as { code?: unknown }).code ?? "")
			: "";
	if (
		code === "ECONNREFUSED" ||
		code === "ENOENT" ||
		code === "EPIPE" ||
		code === "ECONNRESET"
	) {
		return true;
	}
	const msg = err instanceof Error ? err.message : String(err);
	return /ECONNREFUSED|ENOENT|EPIPE|ECONNRESET|socket hang up|Unauthorized controller token/i.test(
		msg,
	);
}

/**
 * Execute an RPC against the workspace `aqven controller`, automatically
 * reconnecting (or auto-starting a fresh daemon when `ctx.controllerEnabled` is
 * true) if the previous controller process was killed (`SIGKILL`) or exited via
 * its `15 min` idle TTL.
 */
export async function withApiController<T>(
	ctx: ApiContext,
	fn: (controller: ControllerClient) => Promise<T>,
): Promise<T | undefined> {
	if (ctx.dbUrl.includes("mode=ro")) return undefined;
	if (!ctx.controller && !ctx.controllerEnabled) return undefined;

	const reconnect = async (): Promise<ControllerClient> => {
		ctx.controller?.close();
		ctx.controller = undefined;
		const fresh = await ensureControllerRunning({
			workspaceRoot: ctx.cwd ?? process.cwd(),
			dbUrl: ctx.dbUrl,
			probesDir: ctx.probeDir,
		});
		ctx.controller = fresh;
		return fresh;
	};

	const client = ctx.controller ?? (await reconnect());
	try {
		return await fn(client);
	} catch (err) {
		if (!ctx.controllerEnabled || !isStaleControllerConnectionError(err)) {
			throw err;
		}
		const fresh = await reconnect();
		return await fn(fresh);
	}
}

/**
 * Passively execute an RPC against an ALREADY-RUNNING workspace `aqven controller`
 * without ever spawning a daemon (`ensureControllerRunning` is NEVER called).
 * Used by passive Studio polling (`GET /api/controller/health`, `GET /api/controller/jobs`).
 */
export async function withPassiveApiController<T>(
	ctx: ApiContext,
	fn: (controller: ControllerClient) => Promise<T>,
): Promise<T | undefined> {
	if (ctx.controller) {
		try {
			return await fn(ctx.controller);
		} catch (err) {
			if (!isStaleControllerConnectionError(err)) {
				throw err;
			}
			ctx.controller.close();
			ctx.controller = undefined;
		}
	}

	const status = await readControllerStatus({
		workspaceRoot: ctx.cwd ?? process.cwd(),
		dbUrl: ctx.dbUrl,
	});
	if (!status.running || !status.info) {
		return undefined;
	}

	const client = ControllerClient.fromConnectionInfo(status.info);
	const keepCached =
		Boolean(ctx.controllerEnabled) && !ctx.dbUrl.includes("mode=ro");
	if (keepCached) {
		ctx.controller = client;
	}
	try {
		return await fn(client);
	} catch (err) {
		if (keepCached && isStaleControllerConnectionError(err)) {
			client.close();
			if (ctx.controller === client) {
				ctx.controller = undefined;
			}
			return undefined;
		}
		throw err;
	} finally {
		if (!keepCached) {
			client.close();
		}
	}
}

export function closeApiContext(ctx: ApiContext): void {
	ctx.controller?.close();
	ctx.client.close();
}
