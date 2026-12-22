/**
 * Project-agnostic, zero-restart TypeScript/ESM hot-module loader for long-lived
 * AQVEN servers (Studio, JSON API, MCP).
 *
 * Uses an isolated `tsx/esm/api` loader namespace per reload epoch so:
 * 1. Transitive edits anywhere in the user's import graph (`probe.ts`, `prompt.ts`,
 *    `schema.ts`, `workflow.ts`, `agents/*.ts`, `pipelines/*.ts`, `aqven.config.ts`
 *    in ANY directory structure) reload with fresh module instances without
 *    restarting the HTTP API process or interrupting Controller / Worker Pods.
 * 2. Even when the platform dev server runs under `tsx watch`, user probe/pipeline
 *    imports stay isolated from the root `tsx watch` graph and never trigger whole-API
 *    process restarts.
 * 3. Every local user file traversed during loading is captured via `onImport` so
 *    `/api/pulse` detects edits to shared files outside `PROBE_DIR` / `PIPELINE_DIR`
 *    automatically without directory-name hardcoding.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type HotModuleImporter = (filePath: string) => Promise<unknown>;

const HERE_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_PKG_DIR = path.resolve(HERE_DIR, "..");
const MONOREPO_PACKAGES_DIR = path.resolve(RUNTIME_PKG_DIR, "..");

const INTERNAL_PLATFORM_PACKAGE_NAMES = new Set([
	"core",
	"db",
	"docs",
	"harness",
	"journal",
	"matching",
	"patterns",
	"runtime",
	"shared",
	"studio",
]);

const IS_MONOREPO_LAYOUT =
	path.basename(RUNTIME_PKG_DIR) === "runtime" &&
	path.basename(MONOREPO_PACKAGES_DIR) === "packages" &&
	existsSync(path.join(MONOREPO_PACKAGES_DIR, "core"));

function isTrackableUserSourceFile(filePath: string): boolean {
	if (filePath.includes(`${path.sep}node_modules${path.sep}`)) {
		return false;
	}
	if (filePath.startsWith(RUNTIME_PKG_DIR + path.sep)) {
		return false;
	}
	if (
		IS_MONOREPO_LAYOUT &&
		filePath.startsWith(MONOREPO_PACKAGES_DIR + path.sep)
	) {
		const rel = path.relative(MONOREPO_PACKAGES_DIR, filePath);
		const topPkg = rel.split(path.sep)[0] ?? "";
		if (INTERNAL_PLATFORM_PACKAGE_NAMES.has(topPkg)) {
			return false;
		}
	}
	return true;
}

function tryFileUrlToPath(rawUrl: string): string | null {
	if (!rawUrl.startsWith("file://")) return null;
	try {
		const cleanUrl = rawUrl.split("?")[0]?.split("#")[0] ?? rawUrl;
		return fileURLToPath(cleanUrl);
	} catch {
		return null;
	}
}

type TsxScopedHandle = {
	import: (specifier: string, parent: string) => Promise<unknown>;
	unregister: () => Promise<void>;
};

type TsxRegisterFn = (options: {
	namespace: string;
	onImport?: (url: string) => void;
}) => TsxScopedHandle;

let cachedTsxRegister: TsxRegisterFn | null | undefined;

async function loadTsxRegister(): Promise<TsxRegisterFn | null> {
	if (cachedTsxRegister !== undefined) return cachedTsxRegister;
	try {
		const mod = (await import("tsx/esm/api")) as {
			register?: TsxRegisterFn;
		};
		cachedTsxRegister =
			typeof mod.register === "function" ? mod.register : null;
	} catch {
		cachedTsxRegister = null;
	}
	return cachedTsxRegister;
}

// Serialize scoped loader registrations so concurrent calls never interleave
// Node module customization hooks within the same process.
let scopeMutex: Promise<void> = Promise.resolve();

export async function withHotImportScope<T>(
	fn: (importer: HotModuleImporter) => Promise<T>,
): Promise<{ result: T; watchedFiles: string[] }> {
	let releaseMutex!: () => void;
	const prev = scopeMutex;
	scopeMutex = new Promise<void>((resolve) => {
		releaseMutex = resolve;
	});
	await prev;

	try {
		const namespace = `aqven-hot-${randomUUID()}`;
		const watchedSet = new Set<string>();
		const tsxRegister = await loadTsxRegister();

		if (tsxRegister) {
			const scoped = tsxRegister({
				namespace,
				onImport: (url) => {
					const resolved = tryFileUrlToPath(url);
					if (resolved && isTrackableUserSourceFile(resolved)) {
						watchedSet.add(resolved);
					}
				},
			});
			try {
				const importer: HotModuleImporter = async (filePath: string) => {
					const absPath = path.resolve(filePath);
					if (isTrackableUserSourceFile(absPath)) {
						watchedSet.add(absPath);
					}
					const fileUrl = pathToFileURL(absPath).href;
					const parentUrl = pathToFileURL(
						path.join(path.dirname(absPath), "__aqven_hot_parent__.mjs"),
					).href;
					try {
						return await scoped.import(fileUrl, parentUrl);
					} catch (err) {
						const msg = err instanceof Error ? err.message : String(err);
						if (msg.includes("?namespace=")) {
							// CJS directory without `"type": "module"` — fall back to query-busted ESM import
							return import(`${fileUrl}?v=${namespace}`);
						}
						throw err;
					}
				};
				const result = await fn(importer);
				return {
					result,
					watchedFiles: [...watchedSet].sort(),
				};
			} finally {
				await scoped.unregister();
			}
		}

		// Fallback for plain Node environments without `tsx` (e.g. pre-compiled .js/.mjs)
		const importer: HotModuleImporter = async (filePath: string) => {
			const absPath = path.resolve(filePath);
			if (isTrackableUserSourceFile(absPath)) {
				watchedSet.add(absPath);
			}
			const bustUrl = `${pathToFileURL(absPath).href}?v=${namespace}`;
			return import(bustUrl);
		};
		const result = await fn(importer);
		return {
			result,
			watchedFiles: [...watchedSet].sort(),
		};
	} finally {
		releaseMutex();
	}
}
