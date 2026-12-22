import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { contentHash } from "@aqven/core";
import type { MetricKind, MetricPolarity, MetricTarget } from "@aqven/shared";
import type { HotModuleImporter } from "./hot-import";
import { serializeAgentConfigForHash } from "./model-spec";
import type { ProbeDefinition } from "./runtime";

export interface LoadedProbe {
	definition: ProbeDefinition;
	dir: string;
}

export interface ProbeLoadError {
	dir: string;
	error: string;
}

export interface DiscoveredProbes {
	probes: Map<string, LoadedProbe>;
	/** probe.ts files that failed to load — never swallowed silently:
	 * an error the agent can't see is a probe that "doesn't exist". */
	errors: ProbeLoadError[];
}

export function isProbeRuntimeSourceFile(entryName: string): boolean {
	if (!entryName.endsWith(".ts")) return false;
	if (
		entryName.endsWith(".test.ts") ||
		entryName.endsWith(".spec.ts") ||
		entryName.endsWith(".d.ts")
	) {
		return false;
	}
	return true;
}

export function isProbeIgnoredSourceDir(entryName: string): boolean {
	return entryName === "__tests__" || entryName === "node_modules";
}

export async function computeProbeSourceHash(
	probeDir: string,
	probe: {
		inferences?: Record<string, unknown>;
		workflow?: { inferences?: Record<string, unknown> };
	},
): Promise<string> {
	const sourceHash = await hashFolderSources(probeDir);
	const agentConfigs = agentConfigsOf(probe);
	return agentConfigs ? contentHash([sourceHash, agentConfigs]) : sourceHash;
}

export { readContractMeta as readProbeContractMeta };

function isProbeDefinition(value: unknown): value is ProbeDefinition {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<ProbeDefinition>;
	return (
		typeof candidate.id === "string" &&
		(typeof candidate.build === "function" ||
			typeof candidate.workflow === "object") &&
		(typeof candidate.version === "number" ||
			typeof candidate.version === "string")
	);
}

/**
 * Auto-discovers probes: every src/probes/<name>/probe.ts that exports
 * `probe: ProbeDefinition` is registered — that is the whole registration
 * contract, no manual wiring. Load failures are reported, not hidden.
 */
