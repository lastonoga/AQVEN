/**
 * Standalone JSON API server (Phase B) — SEPARATE from ui.ts (concurrent
 * sessions own that file). Read-only over .aqven/platform.db; port 4174
 * (env API_PORT / --port). node:http adapter, zero extra deps — the same
 * proven Request → app.fetch → Response pattern as the legacy UI server.
 *
 * Start: aqven api [--port 4174]
 *    or: PROBE_DIR=probes tsx packages/runtime/src/api/main.ts
 */
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { ensurePlatformReadIndexes } from "@aqven/db";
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

export const DEFAULT_API_PORT = 4174;

export async function startApiServer(options?: {
	port?: number;
	probeDir?: string;
	dbUrl?: string;
	cwd?: string;
	enableController?: boolean;
}): Promise<{ port: number; close: () => void }> {
	const port =
		options?.port ?? Number(process.env.API_PORT ?? DEFAULT_API_PORT);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new RuntimeConfigError(`Invalid API port: ${port}`);
	}
	const resolvedProbeDir = resolveApiProbeDir(options?.probeDir);
	const resolvedDbUrl =
		options?.dbUrl ??
		process.env.PLATFORM_DB_URL ??
		"file:./.aqven/platform.db";
	if (!resolvedDbUrl.includes("mode=ro")) {
		await ensurePlatformReadIndexes(resolvedDbUrl).catch(() => undefined);
	}
	let initialController:
		| Awaited<ReturnType<typeof ensureControllerRunning>>
		| undefined;
	if (options?.enableController && !resolvedDbUrl.includes("mode=ro")) {
		try {
			initialController = await ensureControllerRunning({
				workspaceRoot: options?.cwd ?? process.cwd(),
				dbUrl: resolvedDbUrl,
				probesDir: resolvedProbeDir,
			});
		} catch (err) {
			console.warn(
				`[api] controller auto-start unavailable, falling back to in-process handlers: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
	let ctx: Awaited<ReturnType<typeof createApiContext>>;
	try {
		ctx = await createApiContext({
			probeDir: resolvedProbeDir,
			dbUrl: resolvedDbUrl,
			cwd: options?.cwd,
		});
	} catch (err) {
		initialController?.close();
		throw err;
	}
	if (options?.enableController && !ctx.dbUrl.includes("mode=ro")) {
		ctx.controllerEnabled = true;
		if (initialController) ctx.controller = initialController;
	}
	// No response cache to pre-warm (owner @669/@676): createApiContext already
	// preloads the golden invariants; the run index + freshness are cheap live
	// reads over persisted invariants, so the first request is fast on its own.
	// Recompute derive runs on a worker thread (owner @96): the ~550 ms
	// synchronous stability compute must not block this server's event loop.
	const app = createApiApp(ctx, {
		recomputeExecutor: createWorkerRecomputeExecutor(),
	});
	const server = createServer(async (req, res) => {
		try {
			const url = `http://localhost:${port}${req.url ?? "/"}`;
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
		} catch (error) {
			if (!res.headersSent) {
				res.writeHead(500, {
					"content-type": "application/json; charset=utf-8",
				});
				res.end(
					JSON.stringify({
						error: error instanceof Error ? error.message : String(error),
					}),
				);
			} else if (!res.destroyed) {
				res.destroy();
			}
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", resolve);
	});
	// The ACTUAL listening port (port 0 → ephemeral; tests rely on this).
	const address = server.address();
	const boundPort =
		typeof address === "object" && address !== null ? address.port : port;
	console.log(
		`[api] http://localhost:${boundPort}/api (read-only; PROBE_DIR=${ctx.probeDir}; probes: ${[...ctx.probes.keys()].join(", ")})`,
	);
	if (ctx.probeErrors.length > 0) {
		for (const probeError of ctx.probeErrors) {
			console.error(
				`[api] probe load error — ${probeError.dir}: ${probeError.error}`,
			);
		}
	}

	const batchPoller =
		ctx.controllerEnabled || ctx.controller
			? { stop: () => {} }
			: startBackgroundBatchPoller(ctx, { label: "[api]" });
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
