/**
 * Project-agnostic, zero-restart TypeScript/ESM/CJS hot-module loader for
 * long-lived AQVEN servers (Studio, JSON API, MCP).
 *
 * Design:
 * 1. Uses Node's synchronous `module.registerHooks({ resolve })` (plus selective
 *    CommonJS `require.cache` eviction for directories without `"type": "module"`)
 *    to cache-bust ONLY user project source files (`isTrackableUserSourceFile`),
 *    keeping `node_modules/*` (`zod`, `@voltagent/core`, `ai`, `remeda`, …) and
 *    `@aqven/*` platform packages as single shared host instances (100% prototype,
 *    `instanceof z.ZodType`, and Symbol parity with zero memory bloat across reloads).
 * 2. Even when the platform dev server runs under `tsx watch`, user probe/pipeline
 *    edits reload in-process without restarting the HTTP API or interrupting jobs.
 * 3. Every local user file traversed during loading is captured automatically so
 *    `/api/pulse` detects transitive edits anywhere in the user's repo without
 *    directory-name hardcoding.
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import module, { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type HotModuleImporter = (filePath: string) => Promise<unknown>;

function safeRealpath(filePath: string): string {
	try {
		return realpathSync(filePath);
	} catch {
		return path.resolve(filePath);
	}
}

const HERE_DIR = safeRealpath(path.dirname(fileURLToPath(import.meta.url)));
const RUNTIME_PKG_DIR = safeRealpath(path.resolve(HERE_DIR, ".."));
const MONOREPO_PACKAGES_DIR = safeRealpath(path.resolve(RUNTIME_PKG_DIR, ".."));

const INTERNAL_PLATFORM_PACKAGE_NAMES = new Set([
	"boilerplate",
	"core",
	"create-aqven",
	"db",
	"docs",
	"harness",
	"journal",
	"matching",
	"mcp",
	"patterns",
	"runtime",
	"shared",
	"site",
	"studio",
]);

const IS_MONOREPO_LAYOUT =
	path.basename(RUNTIME_PKG_DIR) === "runtime" &&
	path.basename(MONOREPO_PACKAGES_DIR) === "packages" &&
	existsSync(path.join(MONOREPO_PACKAGES_DIR, "core"));

function isTrackableUserSourceFile(rawFilePath: string): boolean {
	const filePath = safeRealpath(rawFilePath);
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

function stripUrlQueryAndHash(rawUrl: string): string {
	return rawUrl.split("?")[0]?.split("#")[0] ?? rawUrl;
}

function tryFileUrlToPath(rawUrl: string): string | null {
	if (!rawUrl.startsWith("file://")) return null;
	try {
		return safeRealpath(fileURLToPath(stripUrlQueryAndHash(rawUrl)));
	} catch {
		return null;
	}
}

type RegisterHooksHandle = {
	deregister: () => void;
};

type RegisterHooksFn = (hooks: {
	resolve?: (
		specifier: string,
		context: { parentURL?: string; conditions?: string[] },
		nextResolve: (
			specifier: string,
			context?: { parentURL?: string; conditions?: string[] },
		) => { url: string; format?: string | null; shortCircuit?: boolean },
	) => { url: string; format?: string | null; shortCircuit?: boolean };
}) => RegisterHooksHandle;

const registerHooksFn: RegisterHooksFn | null =
	typeof (module as unknown as { registerHooks?: unknown }).registerHooks ===
	"function"
		? (
				module as unknown as { registerHooks: RegisterHooksFn }
			).registerHooks.bind(module)
		: null;

const cjsRequire = createRequire(import.meta.url);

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

function evictTrackedCjsCache(): void {
	const cache = cjsRequire.cache;
	if (!cache) return;
	for (const key of Object.keys(cache)) {
		const cleanKey = stripUrlQueryAndHash(key);
		if (path.isAbsolute(cleanKey) && isTrackableUserSourceFile(cleanKey)) {
			delete cache[key];
		}
	}
}

function collectTrackedCjsCache(watchedSet: Set<string>): void {
	const cache = cjsRequire.cache;
	if (!cache) return;
	for (const key of Object.keys(cache)) {
		const cleanKey = stripUrlQueryAndHash(key);
		if (path.isAbsolute(cleanKey) && isTrackableUserSourceFile(cleanKey)) {
			watchedSet.add(safeRealpath(cleanKey));
		}
	}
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
		const epoch = `aqven-hot-${randomUUID()}`;
		const watchedSet = new Set<string>();

		// Preferred path (Node 22.15+ / 23.5+ / 24+): synchronous `module.registerHooks`
		// selectively cache-busts ONLY user source files while sharing host `node_modules`
		// and `@aqven/*` singletons across all reloads.
		if (registerHooksFn) {
			evictTrackedCjsCache();
			const hook = registerHooksFn({
				resolve(specifier, context, nextResolve) {
					const resolved = nextResolve(specifier, context);
					const resolvedPath = tryFileUrlToPath(resolved.url);
					if (resolvedPath && isTrackableUserSourceFile(resolvedPath)) {
						watchedSet.add(resolvedPath);
						const cleanUrl = stripUrlQueryAndHash(resolved.url);
						return {
							...resolved,
							url: `${cleanUrl}?aqven_hot=${epoch}`,
						};
					}
					return resolved;
				},
			});
			try {
				const importer: HotModuleImporter = async (filePath: string) => {
					const absPath = safeRealpath(path.resolve(filePath));
					if (isTrackableUserSourceFile(absPath)) {
						watchedSet.add(absPath);
					}
					return import(pathToFileURL(absPath).href);
				};
				const result = await fn(importer);
				collectTrackedCjsCache(watchedSet);
				return {
					result,
					watchedFiles: [...watchedSet].sort(),
				};
			} finally {
				hook.deregister();
			}
		}

		// Fallback for older Node versions without `module.registerHooks`
		const tsxRegister = await loadTsxRegister();
		if (tsxRegister) {
			const scoped = tsxRegister({
				namespace: epoch,
				onImport: (url) => {
					const resolved = tryFileUrlToPath(url);
					if (resolved && isTrackableUserSourceFile(resolved)) {
						watchedSet.add(resolved);
					}
				},
			});
			try {
				const importer: HotModuleImporter = async (filePath: string) => {
					const absPath = safeRealpath(path.resolve(filePath));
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
							return import(`${fileUrl}?v=${epoch}`);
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

		const importer: HotModuleImporter = async (filePath: string) => {
			const absPath = safeRealpath(path.resolve(filePath));
			if (isTrackableUserSourceFile(absPath)) {
				watchedSet.add(absPath);
			}
			return import(`${pathToFileURL(absPath).href}?v=${epoch}`);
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
