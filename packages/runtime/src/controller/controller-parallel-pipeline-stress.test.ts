/**
 * High-concurrency multi-process stress & crash-recovery test (`$0` LLM spend) for:
 *  1. Parallel multi-stage, multi-probe `definePipeline` (`andForEach` shard fan-out +
 *     sequential stage + parallel `.andAll` branches + terminal assembly = 6 LLM calls/item)
 *     executing 40 items concurrently alongside 4 parallel standalone `probe_run` jobs
 *     (250+ LLM calls & thousands of concurrent SQLite WAL writes across multiple Worker Pods,
 *     `PlatformMemoryAdapter`, `aqven controller`, and continuous API polling) -> 0 `SQLITE_BUSY`.
 *  2. Mid-campaign Worker Pod crash (both transient `SQLITE_BUSY: database is locked` throw and
 *     hard `SIGKILL`) during a 20-item multi-stage `pipeline_run` -> automatic `CrashLoopBackOff`
 *     recovery & in-place `resumePipelineRunId` completion without duplicate `pipeline_runs` or
 *     re-execution of completed upstream stage checkpoints.
 */
import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startApiServer } from "../api/server";
import {
	ensureControllerRunning,
	stopControllerIfRunning,
} from "./ensure-controller";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function scaffoldMultiStageWorkspace(prefix: string): {
	ws: string;
	probesDir: string;
	pipelinesDir: string;
	datasetsDir: string;
	dbUrl: string;
	stage1TracePath: string;
	busyOnceFlagPath: string;
	holdStage2FlagPath: string;
} {
	const here = path.dirname(fileURLToPath(import.meta.url));
	const builderPath = path.resolve(here, "../builder.ts");
	const checksPath = path.resolve(here, "../checks.ts");
	const metricsPath = path.resolve(here, "../metrics.ts");
	const pipelinePath = path.resolve(here, "../pipeline/index.ts");
	const patternsIndexPath = path.resolve(
		here,
		"../../../patterns/src/index.ts",
	);
	const zodIndexPath = path.resolve(
		here,
		"../../../../node_modules/zod/index.js",
	);

	const ws = mkdtempSync(path.join(tmpdir(), prefix));
	const probesDir = path.join(ws, "probes");
	const pipelinesDir = path.join(ws, "pipelines");
	const datasetsDir = path.join(ws, "datasets");
	const dbPath = path.join(ws, ".aqven", "platform.db");
	const dbUrl = `file:${dbPath}`;
	const stage1TracePath = path.join(ws, "stage1-completions.log");
	const busyOnceFlagPath = path.join(ws, "throw-sqlite-busy-once.flag");
	const holdStage2FlagPath = path.join(ws, "hold-stage2.flag");

	mkdirSync(path.join(probesDir, "extract"), { recursive: true });
	mkdirSync(path.join(probesDir, "refine"), { recursive: true });
	mkdirSync(path.join(probesDir, "classify"), { recursive: true });
	mkdirSync(path.join(probesDir, "audit"), { recursive: true });
	mkdirSync(path.join(pipelinesDir, "multi-stage"), { recursive: true });
	mkdirSync(datasetsDir, { recursive: true });

	writeFileSync(
		path.join(ws, "aqven.config.ts"),
		`
export default {
	defaultLimit: {
		strategy: "auto",
		initialCapacity: 12,
		maxCapacity: 24,
	},
};
`,
	);

	// Shared LanguageModelV3 helper imported by all 4 probes (zero external test-helper path dependencies)
	const sharedModelsPath = path.join(ws, "mock-models.ts");
	writeFileSync(
		sharedModelsPath,
		`
const USAGE = {
	inputTokens: { total: 16, noCache: 16, cacheRead: undefined, cacheWrite: undefined },
	outputTokens: { total: 10, text: 10, reasoning: undefined },
};

export function createJsonModel(modelId: string, respond: (promptText: string) => unknown) {
	return {
		specificationVersion: "v3" as const,
		provider: "stress-provider",
		modelId,
		supportedUrls: {},
		doGenerate: async (opts: { prompt?: unknown }) => {
			// 2-6ms jitter so hundreds of concurrent LLM calls overlap realistically in LlmBroker & SQLite
			await new Promise((r) => setTimeout(r, 2 + Math.floor(Math.random() * 5)));
			const text = JSON.stringify(respond(JSON.stringify(opts.prompt ?? "")));
			return {
				content: [{ type: "text" as const, text }],
				finishReason: { unified: "stop" as const, raw: "stop" },
				usage: USAGE,
				warnings: [],
			};
		},
		doStream: async () => {
			throw new Error("streaming not used in structured stress test");
		},
	};
}
`,
	);

	// Probe 1: `stress.extract` — `.andForEach` over 3 shards -> 3 LLM calls per item
	writeFileSync(
		path.join(probesDir, "extract", "probe.ts"),
		`
import { appendFileSync } from "node:fs";
import { defineAgent, defineInference, defineWorkflow, successfulOutputs } from ${JSON.stringify(patternsIndexPath)};
import { defineProbe } from ${JSON.stringify(builderPath)};
import { check } from ${JSON.stringify(checksPath)};
import { metric } from ${JSON.stringify(metricsPath)};
import { z } from ${JSON.stringify(zodIndexPath)};
import { createJsonModel } from ${JSON.stringify(sharedModelsPath)};

const stage1TracePath = ${JSON.stringify(stage1TracePath)};

const shardInputSchema = z.object({
	itemId: z.string(),
	shardId: z.string(),
	text: z.string(),
}).strict();

const shardOutputSchema = z.object({
	shardId: z.string(),
	facts: z.array(z.string()),
}).strict();

const extractResultSchema = z.object({
	itemId: z.string(),
	facts: z.array(z.string()),
}).strict();

const extractShard = defineInference({
	id: "extract-shard",
	input: shardInputSchema,
	output: shardOutputSchema,
	agent: defineAgent({
		name: "extract-agent",
		model: createJsonModel("stress-extract-v1", () => ({
			shardId: "s",
			facts: ["fact-a", "fact-b"],
		})),
		instructions: "Extract structured facts.",
	}),
	prompt: (inp) => \`Extract facts for \${inp.itemId} \${inp.shardId}: \${inp.text}\`,
});

const workflow = defineWorkflow({
	id: "stress.extract",
	name: "Stress Extract Probe",
	input: z.object({ itemId: z.string(), shards: z.array(z.string()) }).strict(),
	result: extractResultSchema,
	inferences: { extractShard },
	build(deps, { chain }) {
		return chain
			.andForEach({
				id: "extract-shards",
				pattern: "batch",
				items: ({ data }) => data.shards.map((text, idx) => ({
					itemId: data.itemId,
					shardId: \`shard-\${idx}\`,
					text,
				})),
				itemKey: (s) => s.shardId,
				containment: "collect",
				step: {
					id: "run-shard",
					execute: async ({ data }) => deps.extractShard.run(data),
				},
			})
			.andThen({
				id: "merge-shards",
				execute: async ({ data, getInitData }) => {
					const init = getInitData() as { itemId: string };
					const outs = successfulOutputs(data);
					appendFileSync(stage1TracePath, \`STAGE1_DONE:\${init.itemId}\\n\`);
					return {
						itemId: init.itemId,
						facts: outs.flatMap((o) => o.facts).map((f, i) => \`\${init.itemId}-\${f}-\${i}\`),
					};
				},
			});
	},
});

export const probe = defineProbe({
	id: "stress.extract",
	version: 1,
	prepareInput: async ({ datasetPath }) => {
		return { itemId: datasetPath, shards: ["alpha", "beta", "gamma"] };
	},
	workflow,
	evaluate: {
		checks: [check.attempts({ maxFailed: 0, maxRunaway: 0 })],
		metrics: [
			metric.scalar({
				name: "facts-count",
				primary: true,
				value: ({ result }) => result.facts.length,
			}),
		],
	},
});
`,
	);

	// Probe 2: `stress.refine` — 1 LLM call + optional crash/hold hooks for crash-recovery testing
	writeFileSync(
		path.join(probesDir, "refine", "probe.ts"),
		`
import { appendFileSync, existsSync, unlinkSync } from "node:fs";
import { defineAgent, defineInference, defineWorkflow } from ${JSON.stringify(patternsIndexPath)};
import { defineProbe } from ${JSON.stringify(builderPath)};
import { check } from ${JSON.stringify(checksPath)};
import { z } from ${JSON.stringify(zodIndexPath)};
import { createJsonModel } from ${JSON.stringify(sharedModelsPath)};

const busyOnceFlagPath = ${JSON.stringify(busyOnceFlagPath)};
const holdStage2FlagPath = ${JSON.stringify(holdStage2FlagPath)};

const inputSchema = z.object({
	itemId: z.string(),
	facts: z.array(z.string()),
}).strict();

const outputSchema = z.object({
	itemId: z.string(),
	canonicalCount: z.number(),
	summary: z.string(),
}).strict();

const refineFacts = defineInference({
	id: "refine-facts",
	input: inputSchema,
	output: outputSchema,
	agent: defineAgent({
		name: "refine-agent",
		model: createJsonModel("stress-refine-v1", () => ({
			itemId: "ok",
			canonicalCount: 4,
			summary: "refined",
		})),
		instructions: "Refine extracted facts.",
	}),
	prompt: (inp) => \`Refine \${inp.itemId}: \${inp.facts.length}\`,
});

const workflow = defineWorkflow({
	id: "stress.refine",
	name: "Stress Refine Probe",
	input: inputSchema,
	result: outputSchema,
	inferences: { refineFacts },
	build(deps, { chain }) {
		return chain
			.andThen({
				id: "fault-injection-gate",
				execute: async ({ data }) => {
					if (existsSync(busyOnceFlagPath)) {
						try {
							unlinkSync(busyOnceFlagPath);
						} catch {}
						// Simulate an uncaught async SQLite driver exception escaping to worker/entry.ts
						setImmediate(() => {
							throw new Error("SQLITE_BUSY: database is locked");
						});
						await new Promise((r) => setTimeout(r, 5_000));
					}
					if (existsSync(holdStage2FlagPath)) {
						appendFileSync(${JSON.stringify(stage1TracePath)}, \`STAGE2_HOLD:\${data.itemId}\\n\`);
					}
					while (existsSync(holdStage2FlagPath)) {
						await new Promise((r) => setTimeout(r, 30));
					}
					return data;
				},
			})
			.andAgent({
				id: "refine-facts",
				inference: deps.refineFacts,
			})
			.andThen({
				id: "stamp-item-id",
				execute: async ({ data, getInitData }) => {
					const init = getInitData() as { itemId: string; facts: string[] };
					return {
						itemId: init.itemId,
						canonicalCount: init.facts.length,
						summary: data.summary,
					};
				},
			});
	},
});

export const probe = defineProbe({
	id: "stress.refine",
	version: 1,
	workflow,
	evaluate: {
		checks: [check.attempts({ maxFailed: 0, maxRunaway: 0 })],
	},
});
`,
	);

	// Probe 3: `stress.classify` — parallel branch A (1 LLM call)
	writeFileSync(
		path.join(probesDir, "classify", "probe.ts"),
		`
import { defineAgent, defineInference, defineWorkflow } from ${JSON.stringify(patternsIndexPath)};
import { defineProbe } from ${JSON.stringify(builderPath)};
import { check } from ${JSON.stringify(checksPath)};
import { z } from ${JSON.stringify(zodIndexPath)};
import { createJsonModel } from ${JSON.stringify(sharedModelsPath)};

const inSchema = z.object({ itemId: z.string(), canonicalCount: z.number(), summary: z.string() }).strict();
const outSchema = z.object({ tier: z.string() }).strict();

const classifyItem = defineInference({
	id: "classify-item",
	input: inSchema,
	output: outSchema,
	agent: defineAgent({
		name: "classify-agent",
		model: createJsonModel("stress-classify-v1", () => ({ tier: "gold" })),
		instructions: "Classify tier.",
	}),
	prompt: (inp) => \`Classify \${inp.itemId} (\${inp.canonicalCount})\`,
});

export const probe = defineProbe({
	id: "stress.classify",
	version: 1,
	workflow: defineWorkflow({
		id: "stress.classify",
		name: "Stress Classify Probe",
		input: inSchema,
		result: outSchema,
		inferences: { classifyItem },
		build: (deps, { chain }) =>
			chain.andAgent({
				id: "classify-item",
				inference: deps.classifyItem,
			}),
	}),
	evaluate: { checks: [check.attempts({ maxFailed: 0, maxRunaway: 0 })] },
});
`,
	);

	// Probe 4: `stress.audit` — parallel branch B (1 LLM call)
	writeFileSync(
		path.join(probesDir, "audit", "probe.ts"),
		`
import { defineAgent, defineInference, defineWorkflow } from ${JSON.stringify(patternsIndexPath)};
import { defineProbe } from ${JSON.stringify(builderPath)};
import { check } from ${JSON.stringify(checksPath)};
import { z } from ${JSON.stringify(zodIndexPath)};
import { createJsonModel } from ${JSON.stringify(sharedModelsPath)};

const inSchema = z.object({ itemId: z.string(), canonicalCount: z.number(), summary: z.string() }).strict();
const outSchema = z.object({ passedAudit: z.boolean() }).strict();

const auditItem = defineInference({
	id: "audit-item",
	input: inSchema,
	output: outSchema,
	agent: defineAgent({
		name: "audit-agent",
		model: createJsonModel("stress-audit-v1", () => ({ passedAudit: true })),
		instructions: "Audit item.",
	}),
	prompt: (inp) => \`Audit \${inp.itemId}\`,
});

export const probe = defineProbe({
	id: "stress.audit",
	version: 1,
	workflow: defineWorkflow({
		id: "stress.audit",
		name: "Stress Audit Probe",
		input: inSchema,
		result: outSchema,
		inferences: { auditItem },
		build: (deps, { chain }) =>
			chain.andAgent({
				id: "audit-item",
				inference: deps.auditItem,
			}),
	}),
	evaluate: { checks: [check.attempts({ maxFailed: 0, maxRunaway: 0 })] },
});
`,
	);

	// 4-stage multi-probe Pipeline (`stress.pipeline`)
	writeFileSync(
		path.join(pipelinesDir, "multi-stage", "pipeline.ts"),
		`
import { readFile } from "node:fs/promises";
import { check } from ${JSON.stringify(checksPath)};
import { metric } from ${JSON.stringify(metricsPath)};
import { definePipeline } from ${JSON.stringify(pipelinePath)};
import { z } from ${JSON.stringify(zodIndexPath)};
import { probe as extractProbe } from "../../probes/extract/probe";
import { probe as refineProbe } from "../../probes/refine/probe";
import { probe as classifyProbe } from "../../probes/classify/probe";
import { probe as auditProbe } from "../../probes/audit/probe";

export const pipeline = definePipeline({
	id: "stress.pipeline",
	name: "High-Concurrency Multi-Stage Stress Pipeline",
	version: 1,
	execution: { mode: "settle", onCheckFail: "block" },
	result: z.object({
		itemId: z.string(),
		canonicalCount: z.number(),
		tier: z.string(),
		passedAudit: z.boolean(),
	}).strict(),
	prepareItems: async ({ datasetPath, limit, only }) => {
		const raw = JSON.parse(await readFile(datasetPath, "utf8")) as Array<{ id: string }>;
		const filtered = only ? raw.filter((x) => only.includes(x.id)) : raw;
		const sliced = limit !== undefined ? filtered.slice(0, limit) : filtered;
		return sliced.map((entry) => ({
			key: entry.id,
			label: \`Item \${entry.id}\`,
			input: { itemId: entry.id, shards: ["s1", "s2", "s3"] },
		}));
	},
	build: ({ chain }) =>
		chain
			.andProbe(extractProbe)
			.andProbe(refineProbe)
			.andAll({
				id: "parallel-enrich",
				branches: {
					classification: (b) => b.andProbe(classifyProbe),
					audit: (b) => b.andProbe(auditProbe),
				},
			})
			.andThen({
				id: "assemble",
				execute: async ({ steps }) => ({
					itemId: steps["stress.refine"].itemId,
					canonicalCount: steps["stress.refine"].canonicalCount,
					tier: steps["parallel-enrich"].classification.tier,
					passedAudit: steps["parallel-enrich"].audit.passedAudit,
				}),
			}),
	evaluate: {
		checks: [check.attempts({ maxFailed: 0, maxRunaway: 0 })],
		metrics: [
			metric.scalar({
				name: "canonical-facts",
				primary: true,
				value: ({ result }) => result.canonicalCount,
			}),
		],
	},
});
`,
	);

	return {
		ws,
		probesDir,
		pipelinesDir,
		datasetsDir,
		dbUrl,
		stage1TracePath,
		busyOnceFlagPath,
		holdStage2FlagPath,
	};
}

