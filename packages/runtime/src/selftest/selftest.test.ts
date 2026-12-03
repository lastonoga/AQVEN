import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import {
	type InferenceSpec,
	allowedField,
	definePrompt,
	defineWorkflow,
	promptedEnum,
} from "@aqven/patterns";
import {
	AgentRegistry,
	InMemoryObservabilityAdapter,
	createVoltAgentObservability,
} from "@voltagent/core";
import { z } from "zod";
import { defineProbe } from "../builder";
import {
	evaluateProbe,
	exactCoverCheck,
	fail,
	pass,
	skip,
} from "../components";
import type { EmbeddingAdapterLike } from "../config";
import { createProbeRuntime } from "../runtime";
import { checkResultMatchesSchema, runProbeSelfTest } from "./selftest";

AgentRegistry.getInstance().setGlobalObservability(
	createVoltAgentObservability({
		storage: new InMemoryObservabilityAdapter({ cleanupIntervalMs: 0 }),
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never),
);

const testAgent = {
	name: "selftest-worker",
	model: "mock/model-v1",
	instructions: "Label each input item deterministically.",
};

const dispositionEnum = promptedEnum("disposition", [
	{ value: "keep", description: "Retain the item" },
	{ value: "drop", description: "Discard the item" },
]);

const itemInputSchema = z.object({
	items: z.array(
		z.object({
			id: z.string(),
			label: z.string(),
		}),
	),
});

const itemOutputSchema = z
	.object({
		decisions: z.array(
			z
				.object({
					id: z.string(),
					disposition: dispositionEnum.schema,
				})
				.strict(),
		),
	})
	.strict();

const itemOutputWithAllowedSchema = z
	.object({
		decisions: z.array(
			z
				.object({
					id: allowedField("itemId"),
					disposition: dispositionEnum.schema,
				})
				.strict(),
		),
	})
	.strict();

function makeHealthySelftestProbe(overrides?: {
	prompt?: unknown;
	promptOverride?: string;
	allowedSets?: Record<
		string,
		(i: { items: Array<{ id: string }> }) => string[]
	>;
	resultSchema?: z.ZodTypeAny;
	collectFn?: (output: unknown) => unknown;
}) {
	type ItemInput = z.infer<typeof itemInputSchema>;
	type ItemOutput = z.infer<typeof itemOutputSchema>;
	const classifySpec: InferenceSpec<ItemInput, ItemOutput> = {
		agent: testAgent,
		input: itemInputSchema,
		prompt: (overrides?.prompt ??
			definePrompt({
				template: "Classify these items: {{items}}",
				vars: {
					items: (i: ItemInput) => i.items,
				},
			})) as InferenceSpec<ItemInput, ItemOutput>["prompt"],
		...(overrides?.allowedSets ? { allowedSets: overrides.allowedSets } : {}),
		output: (overrides?.allowedSets
			? itemOutputWithAllowedSchema
			: itemOutputSchema) as InferenceSpec<ItemInput, ItemOutput>["output"],
	};

	const wf = defineWorkflow({
		id: "test.selftest",
		input: itemInputSchema,
		result: overrides?.resultSchema ?? itemOutputSchema,
		inferences: { classify: classifySpec },
		build(deps, { chain }) {
			return chain.andThen({
				id: "classify-batch",
				execute: async ({ data }) => {
					const out = await deps.classify.run(
						data,
						overrides?.promptOverride
							? { promptOverride: overrides.promptOverride }
							: undefined,
					);
					return overrides?.collectFn ? overrides.collectFn(out) : out;
				},
			});
		},
	});

	return defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async (ref) => ({
			items: [
				{ id: "item-1", label: `First record from ${ref.datasetPath}` },
				{ id: "item-2", label: "Second record entry" },
			].slice(0, ref.limit ?? 2),
		}),
		evaluate: {
			checks: [
				{
					name: "has-decisions",
					run: ({ result }) =>
						Array.isArray((result as { decisions?: unknown[] }).decisions)
							? pass("decisions present")
							: fail("missing decisions"),
				},
			],
		},
	});
}

test("selftest passes on healthy modern probe with promptedEnum and workflow.result", async () => {
	const probe = makeHealthySelftestProbe({
		allowedSets: {
			itemId: (i) => i.items.map((x) => x.id),
		},
	});
	assert.equal(probe.id, "test.selftest");
	const report = await runProbeSelfTest(probe, {
		datasetRef: "dataset.json",
		limit: 2,
	});
	assert.equal(report.passed, true, JSON.stringify(report.issues));
	assert.deepEqual(report.issues, []);
});

