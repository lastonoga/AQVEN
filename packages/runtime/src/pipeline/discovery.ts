import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { contentHash } from "@aqven/core";
import type { HotModuleImporter } from "../hot-import";
import {
	computeProbeSourceHash,
	isProbeIgnoredSourceDir,
	isProbeRuntimeSourceFile,
} from "../registry";
import type { ProbeDefinition } from "../runtime";
import { compilePipelineItemProbe } from "./compiler";
import {
	type DiscoveredPipelines,
	type LoadedPipeline,
	type PipelineDefinition,
	type PipelineLoadError,
	type PipelineLookupInput,
	isPlainRecord,
} from "./types";
import { collectPipelineProbes } from "./validate";

export function isPipelineDefinition(
	value: unknown,
): value is PipelineDefinition {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<PipelineDefinition>;
	return (
		typeof candidate.id === "string" &&
		(typeof candidate.version === "string" ||
			typeof candidate.version === "number") &&
		Array.isArray(candidate.stages) &&
		!!candidate.graph &&
		typeof candidate.graph === "object"
	);
}

export async function hashPipelineFolderSources(dir: string): Promise<string> {
	const files: string[] = [];
	const walk = async (current: string) => {
		for (const entry of (await readdir(current, { withFileTypes: true })).sort(
			(a, b) => a.name.localeCompare(b.name),
		)) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				if (!isProbeIgnoredSourceDir(entry.name)) {
					await walk(full);
				}
			} else if (isProbeRuntimeSourceFile(entry.name)) {
				files.push(full);
			}
		}
	};
	await walk(dir);
	const parts: string[] = [];
	for (const file of files) {
		parts.push(path.relative(dir, file), await readFile(file, "utf8"));
	}
	return contentHash(parts);
}

/** Resolve default `pipelines/` directory next to `probes/` (or `PIPELINE_DIR`). */
export function mergeRunnableDefinitions(
	probes: ReadonlyMap<string, { definition: ProbeDefinition; dir?: string }>,
	pipelines?: ReadonlyMap<string, LoadedPipeline>,
): Map<string, { definition: ProbeDefinition; dir: string }> {
	const merged = new Map<
		string,
		{ definition: ProbeDefinition; dir: string }
	>();
	for (const [id, entry] of probes) {
		merged.set(id, { definition: entry.definition, dir: entry.dir ?? "" });
	}
	if (pipelines) {
		for (const [id, loaded] of pipelines) {
			if (!merged.has(id)) {
				merged.set(id, {
					definition: compilePipelineItemProbe(loaded.definition),
					dir: loaded.dir,
				});
			}
		}
	}
	return merged;
}

export function resolvePipelinesDir(
	probesDir?: string,
	explicitPipelinesDir?: string,
): string {
	if (explicitPipelinesDir) return path.resolve(explicitPipelinesDir);
	if (process.env.PIPELINE_DIR) return path.resolve(process.env.PIPELINE_DIR);
	if (probesDir) return path.resolve(probesDir, "..", "pipelines");
	if (process.env.PROBE_DIR) {
		return path.resolve(process.env.PROBE_DIR, "..", "pipelines");
	}
	return path.resolve("src/pipelines");
}

/**
 * Auto-discovers pipelines: every `<pipelinesDir>/<name>/pipeline.ts` that
 * exports `pipeline: PipelineDefinition` is registered automatically.
 */
export async function discoverPipelines(
	pipelinesDir = resolvePipelinesDir(),
	probesDir?: string,
	options?: { importer?: HotModuleImporter },
): Promise<DiscoveredPipelines> {
	const pipelines = new Map<string, LoadedPipeline>();
	const errors: PipelineLoadError[] = [];
	let entries: string[] = [];
	try {
		entries = await readdir(pipelinesDir);
	} catch {
		return { pipelines, errors };
	}

	const resolvedProbesDir =
		probesDir ??
		(process.env.PROBE_DIR
			? path.resolve(process.env.PROBE_DIR)
			: path.resolve(pipelinesDir, "..", "probes"));

	for (const entry of entries.sort()) {
		const pipelineDir = path.join(pipelinesDir, entry);
		const pipelineFile = path.join(pipelineDir, "pipeline.ts");
		try {
			const mod = (
				options?.importer
					? await options.importer(pipelineFile)
					: await import(pathToFileURL(pipelineFile).href)
			) as {
				pipeline?: unknown;
			};
			if (isPipelineDefinition(mod.pipeline)) {
				const folderHash = await hashPipelineFolderSources(pipelineDir);
				const childProbeHashes: Array<{ id: string; hash: string }> = [];
				for (const childProbe of collectPipelineProbes(mod.pipeline)) {
					if (childProbe.sourceHash) {
						childProbeHashes.push({
							id: childProbe.id,
							hash: childProbe.sourceHash,
						});
						continue;
					}
					const guessDir = path.join(
						resolvedProbesDir,
						childProbe.id.replace(/\./g, "-"),
					);
					try {
						const h = await computeProbeSourceHash(guessDir, childProbe);
						childProbeHashes.push({ id: childProbe.id, hash: h });
					} catch {
						childProbeHashes.push({
							id: childProbe.id,
							hash: contentHash({
								id: childProbe.id,
								version: String(childProbe.version),
							}),
						});
					}
				}
				const combinedHash = contentHash({
					folderHash,
					stages: mod.pipeline.graph.nodes.map((n) => ({
						id: n.id,
						kind: n.kind,
						probeId: n.probeId,
						dependsOn: n.dependsOn,
						onCheckFail: n.onCheckFail,
					})),
					childProbeHashes,
				});
				pipelines.set(mod.pipeline.id, {
					definition: {
						...mod.pipeline,
						sourceHash: combinedHash,
					},
					dir: entry,
				});
			} else if (mod.pipeline !== undefined) {
				errors.push({
					dir: entry,
					error:
						"pipeline export exists but is not a PipelineDefinition (use definePipeline)",
				});
			}
		} catch (err) {
			errors.push({
				dir: entry,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	return { pipelines, errors };
}

export function resolvePipelineFromLookup(
	source: PipelineLookupInput,
	pipelineId: string,
): PipelineDefinition | undefined {
	let raw: PipelineDefinition | LoadedPipeline | undefined;
	if (
		source instanceof Map ||
		typeof (source as ReadonlyMap<string, unknown>).get === "function"
	) {
		raw = (
			source as ReadonlyMap<string, PipelineDefinition | LoadedPipeline>
		).get(pipelineId);
	} else if (Array.isArray(source)) {
		raw = source.find((entry) =>
			isPipelineDefinition(entry)
				? entry.id === pipelineId
				: entry.definition.id === pipelineId,
		);
	} else if (isPlainRecord(source)) {
		raw = (
			source as Readonly<Record<string, PipelineDefinition | LoadedPipeline>>
		)[pipelineId];
	}
	if (!raw) return undefined;
	return isPipelineDefinition(raw) ? raw : raw.definition;
}
