import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkflowChain } from "@aqven/patterns";
import { z } from "zod";
import { SimulationError } from "../errors";
import { type ProbeDefinition, createProbeRuntime } from "../runtime";

export interface CrashFixtureOptions {
	callsPath: string;
	bStartedPath: string;
	recoverPath: string;
	/** Arm the blocking failure only after the original run (replay-crash mode). */
	blockOnlyWhenPathExists?: string;
}

export function makeCrashProbe(options: CrashFixtureOptions): ProbeDefinition {
	return {
		id: "test.restart-crash",
		version: 1,
		build: () =>
			createWorkflowChain({
				id: "test.restart-crash",
				name: "Restart after process crash",
				input: z.object({
					datasetPath: z.string(),
					limit: z.number().optional(),
				}),
				result: z.any(),
			})
				.andThen({
					id: "a",
					execute: async () => {
						appendFileSync(options.callsPath, "a\n", "utf8");
						return { value: 1 };
					},
				})
				.andThen({
					id: "b",
					execute: async ({ data }: { data: { value: number } }) => {
						appendFileSync(options.callsPath, "b\n", "utf8");
						const armed = options.blockOnlyWhenPathExists
							? existsSync(options.blockOnlyWhenPathExists)
							: true;
						if (armed && !existsSync(options.recoverPath)) {
							writeFileSync(options.bStartedPath, "running", "utf8");
							// Keep the child alive until the parent sends SIGKILL. The timer is
							// intentionally process-local and disappears with the crash.
							await new Promise<void>((resolve) => {
								const timer = setInterval(() => {
									if (existsSync(options.recoverPath)) {
										clearInterval(timer);
										resolve();
									}
								}, 10);
							});
						}
						return { value: data.value + 1 };
					},
				})
				.andThen({
					id: "c",
					execute: async ({ data }: { data: { value: number } }) => {
						appendFileSync(options.callsPath, "c\n", "utf8");
						return { value: data.value * 2 };
					},
				}) as never,
	};
}

async function main(): Promise<void> {
	const [
		dbUrl,
		callsPath,
		bStartedPath,
		recoverPath,
		blockOnlyWhenPathExists,
		mode,
		sourceRunId,
	] = process.argv.slice(2);
	if (!dbUrl || !callsPath || !bStartedPath || !recoverPath) {
		throw new SimulationError(
			"crash fixture requires db, calls, marker and recovery paths",
		);
	}
	const runtime = await createProbeRuntime({ dbUrl });
	const probe = makeCrashProbe({
		callsPath,
		bStartedPath,
		recoverPath,
		blockOnlyWhenPathExists,
	});
	const summary =
		mode === "replay"
			? await runtime.resumeProbe(probe, {
					runId: String(sourceRunId),
					stepId: "b",
					inputData: { value: 10 },
				})
			: await runtime.runProbe(probe, {
					datasetRef: "crash-fixture",
					input: { datasetPath: "unused" },
					kind: "smoke",
				});
	await runtime.close();
	if (summary.status !== "done") {
		throw new SimulationError(summary.error ?? `unexpected ${summary.status}`);
	}
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	await main();
}
