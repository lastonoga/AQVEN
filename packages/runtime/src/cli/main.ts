/**
 * Modular AQVEN CLI Router (`runCli`).
 *
 * Preserves 100% backward compatibility with `packages/runtime/src/cli.ts`
 * (every command, flag, output string, `--json` envelope, and exit code),
 * keeps `$0` validation/selftest/journal-read commands instant in-process,
 * and adds `aqven controller [start|stop|status|logs]`.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { executeJournalCommand } from "../journal-read";
import { batchCommand } from "./commands/batch";
import { controllerCommand } from "./commands/controller";
import {
	concludeCommand,
	dbCommand,
	evaluateCommand,
	historyCommand,
	noteCommand,
} from "./commands/evaluate";
import { compareCommand, goldenCommand } from "./commands/golden";
import { pipelineCommand, pipelinesListCommand } from "./commands/pipeline";
import { probeCommand, probesCommand } from "./commands/probe";
import { resumeCommand, runCommand } from "./commands/run";
import {
	apiCommand,
	mcpCommand,
	studioCommand,
	uiCommand,
} from "./commands/servers";
import { stabilityCommand, stabilizeCommand } from "./commands/stabilize";
import { USAGE, parseArgs, resolveProbesDir } from "./env";

export { USAGE, parseArgs, resolveProbesDir };

let epipeGuardInstalled = false;
function ensureEpipeGuard(): void {
	if (epipeGuardInstalled) return;
	epipeGuardInstalled = true;
	process.stdout.on("error", (error: NodeJS.ErrnoException) => {
		if (error.code === "EPIPE") process.exit(0);
		throw error;
	});
}

export async function runCli(
	argv: string[] = process.argv.slice(2),
): Promise<number> {
	ensureEpipeGuard();
	const parsed = parseArgs(argv);
	const uiLaunchId = parsed.flags.get("--ui-launch");
	if (uiLaunchId) process.env.AQVEN_UI_LAUNCH_ID = uiLaunchId;

	switch (parsed.command) {
		case "run":
			if (parsed.flags.has("--dataset")) return runCommand(parsed);
			if (parsed.positionals[0] === "finalize") {
				return executeJournalCommand("finalize", parsed);
			}
			return executeJournalCommand("run", parsed);
		case "runs":
		case "list":
			return executeJournalCommand("runs", parsed);
		case "attempt":
			return executeJournalCommand("attempt", parsed);
		case "artifact":
			return executeJournalCommand("artifact", parsed);
		case "definitions":
			return executeJournalCommand("definitions", parsed);
		case "definition":
			if (parsed.positionals[0] === "diff") {
				return executeJournalCommand("definition-diff", {
					...parsed,
					positionals: parsed.positionals.slice(1),
				});
			}
			return executeJournalCommand("definition", parsed);
		case "step":
			return executeJournalCommand("step", parsed);
		case "matrices":
			return executeJournalCommand("matrices", parsed);
		case "matrix":
			return executeJournalCommand("matrix", parsed);
		case "resume":
			return resumeCommand(parsed);
		case "stabilize":
			return stabilizeCommand(parsed);
		case "stability":
			return stabilityCommand(parsed);
		case "evaluate":
			return evaluateCommand(parsed);
		case "db":
			if (parsed.positionals[0] === "info") {
				return executeJournalCommand("db-info", {
					...parsed,
					positionals: parsed.positionals.slice(1),
				});
			}
			return dbCommand(parsed);
		case "probes":
			return probesCommand();
		case "probe":
			return probeCommand(parsed);
		case "pipelines":
			return pipelinesListCommand();
		case "pipeline":
			return pipelineCommand(parsed);
		case "batch":
		case "batches":
			return batchCommand(parsed);
		case "note":
			return noteCommand(parsed);
		case "conclude":
			return concludeCommand(parsed);
		case "history":
			return historyCommand(parsed);
		case "golden":
			if (parsed.positionals[0] === "list") {
				return executeJournalCommand("golden-list", {
					...parsed,
					positionals: parsed.positionals.slice(1),
				});
			}
			if (parsed.positionals[0] === "show") {
				return executeJournalCommand("golden-show", {
					...parsed,
					positionals: parsed.positionals.slice(1),
				});
			}
			if (parsed.positionals[0] === "verdicts") {
				return executeJournalCommand("golden-verdicts", {
					...parsed,
					positionals: parsed.positionals.slice(1),
				});
			}
			return goldenCommand(parsed);
		case "compare":
			return compareCommand(parsed);
		case "controller":
			return controllerCommand(parsed);
		case "studio":
			return studioCommand(parsed);
		case "ui":
			return uiCommand(parsed);
		case "api":
			return apiCommand(parsed);
		case "mcp":
			return mcpCommand(parsed);
		case "--help":
		case "-h":
		case "help":
			console.log(USAGE);
			return 0;
		default:
			console.error(USAGE);
			return 1;
	}
}

export * from "./env";

const isMainModule = (() => {
	const entryArg = process.argv[1];
	if (!entryArg) return false;
	try {
		return (
			path.resolve(entryArg) === path.resolve(fileURLToPath(import.meta.url))
		);
	} catch {
		return false;
	}
})();

if (isMainModule) {
	runCli().then(
		(code) => {
			process.exitCode = code;
		},
		(error: unknown) => {
			console.error(error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		},
	);
}