test("selftest catches no-unresolved-placeholders when prompt leaves {{var}} unexpanded", async () => {
	const probe = makeHealthySelftestProbe({
		prompt: (i: { items: Array<{ id: string; label: string }> }) =>
			`Process {{unresolvedVar}} for ${JSON.stringify(i.items)}`,
	});
	const report = await runProbeSelfTest(probe, {
		datasetRef: "dataset.json",
		limit: 1,
	});
	assert.equal(report.passed, false);
	assert.ok(
		report.issues.some((i) => i.check === "no-unresolved-placeholders"),
		JSON.stringify(report.issues),
	);
});

test("selftest catches prompted-enums-delivered when promptOverride strips enum section", async () => {
	// Prompt override still runs promptedEnum auto-append unless messages replaces it;
	// verify via messages option or check when an inference uses messages without enum text.
	const wf = defineWorkflow({
		id: "test.selftest.enum-stripped",
		input: itemInputSchema,
		result: itemOutputSchema,
		inferences: {
			classify: {
				agent: testAgent,
				input: itemInputSchema,
				prompt: definePrompt({
					template: "Classify: {{items}}",
					vars: { items: (i: { items: unknown[] }) => i.items },
				}),
				output: itemOutputSchema,
			},
		},
		build(deps, { chain }) {
			return chain.andThen({
				id: "classify-batch",
				execute: async ({ data }) =>
					deps.classify.run(data, {
						messages: [
							{
								id: "raw",
								role: "user",
								parts: [{ type: "text", text: JSON.stringify(data.items) }],
							},
						],
					}),
			});
		},
	});
	const probe = defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async () => ({
			items: [{ id: "1", label: "Sample item label" }],
		}),
		evaluate: { checks: [{ name: "ok", run: () => true }] },
	});
	const report = await runProbeSelfTest(probe, {
		datasetRef: "d.json",
		limit: 1,
	});
	assert.equal(report.passed, false);
	assert.ok(
		report.issues.some((i) => i.check === "prompted-enums-delivered"),
		JSON.stringify(report.issues),
	);
});

test("selftest catches allowed-sets-healthy when allowed_sets event has empty or duplicate values", async () => {
	const wf = defineWorkflow({
		id: "test.selftest.bad-allowed-sets",
		input: itemInputSchema,
		result: itemOutputSchema,
		inferences: {
			classify: {
				agent: testAgent,
				input: itemInputSchema,
				prompt: definePrompt({
					template: "Classify: {{items}}",
					vars: { items: (i: { items: unknown[] }) => i.items },
				}),
				output: itemOutputSchema,
			},
		},
		build(deps, { chain }) {
			return chain.andThen({
				id: "classify-batch",
				execute: async ({ data, emit }) => {
					await emit("allowed_sets", {
						sets: { emptySet: [], dupSet: ["a", "a"] },
					});
					return deps.classify.run(data);
				},
			});
		},
	});
	const probe = defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async () => ({
			items: [{ id: "1", label: "Sample item label" }],
		}),
		evaluate: { checks: [{ name: "ok", run: () => true }] },
	});
	const report = await runProbeSelfTest(probe, {
		datasetRef: "dataset.json",
		limit: 1,
	});
	assert.equal(report.passed, false);
	const allowedIssues = report.issues.filter(
		(i) => i.check === "allowed-sets-healthy",
	);
	assert.equal(allowedIssues.length, 2, JSON.stringify(report.issues));
});

test("selftest catches result-matches-schema when output violates workflow.result", async () => {
	const probe = makeHealthySelftestProbe({
		resultSchema: z.object({ requiredField: z.string() }),
		collectFn: () => ({ wrongField: 123 }),
	});
	const report = await runProbeSelfTest(probe, {
		datasetRef: "dataset.json",
		limit: 1,
	});
	assert.equal(report.passed, false);
	assert.ok(
		report.issues.some((i) => i.check === "result-matches-schema"),
		JSON.stringify(report.issues),
	);
});

