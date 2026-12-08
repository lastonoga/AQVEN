import { loadAqvenConfig, projectEmbedderOf } from "../../config";
import { startPlatformMcp } from "../../mcp/stdio";
import { discoverProbes } from "../../registry";
import { type ParsedArgs, resolveProbesDir } from "../env";

function parseOptionalPort(
	portRaw: string | undefined,
): { ok: true; port?: number } | { ok: false } {
	if (portRaw === undefined) return { ok: true };
	const port = Number(portRaw);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		console.error(`Invalid --port value: ${portRaw}`);
		return { ok: false };
	}
	return { ok: true, port };
}

function waitForShutdownSignal(closeServer: () => void): Promise<void> {
	return new Promise<void>((resolve) => {
		const onSig = () => {
			process.off("SIGINT", onSig);
			process.off("SIGTERM", onSig);
			closeServer();
			resolve();
		};
		process.on("SIGINT", onSig);
		process.on("SIGTERM", onSig);
	});
}

export async function studioCommand(parsed: ParsedArgs): Promise<number> {
	const { startStudioServer } = await import("../../api/studio-server");
	const parsedPort = parseOptionalPort(parsed.flags.get("--port"));
	if (!parsedPort.ok) return 1;
	const server = await startStudioServer({
		port: parsedPort.port,
		enableController: true,
	});
	await waitForShutdownSignal(() => server.close());
	return 0;
}

export async function apiCommand(parsed: ParsedArgs): Promise<number> {
	const { startApiServer } = await import("../../api/server");
	const parsedPort = parseOptionalPort(parsed.flags.get("--port"));
	if (!parsedPort.ok) return 1;
	const server = await startApiServer({
		port: parsedPort.port,
		enableController: true,
	});
	await waitForShutdownSignal(() => server.close());
	return 0;
}

export async function uiCommand(parsed: ParsedArgs): Promise<number> {
	const port = Number(parsed.flags.get("--port") ?? 4173);
	const { startUiServer } = await import("../../ui");
	const probesDir = resolveProbesDir();
	const discovered = await discoverProbes(probesDir);
	const config = await loadAqvenConfig(probesDir);
	const server = await startUiServer({
		port,
		probes: discovered.probes,
		stabilityEmbedder: projectEmbedderOf(config),
	});
	console.log(`UI: http://localhost:${server.port}  (Ctrl+C to stop)`);
	await waitForShutdownSignal(() => server.close());
	return 0;
}

export async function mcpCommand(parsed: ParsedArgs): Promise<number> {
	return startPlatformMcp(parsed);
}
