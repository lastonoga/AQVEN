import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { withScope } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import type { Embedder, EmbeddingVectorCache } from "@aqven/matching";
import { defineWorkflow } from "@aqven/patterns";
import type {
	WorkflowResources,
	WorkflowStabilityConfig,
} from "@aqven/patterns";
import { MockLanguageModelV3 } from "ai/test";
import { createDbEmbeddingCache } from "./embedding-cache";
import { type ProbeDefinition, createProbeRuntime } from "./runtime";

function tempProject(): { dir: string; dbUrl: string; probesDir: string } {
	const dir = mkdtempSync(path.join(tmpdir(), "runtime-workflow-cache-"));
	return {
		dir,
		dbUrl: `file:${path.join(dir, "runtime.db")}`,
		probesDir: path.join(dir, "probes"),
	};
}

function writeProjectConfig(dir: string): void {
	writeFileSync(
		path.join(dir, "aqven.config.ts"),
		`export const embedder = Object.assign(
  async (texts: string[]) => texts.map(() => [1]),
  { model: "project-embedder" },
);
export default { resources: { embedder } };
`,
	);
}

async function projectEmbedder(dir: string): Promise<Embedder> {
	const module = (await import(
		pathToFileURL(path.join(dir, "aqven.config.ts")).href
	)) as { embedder: Embedder };
	return module.embedder;
}

function capturingProbe(
	capture: (stability: WorkflowStabilityConfig | undefined) => void,
): ProbeDefinition {
	return {
		id: "test.workflow-cache",
		version: 1,
		workflow: defineWorkflow({
			inferences: {},
			build: (_deps: Record<string, never>, { chain, stability }) => {
				capture(stability);
				return chain.andThen({
					id: "capture-complete",
					execute: async () => ({ ok: true }),
				});
			},
		}),
	};
}

async function captureEffectiveStability(options: {
	dbUrl: string;
	probesDir: string;
	resources?: WorkflowResources;
	verify: (stability: WorkflowStabilityConfig | undefined) => Promise<void>;
}): Promise<void> {
	const { verify, ...runtimeOptions } = options;
	const runtime = await createProbeRuntime(runtimeOptions);
	let captured: WorkflowStabilityConfig | undefined;
	try {
		const summary = await runtime.runProbe(
			capturingProbe((value) => {
				captured = value;
			}),
			{
				datasetRef: "cache-wiring",
				input: {},
				kind: "smoke",
			},
		);
		assert.equal(summary.status, "done", summary.error);
		await verify(captured);
	} finally {
		await runtime.close();
		rmSync(path.resolve(".aqven", "runs", "test.workflow-cache"), {
			recursive: true,
			force: true,
		});
	}
}

async function assertCacheIdentity(options: {
	dbUrl: string;
	cache: EmbeddingVectorCache;
	expected: Embedder;
	other: Embedder;
	text: string;
}): Promise<void> {
	await options.cache.store([{ text: options.text, vector: [1, 0] }]);
	const client = await createPlatformDb(options.dbUrl);
	try {
		const expectedCache = createDbEmbeddingCache(client, options.expected);
		const otherCache = createDbEmbeddingCache(client, options.other);
		assert.deepEqual(
			(await expectedCache.load([options.text])).get(options.text),
			[1, 0],
			"the effective embedder identity reads the persisted vector",
		);
		assert.equal(
			(await otherCache.load([options.text])).size,
			0,
			"the vector is not persisted under another embedder identity",
		);
	} finally {
		client.close();
	}
}

test("workflow stability creates a persistent cache for the effective project embedder", async () => {
	const project = tempProject();
	try {
		writeProjectConfig(project.dir);
		const configured = await projectEmbedder(project.dir);
		await captureEffectiveStability({
			...project,
			verify: async (stability) => {
				assert.equal(stability?.embedder, configured);
				assert.ok(stability?.cache, "the project embedder receives a DB cache");
				const other = Object.assign(
					async (texts: string[]) => texts.map(() => [0, 1]),
					{ model: "other-embedder" },
				);
				await assertCacheIdentity({
					dbUrl: project.dbUrl,
					cache: stability.cache,
					expected: configured,
					other,
					text: "project-cache-entry",
				});
			},
		});
	} finally {
		rmSync(project.dir, { recursive: true, force: true });
	}
});

