import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { JournalCommandArgs } from "../journal-read";
import { invalidArgument } from "../journal-read/errors";
import { createPlatformMcpServer } from "./server";

/** Starts the stdio adapter. stdout is MCP framing; diagnostics stay on stderr. */
export function startPlatformMcp(parsed: JournalCommandArgs): number {
	if (parsed.positionals.length > 0) {
		throw invalidArgument("aqven mcp accepts no positional arguments");
	}
	const finalizeFlag = parsed.flags.get("--enable-finalize");
	if (finalizeFlag !== undefined && finalizeFlag !== "true") {
		throw invalidArgument("--enable-finalize must be a bare flag");
	}
	const enableFinalize = finalizeFlag === "true";
	serveStdio(() => createPlatformMcpServer({ enableFinalize }), {
		onerror: (error) => {
			console.error(`[aqven-mcp] ${error.message}`);
		},
	});
	return 0;
}
