/**
 * Standalone entry: tsx packages/runtime/src/api/main.ts [--port 4174]
 * (equivalent to `npm run aqven -- api`). Read-only JSON API for studio.
 */
import { DEFAULT_API_PORT, startApiServer } from "./server";

function portFromArgs(): number {
	const index = process.argv.indexOf("--port");
	const raw = index >= 0 ? process.argv[index + 1] : undefined;
	const port = Number(raw ?? process.env.API_PORT ?? DEFAULT_API_PORT);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		console.error(`Invalid --port value: ${raw ?? process.env.API_PORT}`);
		process.exit(1);
	}
	return port;
}

startApiServer({ port: portFromArgs(), enableController: true }).then(
	(server) => {
		const shutdown = () => {
			server.close();
			process.exit(0);
		};
		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);
	},
	(error: unknown) => {
		console.error(
			`[api] failed to start: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exit(1);
	},
);