test("workflow stability cache identity follows the override embedder, not the project embedder", async () => {
	const project = tempProject();
	try {
		writeProjectConfig(project.dir);
		const configured = await projectEmbedder(project.dir);
		const override = Object.assign(
			async (texts: string[]) => texts.map(() => [1]),
			{ model: "selftest-override-embedder" },
		);
		await captureEffectiveStability({
			...project,
			resources: { embedder: override },
			verify: async (stability) => {
				assert.equal(stability?.embedder, override);
				assert.ok(
					stability?.cache,
					"the override embedder receives a DB cache",
				);
				await assertCacheIdentity({
					dbUrl: project.dbUrl,
					cache: stability.cache,
					expected: override,
					other: configured,
					text: "override-cache-entry",
				});
			},
		});
	} finally {
		rmSync(project.dir, { recursive: true, force: true });
	}
});

test("an explicitly injected workflow cache is preserved instead of replaced by the DB cache", async () => {
	const project = tempProject();
	try {
		writeProjectConfig(project.dir);
		const embedder = Object.assign(
			async (texts: string[]) => texts.map(() => [1]),
			{ model: "injected-cache-embedder" },
		);
		const loads: string[][] = [];
		const cache: EmbeddingVectorCache = {
			load: async (texts) => {
				loads.push([...texts]);
				return new Map();
			},
			store: async () => {},
		};
		await captureEffectiveStability({
			...project,
			resources: { embedder, cache },
			verify: async (stability) => {
				assert.equal(stability?.embedder, embedder);
				assert.equal(
					stability?.cache,
					cache,
					"the exact test/selftest cache instance reaches the workflow",
				);
				await stability?.cache?.load(["sentinel"]);
				assert.deepEqual(loads, [["sentinel"]]);
			},
		});
	} finally {
		rmSync(project.dir, { recursive: true, force: true });
	}
});

const TEST_USAGE = {
	inputTokens: {
		total: 4,
		noCache: 4,
		cacheRead: undefined,
		cacheWrite: undefined,
	},
	outputTokens: { total: 2, text: 2, reasoning: undefined },
};

