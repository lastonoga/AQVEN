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
import {
	type GoldenState,
	type LifecycleContext,
	loadGoldenState,
} from "../lifecycle";
import { type DiscoveredProbes, discoverProbes } from "../registry";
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
	config: AqvenConfig | undefined;
	probeDir: string;
	dbUrl: string;
	/** Project root for the launch registry (.aqven/ui-processes.json) and
	 *  orphan reconcile. Defaults to process.cwd(); tests isolate it. */
	cwd?: string;
	/** Preloaded golden-state per probe (createApiContext). Optional so
	 * hand-built contexts (tests) lazy-load + memoize through goldenStateOf. */
	goldenStates?: Map<string, GoldenPreload>;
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
		throw new Error(
			`PROBE_DIR "${dir}" does not exist. Set PROBE_DIR explicitly (project convention: ${DEFAULT_API_PROBE_DIR}). The API never falls back to the legacy src/probes silently (backend-gaps #12).`,
		);
	}
	return dir;
}

export async function createApiContext(options?: {
	probeDir?: string;
	dbUrl?: string;
	cwd?: string;
}): Promise<ApiContext> {
	const probeDir = resolveApiProbeDir(options?.probeDir);
	const dbUrl =
		options?.dbUrl ??
		process.env.PLATFORM_DB_URL ??
		"file:./.aqven/platform.db";
	const discovered = await discoverProbes(probeDir);
	if (discovered.probes.size === 0) {
		const detail =
			discovered.errors.length > 0
				? `Load errors: ${discovered.errors.map((e) => `${e.dir}: ${e.error}`).join("; ")}`
				: "The directory contains no <name>/probe.ts with a `probe` export.";
		throw new Error(
			`No probes loaded from PROBE_DIR "${probeDir}" — cannot serve probe/golden reads. ${detail}`,
		);
	}
	const config = await loadAqvenConfig(probeDir);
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
		config,
		probeDir,
		dbUrl,
		...(options?.cwd ? { cwd: options.cwd } : {}),
		goldenStates,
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

export function closeApiContext(ctx: ApiContext): void {
	ctx.client.close();
}
