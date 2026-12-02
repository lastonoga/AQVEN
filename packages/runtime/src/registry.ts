import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { contentHash } from "@aqven/core";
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
			const module = (await import(pathToFileURL(probeFile).href)) as {
				probe?: unknown;
			};
			if (isProbeDefinition(module.probe)) {
				// probe_hash = хэш ВСЕХ .ts файлов папки + МАТЕРИАЛИЗОВАННЫЙ
				// конфиг агентов из инференсов (модель, инструкции,
				// providerOptions). Агенты живут в shared-файлах вне папки
				// пробы — смена модели раньше НЕ меняла hash и разбивала
				// версионность эксперимента (инцидент 2026-11-20,
				// zoneImageAgent).
				const sourceHash = await hashFolderSources(probeDir);
				const agentConfigs = agentConfigsOf(module.probe);
				const combinedHash = agentConfigs
					? contentHash([sourceHash, agentConfigs])
					: sourceHash;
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
						(m): m is { name: string; primary?: boolean } =>
							!!m &&
							typeof m === "object" &&
							typeof (m as { name?: unknown }).name === "string",
					)
					.map((m) => ({
						name: m.name,
						...(m.primary === true ? { primary: true } : {}),
					}))
			: undefined;
		if (!checks && !metrics) return undefined;
		return { ...(checks ? { checks } : {}), ...(metrics ? { metrics } : {}) };
	} catch {
		return undefined;
	}
}

/** sha256 over every .ts file in the probe folder (name + content). */
async function hashFolderSources(dir: string): Promise<string> {
	const files: string[] = [];
	const walk = async (current: string) => {
		for (const entry of (await readdir(current, { withFileTypes: true })).sort(
			(a, b) => a.name.localeCompare(b.name),
		)) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) await walk(full);
			else if (entry.name.endsWith(".ts")) files.push(full);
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
 * Материализованный конфиг агента каждого инференса (plain object: name,
 * model, instructions, providerOptions…) — входит в probe_hash. Инстанс
 * Agent (с методом generateText) конфигом не считается: он уже создан
 * фабрикой и его параметры приходят из probe-уровня.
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
			configs[key] = agent;
		}
	}
	return Object.keys(configs).length > 0 ? configs : undefined;
}