test("runtime.agent preserves AgentModelConfig[] fallback arrays and journals llm_fallback with stepRowId", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "runtime-fallback-"));
	const dbUrl = `file:${path.join(dir, "fallback.db")}`;
	const runtime = await createProbeRuntime({ dbUrl });
	try {
		const primaryModel = new MockLanguageModelV3({
			provider: "mock",
			modelId: "primary-model",
			doGenerate: async () => {
				throw Object.assign(new Error("primary failed"), { statusCode: 400 });
			},
		});
		const fallbackModel = new MockLanguageModelV3({
			provider: "mock",
			modelId: "fallback-model",
			doGenerate: async () => ({
				content: [{ type: "text" as const, text: "fallback-ok" }],
				finishReason: { unified: "stop" as const, raw: "stop" },
				usage: TEST_USAGE,
				warnings: [],
			}),
		});
		const llm = runtime.agent({
			name: "fallback-agent",
			instructions: "test",
			model: [
				{ id: "primary", model: primaryModel as never, maxRetries: 0 },
				{ id: "backup", model: fallbackModel as never, maxRetries: 0 },
			],
		});
		await runtime.journal.registerDefinition({
			hash: "fallback-hash",
			kind: "probe",
			id: "test.fallback",
			version: "1",
			content: {},
		});
		const runId = await runtime.journal.startRun({
			probeHash: "fallback-hash",
			probeId: "test.fallback",
			kind: "smoke",
			datasetRef: "inline",
			input: {},
			resolvedPolicy: {
				concurrency: "sequential",
				concurrencyLimit: 1,
				retry: "none",
				maxRetries: 0,
			},
		});
		const stepRowId = await runtime.journal.startStep({
			runId,
			stepId: "step-1",
			stepType: "agent",
		});
		const result = await withScope(
			{
				runId,
				stepRowId,
				stage: "step-1",
				journal: runtime.journal,
			},
			() => llm.generateText("hello"),
		);
		assert.equal(result.text, "fallback-ok");
		const client = await createPlatformDb(dbUrl);
		try {
			const events = await client.execute({
				sql: "SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'llm_fallback'",
				args: [runId],
			});
			assert.equal(events.rows.length, 1);
			const payload = JSON.parse(String(events.rows[0]?.payload_json)) as {
				stepRowId?: string | null;
				fromModel?: string;
				nextModel?: string | null;
			};
			assert.equal(payload.stepRowId, stepRowId);
			assert.equal(payload.fromModel, "primary-model");
			assert.equal(payload.nextModel, "fallback-model");
		} finally {
			client.close();
		}
	} finally {
		await runtime.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runtime.agent transport llm_retry journals stepRowId so cyclic steps do not collide", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "runtime-retry-"));
	const dbUrl = `file:${path.join(dir, "retry.db")}`;
	const runtime = await createProbeRuntime({ dbUrl });
	try {
		let callCount = 0;
		const flakyModel = new MockLanguageModelV3({
			provider: "mock",
			modelId: "flaky-model",
			doGenerate: async () => {
				callCount += 1;
				if (callCount === 1 || callCount === 3) {
					throw Object.assign(new Error("rate limited"), {
						statusCode: 429,
						responseHeaders: { "retry-after": "0.01" },
					});
				}
				return {
					content: [{ type: "text" as const, text: `ok-${callCount}` }],
					finishReason: { unified: "stop" as const, raw: "stop" },
					usage: TEST_USAGE,
					warnings: [],
				};
			},
		});
		const llm = runtime.agent({
			name: "cyclic-agent",
			instructions: "test",
			model: flakyModel as never,
			maxRetries: 1,
		});
		await runtime.journal.registerDefinition({
			hash: "retry-hash",
			kind: "probe",
			id: "test.retry",
			version: "1",
			content: {},
		});
		const runId = await runtime.journal.startRun({
			probeHash: "retry-hash",
			probeId: "test.retry",
			kind: "smoke",
			datasetRef: "inline",
			input: {},
			resolvedPolicy: {
				concurrency: "sequential",
				concurrencyLimit: 1,
				retry: "standard",
				maxRetries: 1,
			},
		});
		const row1 = await runtime.journal.startStep({
			runId,
			stepId: "critic",
			stepType: "agent",
		});
		const row2 = await runtime.journal.startStep({
			runId,
			stepId: "critic",
			stepType: "agent",
		});
		const res1 = await withScope(
			{ runId, stepRowId: row1, stage: "critic", journal: runtime.journal },
			() => llm.generateText("iter-1"),
		);
		const res2 = await withScope(
			{ runId, stepRowId: row2, stage: "critic", journal: runtime.journal },
			() => llm.generateText("iter-2"),
		);
		assert.equal(res1.text, "ok-2");
		assert.equal(res2.text, "ok-4");
		const client = await createPlatformDb(dbUrl);
		try {
			const events = await client.execute({
				sql: "SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'llm_retry' ORDER BY event_id",
				args: [runId],
			});
			assert.equal(events.rows.length, 2);
			const payloads = events.rows.map(
				(row) => JSON.parse(String(row.payload_json)) as { stepRowId?: string },
			);
			assert.deepEqual(
				payloads.map((p) => p.stepRowId),
				[row1, row2],
			);
		} finally {
			client.close();
		}
	} finally {
		await runtime.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
