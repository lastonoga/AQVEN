import { appendFileSync } from "node:fs";
import {
	InMemoryObservabilityAdapter,
	Memory,
	createVoltAgentObservability,
	createWorkflowChain,
} from "@voltagent/core";
import { LibSQLMemoryAdapter } from "@voltagent/libsql";
import { z } from "zod";

const [mode, dbUrl, callsPath, executionsPath] = process.argv.slice(2);
if (!mode || !dbUrl || !callsPath || !executionsPath) {
	process.stderr.write(
		"usage: child <run|replay> <db-url> <calls> <executions>\n",
	);
	process.exit(1);
}

const observability = createVoltAgentObservability({
	storage: new InMemoryObservabilityAdapter({ cleanupIntervalMs: 0 }),
	voltOpsSync: { sampling: { strategy: "never" } },
});
const storage = new LibSQLMemoryAdapter({ url: dbUrl });
const memory = new Memory({ storage });
const record = (step) => appendFileSync(callsPath, `${step}\n`, "utf8");
const workflow = createWorkflowChain({
	id: "contract.cross-process",
	name: "Cross-process replay contract",
	input: z.object({ value: z.number() }),
	result: z.any(),
	memory,
	observability,
})
	.andThen({
		id: "a",
		execute: async ({ data }) => {
			record("a");
			return { value: data.value + 1 };
		},
	})
	.andThen({
		id: "b",
		execute: async ({ data }) => {
			record("b");
			return { value: data.value + 10 };
		},
	})
	.andThen({
		id: "c",
		execute: async ({ data }) => {
			record("c");
			return { value: data.value + 100 };
		},
	})
	.toWorkflow();

try {
	const result =
		mode === "run"
			? await workflow.run(
					{ value: 1 },
					{ executionId: "cross-process-source", checkpointInterval: 1 },
				)
			: await workflow.timeTravel({
					executionId: "cross-process-source",
					stepId: "b",
				});
	appendFileSync(
		executionsPath,
		`${JSON.stringify({ mode, executionId: result.executionId, status: result.status, result: result.result })}\n`,
		"utf8",
	);
} finally {
	await storage.close();
	await observability.shutdown();
}
