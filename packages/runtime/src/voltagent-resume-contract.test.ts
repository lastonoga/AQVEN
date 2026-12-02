import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	AgentRegistry,
	InMemoryObservabilityAdapter,
	Memory,
	andThen,
	createVoltAgentObservability,
	createWorkflowChain,
} from "@voltagent/core";
import { LibSQLMemoryAdapter } from "@voltagent/libsql";
import { z } from "zod";

AgentRegistry.getInstance().setGlobalObservability(
	createVoltAgentObservability({
		storage: new InMemoryObservabilityAdapter({ cleanupIntervalMs: 0 }),
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never),
);

function tempDir(): string {
	return mkdtempSync(path.join(tmpdir(), "voltagent-resume-contract-"));
}

test("timeTravel A→B→C from B restores A without executing it", async () => {
	const calls: string[] = [];
	const memory = new Memory({
		storage: new LibSQLMemoryAdapter({
			url: `file:${path.join(tempDir(), "linear.db")}`,
		}),
	});
	const workflow = createWorkflowChain({
		id: "contract.linear",
		name: "Linear replay contract",
		input: z.object({ value: z.number() }),
		result: z.any(),
		memory,
	})
		.andThen({
			id: "a",
			execute: async ({ data }) => {
				calls.push("a");
				return { value: data.value + 1 };
			},
		})
		.andThen({
			id: "b",
			execute: async ({ data }) => {
				calls.push("b");
				return { value: data.value + 10 };
			},
		})
		.andThen({
			id: "c",
			execute: async ({ data }) => {
				calls.push("c");
				return { value: data.value + 100 };
			},
		})
		.toWorkflow();

	const original = await workflow.run(
		{ value: 1 },
		{ executionId: "linear-source", checkpointInterval: 1 },
	);
	assert.equal(original.status, "completed");
	assert.deepEqual(original.result, { value: 112 });

	const replay = await workflow.timeTravel({
		executionId: original.executionId,
		stepId: "b",
	});

	assert.equal(replay.status, "completed");
	assert.notEqual(replay.executionId, original.executionId);
	assert.deepEqual(replay.result, { value: 112 });
	assert.deepEqual(calls, ["a", "b", "c", "b", "c"]);
});

test("negative control: replaying a top-level foreach executes every item again", async () => {
	const calls: string[] = [];
	const workflow = createWorkflowChain({
		id: "contract.foreach",
		name: "Foreach replay contract",
		input: z.object({ items: z.array(z.string()) }),
		result: z.any(),
	})
		.andForEach({
			id: "items",
			items: async ({ data }) => data.items,
			step: andThen({
				id: "item",
				execute: async ({ data }: { data: string }) => {
					calls.push(data);
					return data.toUpperCase();
				},
			}),
		})
		.toWorkflow();

	const original = await workflow.run(
		{ items: ["a", "b", "c"] },
		{ executionId: "foreach-source", checkpointInterval: 1 },
	);
	assert.equal(original.status, "completed");
	const replay = await workflow.timeTravel({
		executionId: original.executionId,
		stepId: "items",
	});

	assert.equal(replay.status, "completed");
	assert.deepEqual(calls, ["a", "b", "c", "a", "b", "c"]);
});

test("negative control: replaying a top-level parallel step executes every branch again", async () => {
	const calls: string[] = [];
	const workflow = createWorkflowChain({
		id: "contract.parallel",
		name: "Parallel replay contract",
		input: z.object({ value: z.number() }),
		result: z.any(),
	})
		.andThen({
			id: "seed",
			execute: async ({ data }) => {
				calls.push("seed");
				return data;
			},
		})
		.andAll({
			id: "branches",
			steps: [
				andThen({
					id: "left",
					execute: async ({ data }) => {
						calls.push("left");
						return data.value + 1;
					},
				}),
				andThen({
					id: "right",
					execute: async ({ data }) => {
						calls.push("right");
						return data.value + 2;
					},
				}),
			],
		})
		.toWorkflow();

	const original = await workflow.run(
		{ value: 1 },
		{ executionId: "parallel-source", checkpointInterval: 1 },
	);
	assert.equal(original.status, "completed");
	const replay = await workflow.timeTravel({
		executionId: original.executionId,
		stepId: "branches",
	});

	assert.equal(replay.status, "completed");
	assert.deepEqual(calls.slice(0, 3), ["seed", "left", "right"]);
	assert.deepEqual(calls.slice(3).sort(), ["left", "right"]);
	assert.equal(calls.filter((call) => call === "seed").length, 1);
});

test("LibSQL replays a historical execution in a different process and exposes lineage only in metadata", async () => {
	const dir = tempDir();
	const dbUrl = `file:${path.join(dir, "cross-process.db")}`;
	const callsPath = path.join(dir, "calls.txt");
	const executionsPath = path.join(dir, "executions.jsonl");
	writeFileSync(callsPath, "", "utf8");
	writeFileSync(executionsPath, "", "utf8");
	const fixture = path.resolve(
		"packages/runtime/src/test-support/voltagent-replay-child.mjs",
	);
	const invoke = (mode: "run" | "replay") => {
		const child = spawnSync(
			process.execPath,
			[fixture, mode, dbUrl, callsPath, executionsPath],
			{ cwd: process.cwd(), encoding: "utf8", timeout: 20_000 },
		);
		assert.equal(
			child.status,
			0,
			`child ${mode} failed: ${child.error?.message ?? ""}\n${child.stdout}\n${child.stderr}`,
		);
	};

	invoke("run");
	invoke("replay");

	assert.deepEqual(readFileSync(callsPath, "utf8").trim().split("\n"), [
		"a",
		"b",
		"c",
		"b",
		"c",
	]);
	const executions = readFileSync(executionsPath, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { executionId: string; status: string });
	assert.equal(executions.length, 2);
	assert.equal(executions[0]?.executionId, "cross-process-source");
	assert.equal(executions[0]?.status, "completed");
	assert.equal(executions[1]?.status, "completed");
	assert.notEqual(executions[1]?.executionId, executions[0]?.executionId);

	const memory = new Memory({
		storage: new LibSQLMemoryAdapter({ url: dbUrl }),
	});
	const replayState = await memory.getWorkflowState(
		String(executions[1]?.executionId),
	);
	assert.equal(replayState?.replayedFromExecutionId, undefined);
	assert.equal(replayState?.replayFromStepId, undefined);
	assert.equal(
		replayState?.metadata?.replayedFromExecutionId,
		"cross-process-source",
	);
	assert.equal(replayState?.metadata?.replayFromStepId, "b");
});