test("evaluateProbe supports pass, fail, skip, boolean, { passed }, and exactCoverCheck", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "eval-helpers-"));
	const client = await createPlatformDb(`file:${path.join(dir, "db.sqlite")}`);
	const journal = new Journal(client);
	await journal.registerDefinition({
		hash: "h1",
		kind: "probe",
		id: "p1",
		version: "1",
		content: {},
	});
	const runId = await journal.startRun({
		probeHash: "h1",
		probeId: "p1",
		kind: "smoke",
		datasetRef: "d.json",
		input: {},
		resolvedPolicy: { concurrency: "max", maxRetries: 0, retry: "none" },
	});

	const evaluate = evaluateProbe<{ universe: string[]; refs: string[] }>({
		checks: [
			{ name: "c-pass", run: () => pass("ok") },
			{ name: "c-fail-obj", run: () => fail({ bad: ["x"] }) },
			{ name: "c-fail-msg", run: () => fail("bad", { count: 2 }) },
			{ name: "c-skip", run: () => skip("not applicable") },
			{ name: "c-bool-true", run: () => true },
			{ name: "c-bool-false", run: () => false },
			{ name: "c-passed-obj", run: () => ({ passed: true, message: "fine" }) },
			exactCoverCheck({
				name: "c-cover",
				universe: ({ result }) => result.universe,
				refs: ({ result }) => result.refs,
			}),
		],
	});

	await evaluate({
		journal,
		runId,
		result: { universe: ["a", "b"], refs: ["a", "b"] },
	});

	const rows = await journal.listChecks(runId);
	const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
	assert.equal(byName["c-pass"]?.status, "passed");
	assert.equal(byName["c-fail-obj"]?.status, "failed");
	assert.equal(byName["c-fail-msg"]?.status, "failed");
	assert.equal(byName["c-skip"]?.status, "skipped");
	assert.equal(byName["c-bool-true"]?.status, "passed");
	assert.equal(byName["c-bool-false"]?.status, "failed");
	assert.equal(byName["c-passed-obj"]?.status, "passed");
	assert.equal(byName["c-cover"]?.status, "passed");

	journal.close();
});

test("defineProbe derives id from workflow.id, adapts golden.adapt, and runtime forwards config + EmbeddingAdapterLike", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "runtime-config-embedder-"));
	const probesDir = path.join(root, "probes");
	writeFileSync(
		path.join(root, "aqven.config.js"),
		`export default {
			config: { threshold: 0.75, extraKey: "ignored" },
			probes: { "cfg.probe": { threshold: 0.91 } },
		};`,
	);

	let seenConfig: Record<string, unknown> | undefined;
	let seenEmbedderModel: unknown;
	const adapter: EmbeddingAdapterLike = {
		embed: async (text) => [text.length, 1],
		embedBatch: async (texts) => texts.map((t) => [t.length, 1]),
		getDimensions: () => 2,
		getModelName: () => "adapter-model-v1",
	};

	const wf = defineWorkflow({
		id: "cfg.probe",
		input: z.object({ datasetPath: z.string() }),
		result: z.object({ threshold: z.number(), model: z.string() }),
		inferences: {},
		build(_deps, { chain, config, resources }) {
			seenConfig = config;
			seenEmbedderModel = (
				resources?.embedder as { model?: unknown } | undefined
			)?.model;
			return chain.andThen({
				id: "echo",
				execute: async () => ({
					threshold: Number(config?.threshold ?? 0),
					model: String(
						(resources?.embedder as { model?: unknown } | undefined)?.model ??
							"",
					),
				}),
			});
		},
	});
	(wf as { config?: z.ZodTypeAny }).config = z.object({
		threshold: z.number().default(0.5),
	});

	const probe = defineProbe({
		version: 1,
		workflow: wf,
		golden: {
			adapt: (p: { name?: string }, k) => ({ name: p.name ?? k }),
		},
		evaluate: { checks: [{ name: "ok", run: () => pass() }] },
	});
	assert.equal(probe.id, "cfg.probe");
	assert.equal(typeof probe.golden?.stabilityItemAdapter, "function");

	const runtime = await createProbeRuntime({
		dbUrl: `file:${path.join(root, "run.db")}`,
		probesDir,
		resources: { embedder: adapter },
	});
	const summary = await runtime.runProbe(probe, {
		datasetRef: "d.json",
		kind: "smoke",
	});
	await runtime.close();

	assert.equal(summary.status, "done", summary.error);
	assert.deepEqual(seenConfig, { threshold: 0.91 });
	assert.equal(seenEmbedderModel, "adapter-model-v1");
});

test("selftest catches allowed-sets-healthy when real allowedSets selector returns duplicates", async () => {
	const wf = defineWorkflow({
		id: "test.selftest.real-dup-allowed",
		input: itemInputSchema,
		result: itemOutputSchema,
		inferences: {
			classify: {
				agent: testAgent,
				input: itemInputSchema,
				prompt: definePrompt({
					template: "Classify: {{items}}",
					vars: { items: (i: { items: unknown[] }) => i.items },
				}),
				allowedSets: {
					itemId: () => ["dup-id", "dup-id"],
				},
				output: itemOutputWithAllowedSchema,
			},
		},
		build(deps, { chain }) {
			return chain.andThen({
				id: "classify-batch",
				execute: async ({ data }) => deps.classify.run(data),
			});
		},
	});
	const probe = defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async () => ({
			items: [{ id: "dup-id", label: "Duplicate item label" }],
		}),
		evaluate: { checks: [{ name: "ok", run: () => true }] },
	});
	const report = await runProbeSelfTest(probe, {
		datasetRef: "dataset.json",
		limit: 1,
	});
	assert.equal(report.passed, false);
	assert.ok(
		report.issues.some(
			(i) =>
				i.check === "allowed-sets-healthy" &&
				i.detail.includes("duplicate values"),
		),
		JSON.stringify(report.issues),
	);
});