test("parallel multi-stage multi-probe pipeline + concurrent jobs stress: 40 pipeline items (240 LLM calls) + 4 concurrent probe jobs + continuous API polling complete with 0 SQLITE_BUSY errors", async () => {
	const { ws, probesDir, pipelinesDir, datasetsDir, dbUrl } =
		scaffoldMultiStageWorkspace("aqv-parallel-stress-");

	const datasetPath = path.join(datasetsDir, "items-40.json");
	writeFileSync(
		datasetPath,
		JSON.stringify(
			Array.from({ length: 40 }, (_, i) => ({
				id: `item-${String(i + 1).padStart(3, "0")}`,
			})),
		),
	);

	const api = await startApiServer({
		port: 0,
		probeDir: probesDir,
		dbUrl,
		cwd: ws,
		enableController: true,
	});
	const baseUrl = `http://127.0.0.1:${api.port}`;

	let stopPolling = false;
	const apiErrors: string[] = [];
	const pollLoop = (async () => {
		let tick = 0;
		while (!stopPolling) {
			tick += 1;
			try {
				const reqs = [
					fetch(`${baseUrl}/api/pulse`),
					fetch(`${baseUrl}/api/controller/jobs`),
					fetch(`${baseUrl}/api/pipeline-runs`),
					...(tick % 4 === 0 ? [fetch(`${baseUrl}/api/control/runs`)] : []),
				];
				const responses = await Promise.all(reqs);
				for (const r of responses) {
					if (r.status >= 500) {
						apiErrors.push(`HTTP ${r.status}: ${await r.text()}`);
					}
				}
			} catch (err) {
				if (!stopPolling) {
					apiErrors.push(err instanceof Error ? err.message : String(err));
				}
			}
			await sleep(40);
		}
	})();

	const ctl = await ensureControllerRunning({
		workspaceRoot: ws,
		dbUrl,
		probesDir,
	});

	try {
		// Launch 1 large 40-item 4-stage multi-probe pipeline job + 4 concurrent standalone probe jobs simultaneously
		const [pipelineJob, ...probeJobs] = await Promise.all([
			ctl.submitJob({
				kind: "pipeline_run",
				pipelineId: "stress.pipeline",
				datasetRef: datasetPath,
				runKind: "full",
				force: true,
				probesDir,
				pipelinesDir,
			}),
			...Array.from({ length: 4 }, (_, idx) =>
				ctl.submitJob({
					kind: "probe_run",
					probeId: "stress.extract",
					datasetRef: `standalone-${idx + 1}`,
					runKind: "smoke",
					probesDir,
				}),
			),
		]);

		const allJobIds = [pipelineJob.jobId, ...probeJobs.map((j) => j.jobId)];
		let settledJobs: Array<{
			jobId: string;
			phase: string;
			error: string | null;
			pipelineRunId: string | null;
			crashCount: number;
		}> = [];

		const deadline = Date.now() + 90_000;
		while (Date.now() < deadline) {
			const list = await ctl.listJobs();
			const tracked = list.filter((j) => allJobIds.includes(j.jobId));
			if (
				tracked.length === allJobIds.length &&
				tracked.every((j) =>
					["succeeded", "failed", "cancelled"].includes(j.phase),
				)
			) {
				settledJobs = tracked;
				break;
			}
			await sleep(100);
		}

		assert.equal(
			settledJobs.length,
			allJobIds.length,
			"All 5 parallel jobs must reach a terminal phase within deadline",
		);
		for (const j of settledJobs) {
			assert.equal(
				j.phase,
				"succeeded",
				`Job ${j.jobId} failed unexpectedly: ${j.error ?? "unknown"}`,
			);
			assert.equal(j.crashCount, 0, `Job ${j.jobId} should have 0 crashes`);
		}
		assert.deepEqual(
			apiErrors,
			[],
			"Concurrent API readers must see 0 HTTP 500 / SQLITE_BUSY errors",
		);

		const settledPipelineJob = settledJobs.find(
			(j) => j.jobId === pipelineJob.jobId,
		);
		assert.ok(settledPipelineJob?.pipelineRunId);
		const prDetail = (await fetch(
			`${baseUrl}/api/pipeline-runs/${settledPipelineJob.pipelineRunId}`,
		).then((r) => r.json())) as {
			status: string;
			itemsTotal: number;
			counts: { done: number; error: number; aborted: number };
			stages: Array<{
				stageId: string;
				counts: { done: number; error: number };
			}>;
		};
		assert.equal(prDetail.status, "done");
		assert.equal(prDetail.itemsTotal, 40);
		assert.equal(prDetail.counts.done, 40);
		assert.equal(prDetail.counts.error, 0);
		assert.equal(prDetail.counts.aborted, 0);
		for (const stage of prDetail.stages) {
			assert.equal(
				stage.counts.done,
				40,
				`Stage ${stage.stageId} must complete all 40 items`,
			);
			assert.equal(stage.counts.error, 0);
		}

		// Verify LlmBroker reclaimed all worker leases cleanly (allow brief OS teardown for settled child exit event)
		type HealthSnap = {
			activeWorkers: number;
			activeJobs: number;
			llmRoutes: Array<{ inFlight: number }>;
		};
		let health = (await fetch(`${baseUrl}/api/controller/health`).then((r) =>
			r.json(),
		)) as HealthSnap;
		const drainDeadline = Date.now() + 3_000;
		while (health.activeWorkers > 0 && Date.now() < drainDeadline) {
			await new Promise((r) => setTimeout(r, 25));
			health = (await fetch(`${baseUrl}/api/controller/health`).then((r) =>
				r.json(),
			)) as HealthSnap;
		}
		assert.equal(health.activeWorkers, 0);
		assert.equal(health.activeJobs, 0);
		for (const route of health.llmRoutes) {
			assert.equal(route.inFlight, 0);
		}
	} finally {
		stopPolling = true;
		await pollLoop.catch(() => {});
		ctl.close();
		await api.close();
		await stopControllerIfRunning({ workspaceRoot: ws, dbUrl }).catch(() => {});
		rmSync(ws, { recursive: true, force: true });
	}
});

