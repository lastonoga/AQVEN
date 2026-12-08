/**
 * Scoped `VoltAgent` bootstrap, noop remote-observability isolation, durable
 * `PlatformWorkflowMemory` + `Journal` wiring, and process-listener hygiene.
 */
import path from "node:path";
import { DEFAULT_DB_URL, createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import type { Client } from "@libsql/client";
import {
	type ObservabilityStorageAdapter,
	VoltAgent,
	WorkflowRegistry,
	createVoltAgentObservability,
} from "@voltagent/core";
import { createPinoLogger } from "@voltagent/logger";
import { PlatformWorkflowMemory } from "../workflow-memory";
import type { DurableWorkflow } from "./types";

export const noopObservabilityStorage: ObservabilityStorageAdapter & {
	destroy(): void;
} = {
	addSpan: async () => {},
	updateSpan: async () => {},
	getSpan: async () => null,
	getTrace: async () => [],
	listTraces: async () => [],
	saveLogRecord: async () => {},
	getLogsByTraceId: async () => [],
	getLogsBySpanId: async () => [],
	queryLogs: async () => [],
	deleteOldSpans: async () => 0,
	deleteOldLogs: async () => 0,
	clear: async () => {},
	destroy: () => {},
	getInfo: () => ({
		adapter: "noop",
		displayName: "No-op Observability Adapter",
		persistent: false,
	}),
};

export interface ScopedVoltBootstrap {
	dbUrl: string;
	client: Client;
	workflowMemory: PlatformWorkflowMemory;
	voltAgent: VoltAgent;
	journal: Journal;
	ownedWorkflows: Set<DurableWorkflow>;
	close: () => Promise<void>;
}

export async function createScopedVoltBootstrap(options: {
	dbUrl?: string;
	blobsDir?: string;
}): Promise<ScopedVoltBootstrap> {
	// VoltAgent's lazily created observability starts remote processors on
	// ref'd intervals. Install our no-remote instance through VoltAgent itself;
	// workflowMemory makes every subsequent toWorkflow() durable by default.
	const observability = createVoltAgentObservability({
		storage: noopObservabilityStorage,
		spanFilters: {
			enabled: true,
			instrumentationScopeNames: ["__aqven_noop__"],
		},
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never);

	const dbUrl = options.dbUrl ?? DEFAULT_DB_URL;
	const client: Client = await createPlatformDb(dbUrl);
	const workflowMemory = new PlatformWorkflowMemory(client, dbUrl);

	const sigintBefore = new Set(process.listeners("SIGINT"));
	const sigtermBefore = new Set(process.listeners("SIGTERM"));
	const rejectionBefore = new Set(process.listeners("unhandledRejection"));

	const voltAgent = new VoltAgent({
		workflowMemory,
		observability,
		logger: createPinoLogger({ level: "silent" }),
		checkDependencies: false,
	});

	// VoltAgent installs process handlers in its constructor without removing
	// them in shutdown(). Track only this instance's handlers so repeated
	// CLI/test runtimes do not leak listeners or remove unrelated handlers.
	const ownedListenerRemovers = [
		...process
			.listeners("SIGINT")
			.filter((listener) => !sigintBefore.has(listener))
			.map((listener) => () => process.removeListener("SIGINT", listener)),
		...process
			.listeners("SIGTERM")
			.filter((listener) => !sigtermBefore.has(listener))
			.map((listener) => () => process.removeListener("SIGTERM", listener)),
		...process
			.listeners("unhandledRejection")
			.filter((listener) => !rejectionBefore.has(listener))
			.map(
				(listener) => () =>
					process.removeListener("unhandledRejection", listener),
			),
	];

	await voltAgent.ready;

	const journal = new Journal(client, {
		blobsDir: options.blobsDir ?? path.resolve(".aqven", "blobs"),
		stepIoWriter: async ({ runId, stepRowId, kind, payloadJson }) => {
			const { mkdir, rename, writeFile } = await import("node:fs/promises");
			const probe = await client.execute({
				sql: "SELECT probe_id FROM runs WHERE run_id = ?",
				args: [runId],
			});
			const probeId = String(probe.rows[0]?.probe_id ?? "_unknown");
			const rel = `${runId}.steps/${stepRowId}.${kind}.json`;
			const target = path.resolve(".aqven", "runs", probeId, rel);
			await mkdir(path.dirname(target), { recursive: true });
			await writeFile(`${target}.tmp`, payloadJson, "utf8");
			await rename(`${target}.tmp`, target);
			return rel;
		},
	});

	const ownedWorkflows = new Set<DurableWorkflow>();

	const close = async (): Promise<void> => {
		let closeError: unknown;
		for (const closeResource of [
			() => voltAgent.shutdown(),
			() => workflowMemory.close(),
			() => journal.close(),
		]) {
			try {
				await closeResource();
			} catch (error) {
				closeError ??= error;
			}
		}
		for (const removeListener of ownedListenerRemovers) {
			removeListener();
		}
		const wfRegistry = WorkflowRegistry.getInstance();
		for (const wf of ownedWorkflows) {
			if (wfRegistry.getWorkflow(wf.id)?.workflow === (wf as never)) {
				wfRegistry.unregisterWorkflow(wf.id);
			}
		}
		ownedWorkflows.clear();
		if (closeError) throw closeError;
	};

	return {
		dbUrl,
		client,
		workflowMemory,
		voltAgent,
		journal,
		ownedWorkflows,
		close,
	};
}