test("selftest fails result-matches-schema when a done run produces no result artifact while workflow.result is declared", async () => {
	const wf = defineWorkflow({
		id: "test.selftest.missing-result",
		input: itemInputSchema,
		result: z.object({ requiredField: z.string() }),
		inferences: {
			classify: {
				agent: testAgent,
				input: itemInputSchema,
				prompt: definePrompt({
					template: "Classify: {{items}}",
					vars: { items: (i: { items: unknown[] }) => i.items },
				}),
				output: itemOutputSchema,
			},
		},
		build(deps, { chain }) {
			return chain.andThen({
				id: "classify-batch",
				execute: async ({ data }) => {
					await deps.classify.run(data);
					return undefined as never;
				},
			});
		},
	});
	const probe = defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async () => ({
			items: [{ id: "1", label: "Sample item label" }],
		}),
		evaluate: { checks: [{ name: "ok", run: () => true }] },
	});
	const missingOnDone = checkResultMatchesSchema(probe, "done", undefined);
	assert.equal(missingOnDone?.check, "result-matches-schema");
	assert.match(missingOnDone?.detail ?? "", /no result artifact/);

	const missingOnError = checkResultMatchesSchema(probe, "error", undefined);
	assert.equal(missingOnError, undefined);

	const report = await runProbeSelfTest(probe, {
		datasetRef: "dataset.json",
		limit: 1,
	});
	assert.equal(report.passed, false);
	assert.ok(
		report.issues.some((i) => i.check === "result-matches-schema"),
		JSON.stringify(report.issues),
	);
});

test("H5 & H7 fixes: selftest catches non-ASCII {{var}}, reports (+N more) schema issues, and checks itemKey across all result arrays", async () => {
	// 1. (+N more) suffix when >5 schema issues occur
	const sevenFieldSchema = z.object({
		f1: z.string(),
		f2: z.string(),
		f3: z.string(),
		f4: z.string(),
		f5: z.string(),
		f6: z.string(),
		f7: z.string(),
	});
	const dummyProbe = defineProbe({
		version: 1,
		workflow: defineWorkflow({
			id: "test.seven-fields",
			input: itemInputSchema,
			result: sevenFieldSchema,
			inferences: {},
			build: (_deps, { chain }) => chain,
		}),
	});
	const schemaIssue = checkResultMatchesSchema(dummyProbe, "done", {});
	assert.equal(schemaIssue?.check, "result-matches-schema");
	assert.match(schemaIssue?.detail ?? "", /\(\+2 more\)$/);

	// 2. Non-ASCII unresolved placeholder caught & secondary result array itemKey checked
	const probe = makeHealthySelftestProbe({
		prompt: (i: { items: Array<{ id: string; label: string }> }) =>
			`Обработай {{неизвестнаяПеременная}} для ${JSON.stringify(i.items)}`,
		resultSchema: z.object({
			emptyDropped: z.array(z.string()),
			batches: z.array(z.object({ itemKey: z.string(), status: z.string() })),
		}),
		collectFn: () => ({
			emptyDropped: [],
			batches: [{ itemKey: "unattempted-batch-key", status: "ok" }],
		}),
	});

	const report = await runProbeSelfTest(probe, {
		datasetRef: "dataset.json",
		limit: 1,
	});
	assert.equal(report.passed, false);
	// Must NOT falsely report non-empty-result because `batches` is non-empty!
	assert.equal(
		report.issues.some((i) => i.check === "non-empty-result"),
		false,
		JSON.stringify(report.issues),
	);
	assert.ok(
		report.issues.some(
			(i) =>
				i.check === "no-unresolved-placeholders" &&
				i.detail.includes("{{неизвестнаяПеременная}}"),
		),
		JSON.stringify(report.issues),
	);
	assert.ok(
		report.issues.some(
			(i) =>
				i.check === "input-coverage" &&
				i.detail.includes("unattempted-batch-key"),
		),
		JSON.stringify(report.issues),
	);
});