test("mid-campaign SQLITE_BUSY & SIGKILL worker crash on multi-stage pipeline_run automatically enters CrashLoopBackOff and resumes in place without duplicate campaigns or lost Stage-1 checkpoints", async () => {
	const {
		ws,
		probesDir,
		pipelinesDir,
		datasetsDir,
		dbUrl,
		stage1TracePath,
		busyOnceFlagPath,
		holdStage2FlagPath,
	} = scaffoldMultiStageWorkspace("aqv-pipeline-crash-resume-");

	const datasetPath = path.join(datasetsDir, "items-16.json");
	writeFileSync(
		datasetPath,
		JSON.stringify(
			Array.from({ length: 16 }, (_, i) => ({
				id: `item-${String(i + 1).padStart(3, "0")}`,
			})),
		),
	);
	// Arm both faults:
	// Fault #1: injected unhandled `SQLITE_BUSY: database is locked` error inside Worker Pod #1
	// Fault #2: hold Stage 2 so we can deliver `SIGKILL` (`kill -9`) to Worker Pod #2 after Stage-1 checkpoints persist
	writeFileSync(busyOnceFlagPath, "1");
	writeFileSync(holdStage2FlagPath, "HOLD");
	appendFileSync(stage1TracePath, "");

	const api = await startApiServer({
		port: 0,
		probeDir: probesDir,
		dbUrl,
		cwd: ws,
		enableController: true,
	});
	const baseUrl = `http://127.0.0.1:${api.port}`;
	const ctl = await ensureControllerRunning({
		workspaceRoot: ws,
		dbUrl,
		probesDir,
	});

	try {
		const submitted = await ctl.submitJob({
			kind: "pipeline_run",
			pipelineId: "stress.pipeline",
			datasetRef: datasetPath,
			runKind: "full",
			force: true,
			probesDir,
			pipelinesDir,
		});

		// Wait for Fault #1 (`SQLITE_BUSY`) to trigger CrashLoopBackOff (`crashCount >= 1`), respawn Worker #2,
		// and have all 16 items enter Stage 2 (proving all 16 Stage-1 checkpoints are durably committed)!
		let worker2Pid: number | null = null;
		const waitStage1Deadline = Date.now() + 45_000;
		while (Date.now() < waitStage1Deadline) {
			const traceLines = readFileSync(stage1TracePath, "utf8").split("\n");
			const stage2Held = traceLines.filter((l) => l.startsWith("STAGE2_HOLD:"));
			const jobs = await ctl.listJobs();
			const cur = jobs.find((j) => j.jobId === submitted.jobId);
			if (
				cur &&
				cur.crashCount >= 1 &&
				cur.phase === "running" &&
				cur.workerPid &&
				new Set(stage2Held).size >= 16
			) {
				worker2Pid = cur.workerPid;
				break;
			}
			await sleep(80);
		}
		assert.ok(
			worker2Pid,
			"Expected controller to auto-recover from SQLITE_BUSY into Worker #2 and checkpoint Stage 1 across all 16 items",
		);

		const stage1CountBeforeSigkill = readFileSync(stage1TracePath, "utf8")
			.split("\n")
			.filter((l) => l.startsWith("STAGE1_DONE:")).length;
		assert.ok(stage1CountBeforeSigkill >= 16);

		// Deliver Fault #2: hard SIGKILL to Worker #2 while all 16 items hold at Stage 2, then release hold
		process.kill(worker2Pid, "SIGKILL");
		if (existsSync(holdStage2FlagPath)) {
			unlinkSync(holdStage2FlagPath);
		}

		// Wait for Worker #3 to auto-spawn via CrashLoopBackOff (`crashCount >= 2`) and finish all 16 items in place!
		let finalJob:
			| {
					phase: string;
					crashCount: number;
					pipelineRunId: string | null;
					error: string | null;
			  }
			| undefined;
		const finishDeadline = Date.now() + 60_000;
		while (Date.now() < finishDeadline) {
			const jobs = await ctl.listJobs();
			const cur = jobs.find((j) => j.jobId === submitted.jobId);
			if (cur && ["succeeded", "failed", "cancelled"].includes(cur.phase)) {
				finalJob = cur;
				break;
			}
			await sleep(100);
		}

		assert.ok(finalJob, "Job must settle after SIGKILL auto-resume");
		assert.equal(
			finalJob.phase,
			"succeeded",
			`Expected auto-resumed pipeline_run to succeed, got ${finalJob.phase}: ${finalJob.error ?? ""}`,
		);
		assert.ok(
			finalJob.crashCount >= 2,
			`Expected crashCount >= 2 (SQLITE_BUSY + SIGKILL), got ${finalJob.crashCount}`,
		);
		assert.ok(finalJob.pipelineRunId);

		// Verify NO duplicate pipeline_runs were created and all 16/16 items completed `done`!
		const campaigns = (await fetch(`${baseUrl}/api/pipeline-runs`).then((r) =>
			r.json(),
		)) as Array<{ id: string; status: string }>;
		assert.equal(
			campaigns.length,
			1,
			"Crash-resume must resume the existing pipeline_run_id in place without creating duplicate campaigns",
		);
		assert.equal(campaigns[0]?.id, finalJob.pipelineRunId);

		const prDetail = (await fetch(
			`${baseUrl}/api/pipeline-runs/${finalJob.pipelineRunId}`,
		).then((r) => r.json())) as {
			status: string;
			counts: { done: number; error: number; aborted: number };
		};
		assert.equal(prDetail.status, "done");
		assert.equal(prDetail.counts.done, 16);
		assert.equal(prDetail.counts.error, 0);
		assert.equal(prDetail.counts.aborted, 0);

		// Verify Worker #3 hydrated Stage 1 from journal checkpoints for all 16 items (0 Stage-1 re-executions after SIGKILL!)
		const stage1After = readFileSync(stage1TracePath, "utf8")
			.split("\n")
			.filter((l) => l.startsWith("STAGE1_DONE:"));
		assert.equal(
			stage1After.length,
			stage1CountBeforeSigkill,
			`Expected 0 Stage-1 re-executions after SIGKILL (all 16 items hydrated from checkpoints at $0), got ${stage1After.length - stage1CountBeforeSigkill} extra`,
		);
	} finally {
		ctl.close();
		await api.close();
		await stopControllerIfRunning({ workspaceRoot: ws, dbUrl }).catch(() => {});
		rmSync(ws, { recursive: true, force: true });
	}
});
