/**
 * Unified AQVEN Studio + JSON API server (`aqven studio [--port 4174]`).
 * Serves `/api/*` via `createApiApp` and serves the pre-built React SPA from
 * bundled `studio-dist/` (or monorepo `packages/studio/dist/`).
 */
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ensureControllerRunning } from "../controller/ensure-controller";
import { RuntimeConfigError } from "../errors";
import { createWorkerRecomputeExecutor } from "../recompute-executor";
import {
	closeApiContext,
	createApiContext,
	resolveApiProbeDir,
} from "./context";
import { startBackgroundBatchPoller } from "./pulse";
import { createApiApp } from "./routes";
import { DEFAULT_API_PORT } from "./server";

const MIME_BY_EXT: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
};

function resolveStudioDistDir(): string | null {
	const candidates = [
		fileURLToPath(new URL("../../studio-dist", import.meta.url)),
		fileURLToPath(new URL("../studio-dist", import.meta.url)),
		path.resolve("packages/studio/dist"),
	];
	for (const dir of candidates) {
		if (existsSync(path.join(dir, "index.html"))) {
			return dir;
		}
	}
	return null;
}

export async function startStudioServer(options?: {
	port?: number;
	probeDir?: string;
	dbUrl?: string;
	enableController?: boolean;
}): Promise<{ port: number; close: () => void }> {
	const port =
		options?.port ?? Number(process.env.STUDIO_PORT ?? DEFAULT_API_PORT);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new RuntimeConfigError(`Invalid Studio port: ${port}`);
	}

	const studioDist = resolveStudioDistDir();
	if (!studioDist) {
		throw new RuntimeConfigError(
			"AQVEN Studio static bundle not found (build @aqven/studio first, or run `aqven ui` for the built-in SSR inspector).",
		);
	}

	const resolvedProbeDir = resolveApiProbeDir(options?.probeDir);
	const resolvedDbUrl =
		options?.dbUrl ??
		process.env.PLATFORM_DB_URL ??
		"file:./.aqven/platform.db";
	let initialController:
		| Awaited<ReturnType<typeof ensureControllerRunning>>
		| undefined;
	if (options?.enableController && !resolvedDbUrl.includes("mode=ro")) {
		try {
			initialController = await ensureControllerRunning({
				workspaceRoot: process.cwd(),
				dbUrl: resolvedDbUrl,
				probesDir: resolvedProbeDir,
			});
		} catch (err) {
			console.warn(
				`[studio] controller auto-start unavailable, falling back to in-process handlers: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
	let ctx: Awaited<ReturnType<typeof createApiContext>>;
	try {
		ctx = await createApiContext({
			probeDir: resolvedProbeDir,
			dbUrl: resolvedDbUrl,
		});
	} catch (err) {
		initialController?.close();
		throw err;
	}
	if (options?.enableController && !ctx.dbUrl.includes("mode=ro")) {
		ctx.controllerEnabled = true;
		if (initialController) ctx.controller = initialController;
	}
	const app = createApiApp(ctx, {
		recomputeExecutor: createWorkerRecomputeExecutor(),
	});

	const server = createServer(async (req, res) => {
		try {
			const rawUrl = req.url ?? "/";
			if (rawUrl === "/api" || rawUrl.startsWith("/api/")) {
				const url = `http://localhost:${port}${rawUrl}`;
				const headers = new Headers();
				for (const [key, value] of Object.entries(req.headers)) {
					if (typeof value === "string") headers.set(key, value);
				}
				const method = req.method ?? "GET";
				const hasBody =
					method !== "GET" &&
					method !== "HEAD" &&
					(req.headers["transfer-encoding"] !== undefined ||
						(req.headers["content-length"] !== undefined &&
							req.headers["content-length"] !== "0"));
				const init: RequestInit & { duplex?: "half" } = {
					method,
					headers,
					...(hasBody
						? {
								body: Readable.toWeb(req) as unknown as BodyInit,
								duplex: "half" as const,
							}
						: {}),
				};
				const response = await app.fetch(new Request(url, init));
				res.writeHead(
					response.status,
					Object.fromEntries(response.headers) as Record<string, string>,
				);
				if (!response.body || method === "HEAD") {
					res.end();
				} else {
					const bodyStream = Readable.fromWeb(
						response.body as import("node:stream/web").ReadableStream,
					);
					const cleanup = () => {
						if (!bodyStream.destroyed) bodyStream.destroy();
					};
					req.on("close", cleanup);
					res.on("close", cleanup);
					bodyStream.on("error", () => {
						if (!res.destroyed) res.destroy();
					});
					bodyStream.pipe(res);
				}
				return;
			}

			const pathname = decodeURIComponent(
				new URL(rawUrl, "http://localhost").pathname,
			);
			const relPath = pathname.replace(/^\/+/, "");
			const candidate = path.resolve(studioDist, relPath);
			if (
				relPath &&
				candidate.startsWith(studioDist + path.sep) &&
				existsSync(candidate)
			) {
				const fileStat = await stat(candidate);
				if (fileStat.isFile()) {
					const ext = path.extname(candidate).toLowerCase();
					const body = await readFile(candidate);
					res.writeHead(200, {
						"content-type": MIME_BY_EXT[ext] ?? "application/octet-stream",
						"cache-control":
							ext === ".html" ? "no-cache" : "public, max-age=3600",
					});
					res.end(body);
					return;
				}
			}

			const indexHtml = await readFile(path.join(studioDist, "index.html"));
			res.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-cache",
			});
			res.end(indexHtml);
		} catch (error) {
			res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
			res.end(
				JSON.stringify({
					error: error instanceof Error ? error.message : String(error),
				}),
			);
		}
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", resolve);
	});
	const address = server.address();
	const boundPort =
		typeof address === "object" && address !== null ? address.port : port;
	console.log(
		`AQVEN Studio: http://localhost:${boundPort}  (PROBE_DIR=${ctx.probeDir}; probes: ${[...ctx.probes.keys()].join(", ")})`,
	);
	const batchPoller =
		ctx.controllerEnabled || ctx.controller
			? { stop: () => {} }
			: startBackgroundBatchPoller(ctx, { label: "[studio]" });
	return {
		port: boundPort,
		close: () => {
			batchPoller.stop();
			server.closeAllConnections?.();
			server.close();
			closeApiContext(ctx);
		},
	};
}