export async function discoverProbes(
	probesDir = path.resolve("src/probes"),
	options?: { importer?: HotModuleImporter },
): Promise<DiscoveredProbes> {
	const probes = new Map<string, LoadedProbe>();
	const errors: ProbeLoadError[] = [];
	let entries: string[] = [];
	try {
		entries = await readdir(probesDir);
	} catch {
		return { probes, errors };
	}
	for (const entry of entries.sort()) {
		const probeDir = path.join(probesDir, entry);
		const probeFile = path.join(probeDir, "probe.ts");
		try {
			const module = (
				options?.importer
					? await options.importer(probeFile)
					: await import(pathToFileURL(probeFile).href)
			) as {
				probe?: unknown;
			};
			if (isProbeDefinition(module.probe)) {
				// probe_hash = hash of ALL .ts files in the folder + MATERIALIZED
				// agent configs from inferences (model, instructions, providerOptions).
				// Agents live in shared files outside the probe folder — changing a
				// model previously left the hash unchanged and broke experiment
				// versioning (incident 2026-11-20).
				const combinedHash = await computeProbeSourceHash(
					probeDir,
					module.probe,
				);
				// Hash-safe checks declaration (owner @580): a checks.json sidecar
				// carries desc/rule/threshold WITHOUT touching probe.ts — .json is
				// not hashed by hashFolderSources, so probe_hash stays identical.
				const contractMeta = await readContractMeta(probeDir);
				probes.set(module.probe.id, {
					definition: {
						...module.probe,
						sourceHash: combinedHash,
						...(contractMeta ? { contractMeta } : {}),
					},
					dir: entry,
				});
			} else if (module.probe !== undefined) {
				errors.push({
					dir: entry,
					error:
						"probe export exists but is not a ProbeDefinition (needs id, version, build)",
				});
			}
		} catch (error) {
			errors.push({
				dir: entry,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return { probes, errors };
}

/** Load the optional hash-safe checks.json sidecar (owner @580). Malformed or
 *  absent → undefined (never breaks discovery; the contract honestly lacks the
 *  declaration). Only desc/rule/threshold/primary metadata — no computation. */
async function readContractMeta(
	dir: string,
): Promise<ProbeDefinition["contractMeta"] | undefined> {
	try {
		const parsed = JSON.parse(
			await readFile(path.join(dir, "checks.json"), "utf8"),
		) as { checks?: unknown; metrics?: unknown };
		const checks = Array.isArray(parsed.checks)
			? parsed.checks
					.filter(
						(
							c,
						): c is {
							name: string;
							desc?: string;
							rule?: string;
							threshold?: string;
						} =>
							!!c &&
							typeof c === "object" &&
							typeof (c as { name?: unknown }).name === "string",
					)
					.map((c) => ({
						name: c.name,
						...(typeof c.desc === "string" ? { desc: c.desc } : {}),
						...(typeof c.rule === "string" ? { rule: c.rule } : {}),
						...(typeof c.threshold === "string"
							? { threshold: c.threshold }
							: {}),
					}))
			: undefined;
		const metrics = Array.isArray(parsed.metrics)
			? parsed.metrics
					.filter(
						(m): m is Record<string, unknown> & { name: string } =>
							!!m &&
							typeof m === "object" &&
							!Array.isArray(m) &&
							typeof (m as { name?: unknown }).name === "string" &&
							(m as { name: string }).name.length > 0,
					)
					.map((m) => {
						let target: number | MetricTarget | undefined;
						if (typeof m.target === "number" && Number.isFinite(m.target)) {
							target = m.target;
						} else if (
							m.target &&
							typeof m.target === "object" &&
							!Array.isArray(m.target)
						) {
							const rawTarget = m.target as Record<string, unknown>;
							const min =
								typeof rawTarget.min === "number" &&
								Number.isFinite(rawTarget.min)
									? rawTarget.min
									: undefined;
							const max =
								typeof rawTarget.max === "number" &&
								Number.isFinite(rawTarget.max)
									? rawTarget.max
									: undefined;
							if (min !== undefined || max !== undefined) {
								target = {
									...(min !== undefined ? { min } : {}),
									...(max !== undefined ? { max } : {}),
								};
							}
						}
						return {
							name: m.name,
							...(typeof m.desc === "string" ? { desc: m.desc } : {}),
							...(typeof m.formula === "string" ? { formula: m.formula } : {}),
							...(typeof m.kind === "string"
								? { kind: m.kind as MetricKind }
								: {}),
							...(typeof m.unit === "string" ? { unit: m.unit } : {}),
							...(typeof m.polarity === "string"
								? { polarity: m.polarity as MetricPolarity }
								: {}),
							...(target !== undefined ? { target } : {}),
							...(m.primary === true ? { primary: true } : {}),
							...(typeof m.headlineKey === "string" && m.headlineKey.length > 0
								? { headlineKey: m.headlineKey }
								: {}),
						};
					})
			: undefined;
		if (!checks && !metrics) return undefined;
		return { ...(checks ? { checks } : {}), ...(metrics ? { metrics } : {}) };
	} catch {
		return undefined;
	}
}

/** sha256 over every runtime .ts file in the probe folder (name + content),
 *  excluding unit test files (*.test.ts, *.spec.ts, __tests__/) and ambient .d.ts. */
async function hashFolderSources(dir: string): Promise<string> {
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

/**
 * Materialized agent config for each inference (plain object: name, model,
 * instructions, providerOptions…) — included in probe_hash. An already
 * instantiated Agent (with generateText) is not treated as a config object:
 * it was constructed by a factory and its parameters come from the probe level.
 */
function agentConfigsOf(probe: {
	inferences?: Record<string, unknown>;
	workflow?: { inferences?: Record<string, unknown> };
}): Record<string, unknown> | undefined {
	const inferences = {
		...(probe.workflow?.inferences ?? {}),
		...(probe.inferences ?? {}),
	} as Record<string, { agent?: unknown }>;
	const configs: Record<string, unknown> = {};
	for (const [key, spec] of Object.entries(inferences)) {
		const agent = spec?.agent;
		if (
			agent &&
			typeof agent === "object" &&
			typeof (agent as { generateText?: unknown }).generateText !== "function"
		) {
			configs[key] = serializeAgentConfigForHash(
				agent as Record<string, unknown>,
			);
		}
	}
	return Object.keys(configs).length > 0 ? configs : undefined;
}
