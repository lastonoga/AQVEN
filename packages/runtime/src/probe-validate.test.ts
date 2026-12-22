/**
 * probe-validate (R75): the ONE validate implementation shared by the CLI
 * (`aqven probe validate`) and the API probe DTO. Asserts the FAULT each
 * check exists to catch, with the EXACT CLI line bodies (byte-identity with
 * the former inline cli.ts implementation — the extraction must not lose or
 * reword a check). Fault mutants (§6, scratch copies of this module):
 *  - M1 «checks-declared check dropped» → vacuous-pass test red;
 *  - M2 «allowedSets↔marker cross-check dropped» → both-direction tests red;
 *  - M3 «golden-alignment dropped» → golden file/set tests red.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	anyOf,
	arrayMatcher,
	by,
	embeddingMatcher,
	exactMatcher,
	features,
	objectMatcher,
	weighted,
	withNullish,
} from "@aqven/matching";
import {
	ALLOWED_FIELD_META_KEY,
	allowedField,
	defineInference,
	definePrompt,
	defineWorkflow,
	exactCoverage,
	promptedEnum,
	withCompleteness,
} from "@aqven/patterns";
import { z } from "zod";
import { defineProbe } from "./builder";
import { pass } from "./components";
import type { AqvenConfig } from "./config";
import {
	type ProbeValidationItem,
	validateProbeDefinition,
	validationItemText,
} from "./probe-validate";
import type { ProbeDefinition } from "./runtime";

/** Minimal healthy definition: content with agents + checks, no inferences,
 *  no stability/golden — every check passes. */
function healthyDef(): ProbeDefinition {
	return {
		id: "test.validate",
		version: 1,
		content: () => ({
			agents: [{ instructions: "do the thing", model: "model-v1" }],
			steps: [],
			checks: [{ name: "nonempty" }],
		}),
	};
}

const texts = (items: ProbeValidationItem[]): string[] =>
	items.map(validationItemText);

test("healthy definition: no issues, no warnings, no notes", async () => {
	const result = await validateProbeDefinition(healthyDef());
	assert.deepEqual(result.issues, []);
	assert.deepEqual(result.warnings, []);
	assert.deepEqual(result.notes, []);
});

test("content-hash coverage: missing instructions AND model are separate issues with exact CLI text", async () => {
	const def = healthyDef();
	def.content = () => ({
		agents: [{ instructions: "", model: "" }],
		checks: [{ name: "nonempty" }],
	});
	const result = await validateProbeDefinition(def);
	assert.deepEqual(texts(result.issues), [
		"content-hash-coverage: agent[0] has no instructions — prompt changes would not change probe_hash",
		"content-hash-coverage: agent[0] has no model",
	]);
	assert.equal(result.issues[0].path, "content.agents[0].instructions");
	assert.equal(result.issues[0].section, "pipeline");
	assert.equal(result.issues[1].path, "content.agents[0].model");
});

test("M1 target: evaluate-contract — a probe without checks can pass vacuously", async () => {
	const def = healthyDef();
	def.content = () => ({
		agents: [{ instructions: "x", model: "m" }],
		checks: [],
	});
	const result = await validateProbeDefinition(def);
	assert.deepEqual(texts(result.issues), [
		"evaluate-contract: probe declares no checks — the run can pass vacuously",
	]);
	assert.equal(result.issues[0].section, "checks");
	assert.equal(result.issues[0].path, "content.checks");
});

test("M2 target: declared allowedSet without an allowedField marker is an issue", async () => {
	const def = healthyDef();
	def.inferences = {
		extract: {
			allowedSets: { sourceId: z.enum(["a", "b"]) },
			output: z.object({ sourceId: z.string() }),
		},
	};
	const result = await validateProbeDefinition(def);
	assert.deepEqual(texts(result.issues), [
		'allowed-set-mismatch: inference "extract": allowed set "sourceId" is declared but has no allowedField marker in the output schema',
	]);
	assert.equal(result.issues[0].section, "pipeline");
	assert.equal(
		result.issues[0].path,
		"inferences.extract.allowedSets.sourceId",
	);
});

test("M2 target: allowedField marker without a declared allowedSet is an issue (both directions)", async () => {
	const def = healthyDef();
	def.inferences = {
		extract: {
			allowedSets: {},
			output: z.object({ sourceId: allowedField("sourceId") }),
		},
	};
	const result = await validateProbeDefinition(def);
	assert.deepEqual(texts(result.issues), [
		'allowed-set-mismatch: inference "extract": allowedField("sourceId") in the output schema has no allowedSets selector',
	]);
	def.inferences = {
		extract: {
			allowedSets: { other: z.enum(["x"]) },
			output: z.object({ sourceId: allowedField("sourceId") }),
		},
	};
	const both = await validateProbeDefinition(def);
	assert.deepEqual(texts(both.issues), [
		'allowed-set-mismatch: inference "extract": allowed set "other" is declared but has no allowedField marker in the output schema',
		'allowed-set-mismatch: inference "extract": allowedField("sourceId") in the output schema has no allowedSets selector',
	]);
});

test("matched allowedSets ↔ markers produce no issue", async () => {
	const def = healthyDef();
	def.inferences = {
		extract: {
			allowedSets: { sourceId: z.enum(["a"]) },
			output: z.object({ sourceId: allowedField("sourceId") }),
		},
	};
	const result = await validateProbeDefinition(def);
	assert.deepEqual(result.issues, []);
});

test("stability-spec diagnostics join into ONE stability-fields line (exact CLI text)", async () => {
	const def = healthyDef();
	def.stability = {
		items: () => [],
		fields: { name: "normalized" },
		identity: "missingField",
	};
	const result = await validateProbeDefinition(def);
	assert.deepEqual(texts(result.issues), [
		'stability-fields: identity field "missingField" is not declared in stability.fields',
	]);
	assert.equal(result.issues[0].section, "fields");
});

test("M3 target: golden FILE alignment — a golden item missing a compare field is an issue", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "probe-validate-"));
	const goldenFile = path.join(root, "golden.json");
	writeFileSync(
		goldenFile,
		JSON.stringify([{ name: "Zone A" }, { name: "Zone B", kind: "pool" }]),
	);
	const def = healthyDef();
	def.stability = {
		items: () => [],
		fields: { name: "normalized", kind: "exact" },
		compare: { name: { threshold: 0.9 }, kind: {} },
	};
	// Pass-through adapter: the alignment check sees the raw golden fields.
	def.golden = {
		file: goldenFile,
		stabilityItemAdapter: (payload) => payload as Record<string, unknown>,
	};
	const result = await validateProbeDefinition(def);
	assert.equal(result.issues.length, 1);
	assert.equal(result.issues[0].code, "golden-alignment");
	assert.ok(
		result.issues[0].message.startsWith(
			'golden item "Zone A" has no compare field "kind"',
		),
		`unexpected message: ${result.issues[0].message}`,
	);
	assert.equal(result.issues[0].section, "golden");
	assert.equal(result.issues[0].path, "golden.file");
	assert.equal(
		validationItemText(result.issues[0]),
		`golden-alignment: ${result.issues[0].message}`,
	);
});

test("M3 target: default adapter preserves payload fields (C6) while missing golden compare field is caught", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "probe-validate-"));
	const completeFile = path.join(root, "golden-complete.json");
	writeFileSync(
		completeFile,
		JSON.stringify([{ name: "Zone A", kind: "pool" }]),
	);
	const def = healthyDef();
	def.stability = {
		items: () => [],
		fields: { name: "normalized", kind: "exact" },
		compare: { name: {}, kind: {} },
	};
	def.golden = { file: completeFile };
	const okResult = await validateProbeDefinition(def);
	assert.deepEqual(okResult.issues, []);

	const missingFile = path.join(root, "golden-missing.json");
	writeFileSync(missingFile, JSON.stringify([{ name: "Zone A" }]));
	def.golden = { file: missingFile };
	const result = await validateProbeDefinition(def);
	assert.equal(result.issues.length, 1);
	assert.ok(
		result.issues[0].message.includes('has no compare field "kind"'),
		"a missing compare field under the default adapter must surface as a golden-alignment issue",
	);
});

test("golden SET binding without a DB loader: the exact CLI note, no fake alignment", async () => {
	const def = healthyDef();
	def.stability = {
		items: () => [],
		fields: { name: "normalized" },
		compare: { name: {} },
	};
	def.golden = { set: "example-golden" };
	const result = await validateProbeDefinition(def);
	assert.deepEqual(result.issues, []);
	assert.deepEqual(result.notes, [
		'note: golden set binding "example-golden" — alignment is checked against the live DB in the UI/stabilize path',
	]);
});

test("golden SET binding WITH the API loader: real alignment issues from journal rows", async () => {
	const def = healthyDef();
	def.stability = {
		items: () => [],
		fields: { name: "normalized", kind: "exact" },
		compare: { name: {}, kind: {} },
	};
	def.golden = { set: "example-golden" };
	const result = await validateProbeDefinition(def, {
		loadGoldenSetRows: async (setName) => {
			assert.equal(setName, "example-golden");
			return [
				{ item_key: "0", payload_json: JSON.stringify({ name: "Zone A" }) },
			];
		},
	});
	assert.deepEqual(result.notes, []);
	assert.equal(result.issues.length, 1);
	assert.equal(result.issues[0].code, "golden-alignment");
	assert.equal(result.issues[0].path, "golden.set");
	assert.ok(result.issues[0].message.includes('has no compare field "kind"'));
});

test("validationItemText reproduces the legacy CLI line bodies exactly", () => {
	// The exact strings the former inline cli.ts implementation pushed.
	const legacy: Array<[ProbeValidationItem, string]> = [
		[
			{
				code: "stability-fields",
				message: 'identity field "x" is not declared in stability.fields',
			},
			'stability-fields: identity field "x" is not declared in stability.fields',
		],
		[
			{ code: "content-hash-coverage", message: "agent[1] has no model" },
			"content-hash-coverage: agent[1] has no model",
		],
		[
			{
				code: "evaluate-contract",
				message: "probe declares no checks — the run can pass vacuously",
			},
			"evaluate-contract: probe declares no checks — the run can pass vacuously",
		],
		[
			{
				code: "allowed-set-mismatch",
				message:
					'inference "clean": allowed set "g" is declared but has no allowedField marker in the output schema',
			},
			'allowed-set-mismatch: inference "clean": allowed set "g" is declared but has no allowedField marker in the output schema',
		],
		[
			{ code: "golden-alignment", message: "golden item has no compare field" },
			"golden-alignment: golden item has no compare field",
		],
		[{ code: "", message: "raw stability warning" }, "raw stability warning"],
	];
	for (const [item, expected] of legacy) {
		assert.equal(validationItemText(item), expected);
	}
});

// ---- Helper for modern defineWorkflow + defineProbe fixtures ----

const baseAgent = {
	name: "worker-agent",
	model: "mock/model-v1",
	instructions: "Process the input items carefully.",
};

const baseInputSchema = z.object({
	items: z.array(z.object({ id: z.string(), text: z.string() })),
});

const baseOutputSchema = z
	.object({
		decisions: z.array(
			z
				.object({
					itemId: allowedField("itemId"),
					label: z.string(),
				})
				.strict(),
		),
	})
	.strict();

const baseResultSchema = z.object({
	items: z.array(z.object({ name: z.string(), category: z.string() })),
});

function modernWorkflow(overrides?: {
	id?: string;
	input?: z.ZodTypeAny;
	result?: z.ZodTypeAny | undefined;
	inferences?: Record<string, unknown>;
	config?: z.ZodTypeAny;
	build?: (
		deps: Record<string, unknown>,
		// biome-ignore lint/suspicious/noExplicitAny: test workflow helper accepts any typed chain
		ctx: { chain: any },
	) => unknown;
}) {
	const defaultInference = {
		agent: baseAgent,
		input: baseInputSchema,
		prompt: definePrompt({
			template: "Classify items: {{items}}",
			vars: { items: (i: { items: unknown[] }) => i.items },
		}),
		allowedSets: {
			itemId: (i: { items: Array<{ id: string }> }) => i.items.map((x) => x.id),
		},
		output: withCompleteness(baseOutputSchema, {
			refs: (o: { decisions: Array<{ itemId: string }> }) =>
				o.decisions.map((d) => d.itemId),
			universe: "itemId",
		}),
	};
	const inferences: Record<string, unknown> = overrides?.inferences ?? {
		classify: defaultInference,
	};
	const wf = defineWorkflow<
		Record<string, unknown>,
		z.ZodTypeAny,
		z.ZodTypeAny
	>({
		id: overrides?.id ?? "test.modern",
		input: (overrides?.input ?? baseInputSchema) as z.ZodTypeAny,
		...(overrides && "result" in overrides
			? overrides.result
				? { result: overrides.result }
				: {}
			: { result: baseResultSchema }),
		inferences,
		build: (deps, { chain }) => {
			if (overrides?.build) {
				return overrides.build(deps, { chain });
			}
			const { classify } = deps;
			return chain.andThen({
				id: "classify-step",
				execute: async ({ data }) => {
					void classify;
					return data;
				},
			});
		},
	});
	if (overrides?.config) {
		(wf as { config?: z.ZodTypeAny }).config = overrides.config;
	}
	return wf;
}

function modernHealthyProbe(): ProbeDefinition {
	return defineProbe({
		version: 1,
		workflow: modernWorkflow(),
		prepareInput: async () => ({ items: [{ id: "1", text: "alpha" }] }),
		evaluate: {
			checks: [{ name: "nonempty", run: () => pass() }],
			metrics: [{ name: "count", primary: true, run: () => 1 }],
		},
	});
}

test("modern healthy probe passes with zero issues and zero warnings", async () => {
	const result = await validateProbeDefinition(modernHealthyProbe());
	assert.deepEqual(result.issues, []);
	assert.deepEqual(result.warnings, []);
});

test("bug 1 fix: workflow.inferences with withCompleteness, discriminatedUnion, and missing allowedSets are checked", async () => {
	const wf = modernWorkflow({
		inferences: {
			classify: {
				agent: baseAgent,
				input: baseInputSchema,
				prompt: definePrompt({
					template: "Classify {{items}}",
					vars: { items: (i: { items: unknown[] }) => i.items },
				}),
				output: withCompleteness(
					z
						.object({
							entries: z.array(
								z.discriminatedUnion("action", [
									z
										.object({
											action: z.literal("keep"),
											itemId: allowedField("itemId"),
										})
										.strict(),
									z
										.object({
											action: z.literal("drop"),
											refId: allowedField("refId"),
										})
										.strict(),
								]),
							),
						})
						.strict(),
					{ refs: () => [], universe: "itemId" },
				),
			},
		},
	});
	const def = defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async () => ({ items: [] }),
		evaluate: { checks: [{ name: "ok", run: () => true }] },
	});
	const result = await validateProbeDefinition(def);
	const codes = result.issues.map((i) => i.code);
	assert.ok(codes.includes("allowed-set-mismatch"));
	assert.ok(codes.includes("universe-ref-missing"));
	assert.ok(
		result.issues.some((i) => i.message.includes('allowedField("refId")')),
	);
	assert.ok(
		result.issues.some((i) => i.message.includes('allowedField("itemId")')),
	);
});

test("bug 2 fix: golden-alignment runs on stability.fields (without stability.compare) and flags empty/duplicate/partition", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "probe-validate-fields-"));
	const missingFieldFile = path.join(root, "golden-missing.json");
	writeFileSync(
		missingFieldFile,
		JSON.stringify([{ name: "Item A" }, { name: "Item B", category: "cat1" }]),
	);
	const def = defineProbe({
		version: 1,
		workflow: modernWorkflow(),
		prepareInput: async () => ({ items: [] }),
		stability: {
			items: () => [],
			fields: {
				name: { matcher: exactMatcher() },
				category: { matcher: exactMatcher() },
			},
			partition: { of: "cat2", clusterBy: "name" },
		},
		golden: {
			file: missingFieldFile,
			adapt: (p: { name?: string; category?: string }, k) => ({
				name: p.name ?? k,
				category: p.category,
			}),
		},
		evaluate: { checks: [{ name: "ok", run: () => true }] },
	});
	const res1 = await validateProbeDefinition(def);
	assert.ok(
		res1.issues.some(
			(i) =>
				i.code === "golden-alignment" &&
				i.message.includes('has no compare field "category"'),
		),
	);
	assert.ok(
		res1.warnings.some(
			(w) =>
				w.code === "golden-alignment" &&
				w.message.includes('kind "cat2" required by stability.partition.of'),
		),
	);

	// Empty golden [] -> ERROR; duplicate identity -> WARNING; missing file -> ERROR
	const emptyFile = path.join(root, "golden-empty.json");
	writeFileSync(emptyFile, "[]");
	def.golden = {
		file: emptyFile,
		adapt: (p: { name?: string }) => ({ name: p.name ?? "", category: "c" }),
	};
	const resEmpty = await validateProbeDefinition(def);
	assert.ok(
		resEmpty.issues.some(
			(i) => i.code === "golden-alignment" && i.message.includes("0 items"),
		),
	);

	const dupFile = path.join(root, "golden-dup.json");
	writeFileSync(
		dupFile,
		JSON.stringify([
			{ name: "Same Item", category: "cat2" },
			{ name: "Same Item", category: "cat2" },
		]),
	);
	def.golden = {
		file: dupFile,
		adapt: (p: { name?: string; category?: string }) => ({
			name: p.name ?? "",
			category: p.category ?? "",
		}),
	};
	const resDup = await validateProbeDefinition(def);
	assert.ok(
		resDup.warnings.some(
			(w) =>
				w.code === "golden-alignment" &&
				w.message.includes("duplicate golden item identity"),
		),
	);

	def.golden = { file: path.join(root, "does-not-exist.json") };
	const resMissingFile = await validateProbeDefinition(def);
	assert.ok(
		resMissingFile.issues.some(
			(i) =>
				i.code === "golden-alignment" &&
				i.message.includes("could not be loaded"),
		),
	);
});

test("bug 3 fix: evaluate-contract works on modern defineProbe, empty metrics, opaque evaluate, and content()+components", async () => {
	const noEval = defineProbe({
		version: 1,
		workflow: modernWorkflow(),
		prepareInput: async () => ({ items: [] }),
	});
	const res1 = await validateProbeDefinition(noEval);
	assert.ok(res1.issues.some((i) => i.code === "evaluate-contract"));

	const emptyChecks = defineProbe({
		version: 1,
		workflow: modernWorkflow(),
		prepareInput: async () => ({ items: [] }),
		evaluate: {
			checks: [],
			metrics: [
				{ name: "m1", run: () => 1 },
				{ name: "m1", run: () => 2 },
			],
		},
	});
	const res2 = await validateProbeDefinition(emptyChecks);
	assert.ok(
		res2.issues.some(
			(i) => i.code === "evaluate-contract" && i.message.includes("no checks"),
		),
	);
	assert.ok(
		res2.issues.some(
			(i) =>
				i.code === "evaluate-contract" &&
				i.message.includes('duplicate metric name "m1"'),
		),
	);
	assert.ok(
		res2.warnings.some(
			(w) =>
				w.code === "evaluate-contract" && w.message.includes("primary: true"),
		),
	);

	// Empty metrics emits evaluate-contract warning
	const noMetrics = defineProbe({
		version: 1,
		workflow: modernWorkflow(),
		prepareInput: async () => ({ items: [] }),
		evaluate: { checks: [{ name: "ok", run: () => true }] },
	});
	const resNoMetrics = await validateProbeDefinition(noMetrics);
	assert.ok(
		resNoMetrics.warnings.some(
			(w) => w.code === "evaluate-contract" && w.message.includes("no metrics"),
		),
	);

	// Opaque evaluate function warns cleanly instead of silently passing
	const opaqueEval: ProbeDefinition = {
		id: "opaque.probe",
		version: 1,
		evaluate: async () => {},
	};
	const resOpaque = await validateProbeDefinition(opaqueEval);
	assert.deepEqual(resOpaque.issues, []);
	assert.ok(
		resOpaque.warnings.some(
			(w) =>
				w.code === "evaluate-contract" && w.message.includes("opaque function"),
		),
	);

	// Legacy content() alongside evaluate.components still validates checks & metrics
	const hybrid = defineProbe({
		version: 1,
		workflow: modernWorkflow(),
		prepareInput: async () => ({ items: [] }),
		evaluate: {
			checks: [
				{ name: "dup-c", run: () => true },
				{ name: "dup-c", run: () => true },
			],
			metrics: [{ name: "m1", run: () => 1 }],
		},
	});
	hybrid.content = () => ({
		agents: [{ instructions: "check", model: "m" }],
		checks: [{ name: "legacy" }],
	});
	const resHybrid = await validateProbeDefinition(hybrid);
	assert.ok(
		resHybrid.issues.some(
			(i) =>
				i.code === "evaluate-contract" &&
				i.message.includes('duplicate check name "dup-c"'),
		),
	);
	assert.ok(
		resHybrid.warnings.some(
			(w) =>
				w.code === "evaluate-contract" && w.message.includes("primary: true"),
		),
	);
});

test("section A: prompt checks (missing var, unused var, no placeholders, malformed braces, agent-contract)", async () => {
	const wf = modernWorkflow({
		inferences: {
			brokenPrompt: {
				agent: { name: "a", model: "", instructions: "" },
				input: baseInputSchema,
				prompt: {
					template: () => "",
					source: "Use {{missingVar}} and {{ spaced }} and {{{triple}}}",
					vars: { unusedVar: (i: { items: unknown[] }) => i.items },
				},
				output: z.object({ ok: z.boolean() }).strict(),
			},
			noPlaceholders: {
				agent: baseAgent,
				input: baseInputSchema,
				prompt: definePrompt({
					template: "Static prompt with no variables at all.",
					vars: {},
				}),
				output: z.object({ ok: z.boolean() }).strict(),
			},
		},
		build: (deps, { chain }) =>
			chain.andThen({
				id: "step-1",
				execute: async ({ data }: { data: unknown }) => {
					void data;
					void deps.brokenPrompt;
					void deps.noPlaceholders;
					return {};
				},
			}),
	});
	const def = defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async () => ({ items: [] }),
		evaluate: { checks: [{ name: "ok", run: () => true }] },
	});
	const res = await validateProbeDefinition(def);
	assert.ok(
		res.issues.some(
			(i) =>
				i.code === "agent-contract" && i.message.includes("no instructions"),
		),
	);
	assert.ok(
		res.issues.some(
			(i) => i.code === "agent-contract" && i.message.includes("no model"),
		),
	);
	assert.ok(
		res.issues.some(
			(i) =>
				i.code === "prompt-missing-var" && i.message.includes("missingVar"),
		),
	);
	assert.ok(
		res.warnings.some(
			(w) => w.code === "prompt-unused-var" && w.message.includes("unusedVar"),
		),
	);
	assert.ok(res.warnings.some((w) => w.code === "prompt-malformed-braces"));
	assert.ok(res.warnings.some((w) => w.code === "prompt-no-placeholders"));
});

test("section B: schemas, promptedEnum collision/blank/duplicated, bare-enum, unrepresentable, non-strict, non-durable", async () => {
	const enumA = promptedEnum("status", [
		{ value: "keep", description: "Keep entry" },
		{ value: "drop", description: "" },
	]);
	const enumB = promptedEnum("status", [
		{ value: "keep", description: "Different description" },
		{ value: "drop", description: "Drop entry" },
	]);

	const wf = modernWorkflow({
		input: z.object({ createdAt: z.date() }),
		result: z.object({ bag: z.map(z.string(), z.string()) }),
		inferences: {
			checkSchemas: {
				agent: baseAgent,
				input: z.object({ date: z.date() }),
				prompt: definePrompt({
					template:
						"Classify {{x}}.\n\nEnums and values:\nstatus:\n- keep — Keep entry",
					vars: { x: () => "1" },
				}),
				allowedSets: { itemId: () => ["a"] },
				output: z.object({
					first: enumA.schema,
					second: enumB.schema,
					bare: z.enum(["one", "two"]),
				}),
				validators: [exactCoverage("missingSet", () => [])],
			},
			badOut: {
				agent: baseAgent,
				input: baseInputSchema,
				prompt: definePrompt({
					template: "{{items}}",
					vars: { items: (i: { items: unknown[] }) => i.items },
				}),
				output: z.object({ when: z.date() }).strict(),
			},
		},
		build: (deps, { chain }) =>
			chain.andThen({
				id: "s1",
				execute: async () => {
					void deps.checkSchemas;
					void deps.badOut;
					return {};
				},
			}),
	});
	const def = defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async () => ({ createdAt: new Date() }),
		evaluate: { checks: [{ name: "ok", run: () => true }] },
	});
	const res = await validateProbeDefinition(def);
	assert.ok(res.issues.some((i) => i.code === "non-durable-workflow-schema"));
	assert.ok(res.issues.some((i) => i.code === "universe-ref-missing"));
	assert.ok(res.issues.some((i) => i.code === "prompted-enum-collision"));
	assert.ok(res.warnings.some((w) => w.code === "prompted-enum-blank-desc"));
	assert.ok(res.warnings.some((w) => w.code === "bare-enum-in-output"));
	assert.ok(res.warnings.some((w) => w.code === "output-object-not-strict"));
	assert.ok(res.warnings.some((w) => w.code === "prompted-enum-duplicated"));
	assert.ok(
		res.warnings.some(
			(w) =>
				w.code === "schema-json-unrepresentable" &&
				w.message.includes("input schema"),
		),
	);
	assert.ok(
		res.issues.some(
			(i) =>
				i.code === "schema-json-unrepresentable" &&
				i.message.includes("output schema"),
		),
	);
	assert.ok(ALLOWED_FIELD_META_KEY.length > 0);
});

test("section C & D: dry-build graph, unused-inference, duplicate-step-id, resume.stepId, embedder, config, criticLoop, divergent, thresholds", async () => {
	const configSchema = z.object({
		mergeThreshold: z.number().min(0).max(1).default(0.9),
	});
	const writerPrompt = definePrompt({
		template: "Write {{x}}",
		vars: { x: () => "1" },
	});
	const writerInf = {
		agent: baseAgent,
		input: z.object({ x: z.string() }),
		prompt: writerPrompt,
		output: z.object({ text: z.string() }).strict(),
	};
	const sameCriticInf = {
		agent: { ...baseAgent, name: "critic-copy" },
		input: z.object({ x: z.string() }),
		prompt: writerPrompt,
		output: z.object({ approved: z.boolean() }).strict(),
	};

	const wf = modernWorkflow({
		id: "other.workflow",
		result: undefined,
		config: configSchema,
		inferences: {
			writerInf,
			sameCriticInf,
			deadInf: writerInf,
		},
		build: (deps, { chain }) =>
			chain
				.andThen({
					id: "dup-step",
					execute: async ({ data }: { data: unknown }) => data,
				})
				.andThen({
					id: "dup-step",
					execute: async ({ data }: { data: unknown }) => data,
				})
				.andDivergent({
					id: "div-same",
					writers: [
						{
							id: "w1",
							inference: deps.writerInf as never,
							input: () => ({ x: "a" }),
						},
						{
							id: "w1",
							inference: deps.sameCriticInf as never,
							input: () => ({ x: "b" }),
						},
					],
				})
				.andMerge({
					id: "merge-step",
					fields: {
						label: { matcher: embeddingMatcher({ threshold: 0.85 }) },
					},
				})
				.andCriticLoop({
					id: "unbounded-loop",
					writer: {
						inference: deps.writerInf as never,
						input: () => ({ x: "a" }),
						apply: ({ state }: { state: unknown }) => state,
					},
					critic: {
						inference: deps.sameCriticInf as never,
						input: () => ({ x: "b" }),
						isComplete: () => false,
					},
				}),
	});

	const def = defineProbe({
		id: "test.probe",
		version: 1,
		workflow: wf,
		resume: { stepId: "non-existent-step" },
		stability: {
			items: () => [],
			fields: {
				label: { type: "normalized", threshold: 85 },
			},
		},
		evaluate: { checks: [{ name: "ok", run: () => true }] },
	});

	const badConfig: AqvenConfig = {
		config: { mergeThreshold: 5, deadProjectKey: true },
		probes: { "test.probe": { deadProbeKey: 123 } },
	};
	const res = await validateProbeDefinition(def, {
		config: badConfig,
		allProbes: [def],
	});

	assert.ok(
		res.warnings.some(
			(w) =>
				w.code === "probe-workflow-contract" &&
				w.message.includes("differs from workflow.id"),
		),
	);
	assert.ok(
		res.warnings.some(
			(w) =>
				w.code === "probe-workflow-contract" &&
				w.message.includes("no result schema"),
		),
	);
	assert.ok(
		res.warnings.some(
			(w) =>
				w.code === "probe-workflow-contract" &&
				w.message.includes("without prepareInput"),
		),
	);
	assert.ok(res.issues.some((i) => i.code === "workflow-config-invalid"));
	assert.ok(
		res.warnings.some(
			(w) =>
				w.code === "no-dead-project-config" &&
				w.message.includes("deadProjectKey"),
		),
	);
	assert.ok(
		res.warnings.some(
			(w) =>
				w.code === "no-dead-project-config" &&
				w.message.includes("deadProbeKey"),
		),
	);
	assert.ok(
		res.warnings.some(
			(w) => w.code === "unused-inference" && w.message.includes("deadInf"),
		),
	);
	assert.ok(
		res.issues.some(
			(i) => i.code === "duplicate-step-id" && i.message.includes("dup-step"),
		),
	);
	assert.ok(res.issues.some((i) => i.code === "invalid-resume-step"));
	assert.ok(res.issues.some((i) => i.code === "missing-embedder-resource"));
	assert.ok(res.issues.some((i) => i.code === "critic-loop-unbounded"));
	assert.ok(res.warnings.some((w) => w.code === "critic-same-as-writer"));
	assert.ok(
		res.issues.some(
			(i) =>
				i.code === "divergent-writers-check" &&
				i.message.includes("duplicate writer id"),
		),
	);
	assert.ok(
		res.issues.some(
			(i) => i.code === "matcher-threshold-range" && i.message.includes("85"),
		),
	);

	// Providing config.resources.embedder clears missing-embedder-resource
	const resWithEmbedder = await validateProbeDefinition(def, {
		config: {
			resources: {
				embedder: async (texts) => texts.map(() => [1, 0]),
			},
			config: { mergeThreshold: 0.9 },
		},
	});
	assert.ok(
		!resWithEmbedder.issues.some((i) => i.code === "missing-embedder-resource"),
	);
	assert.ok(
		!resWithEmbedder.issues.some((i) => i.code === "workflow-config-invalid"),
	);
});

test("missing-embedder-resource detects shorthand deferred matchers and nested combinators", async () => {
	const shorthandMatchers = [
		embeddingMatcher(),
		features({ a: exactMatcher(), b: embeddingMatcher() }),
		arrayMatcher(embeddingMatcher()),
		objectMatcher({ a: exactMatcher(), b: embeddingMatcher() }),
		anyOf([exactMatcher(), embeddingMatcher()]),
		weighted({
			a: { weight: 1, matcher: exactMatcher() },
			b: { weight: 2, matcher: embeddingMatcher() },
		}),
		by("nested", embeddingMatcher()),
		withNullish("skip", arrayMatcher(embeddingMatcher())),
	];
	for (const matcher of shorthandMatchers) {
		const def = healthyDef();
		def.stability = {
			items: () => [],
			fields: { label: matcher },
		};
		const res = await validateProbeDefinition(def);
		assert.ok(
			res.issues.some((i) => i.code === "missing-embedder-resource"),
			"expected missing-embedder-resource for shorthand matcher",
		);
	}
});

test("duplicate-step-id catches duplicate deferred andMerge steps via dry-build stub embedder", async () => {
	const wf = modernWorkflow({
		build: (_deps, { chain }) =>
			chain
				.andMerge({
					id: "dup-merge",
					items: () => [],
					fields: { label: { matcher: embeddingMatcher() } },
				})
				.andMerge({
					id: "dup-merge",
					items: () => [],
					fields: { label: { matcher: embeddingMatcher() } },
				}),
	});
	const def = defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async () => ({ items: [] }),
		evaluate: {
			checks: [{ name: "ok", run: () => true }],
			metrics: [{ name: "count", primary: true, run: () => 1 }],
		},
	});
	const res = await validateProbeDefinition(def, {
		config: { resources: { embedder: async (t) => t.map(() => [1, 0]) } },
	});
	assert.ok(
		res.issues.some(
			(i) => i.code === "duplicate-step-id" && i.message.includes("dup-merge"),
		),
	);
});

test("golden-alignment wraps goldenBinding.set loader/adapter errors instead of throwing", async () => {
	const def = healthyDef();
	def.stability = {
		items: () => [],
		fields: { name: "normalized" },
	};
	def.golden = {
		set: "broken-set",
		adapt: () => {
			throw new Error("adapter exploded");
		},
	};
	const res = await validateProbeDefinition(def, {
		loadGoldenSetRows: async () => [
			{ item_key: "0", payload_json: JSON.stringify({ name: "x" }) },
		],
	});
	assert.ok(
		res.issues.some(
			(i) =>
				i.code === "golden-alignment" &&
				i.path === "golden.set" &&
				i.message.includes("adapter exploded"),
		),
	);
});

test("no-dead-project-config unwraps ZodDefault/ZodOptional/ZodPipe wrappers around ZodObject", async () => {
	const wrappedSchema = z
		.object({ threshold: z.number().default(0.8) })
		.readonly()
		.optional()
		.default({ threshold: 0.8 })
		.transform((v) => v);
	const def = defineProbe({
		version: 1,
		workflow: modernWorkflow({ config: wrappedSchema }),
		prepareInput: async () => ({ items: [] }),
		evaluate: {
			checks: [{ name: "ok", run: () => true }],
			metrics: [{ name: "count", primary: true, run: () => 1 }],
		},
	});
	const res = await validateProbeDefinition(def, {
		config: {
			config: { threshold: 0.9, deadKey: "unused" },
			probes: { [def.id]: { threshold: 0.95, deadProbe: true } },
		},
		allProbes: [def],
	});
	const dead = res.warnings
		.filter((w) => w.code === "no-dead-project-config")
		.map((w) => w.path);
	assert.deepEqual(dead.sort(), [
		"config.deadKey",
		`probes.${def.id}.deadProbe`,
	]);
});

test("promptedEnum collision/blank-desc report .input vs .output paths accurately", async () => {
	const inputEnumBlank = promptedEnum("inKind", [
		{ value: "a", description: "" },
	]);
	const inputEnumCollA = promptedEnum("sharedEnum", [
		{ value: "x", description: "first" },
	]);
	const inputEnumCollB = promptedEnum("sharedEnum", [
		{ value: "x", description: "conflict" },
	]);
	const wf = modernWorkflow({
		inferences: {
			inf: {
				agent: baseAgent,
				input: z.object({
					a: inputEnumBlank.schema,
					b: inputEnumCollA.schema,
					c: inputEnumCollB.schema,
				}),
				prompt: definePrompt({
					template: "Check {{a}} {{b}} {{c}}",
					vars: { a: () => "x", b: () => "x", c: () => "x" },
				}),
				output: z.object({ ok: z.boolean() }).strict(),
			},
		},
		build: (deps, { chain }) =>
			chain.andThen({
				id: "step",
				execute: async () => {
					void deps.inf;
					return {};
				},
			}),
	});
	const def = defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async () => ({ items: [] }),
		evaluate: {
			checks: [{ name: "ok", run: () => true }],
			metrics: [{ name: "count", primary: true, run: () => 1 }],
		},
	});
	const res = await validateProbeDefinition(def);
	const collision = res.issues.find(
		(i) => i.code === "prompted-enum-collision",
	);
	assert.equal(collision?.path, "workflow.inferences.inf.input");
	const blank = res.warnings.find((w) => w.code === "prompted-enum-blank-desc");
	assert.equal(blank?.path, "workflow.inferences.inf.input");
});

test("prompt-missing-var checks inline { template, vars? } and allows top-level input keys", async () => {
	const wf = modernWorkflow({
		inferences: {
			inlineMissing: {
				agent: baseAgent,
				input: z.object({ knownKey: z.string() }),
				prompt: {
					template: "Use {{knownKey}} and {{missingInlineVar}}",
				},
				output: z.object({ ok: z.boolean() }).strict(),
			},
			inlineOk: {
				agent: baseAgent,
				input: z.object({ knownKey: z.string() }),
				prompt: {
					template: "Use {{knownKey}} and {{explicitVar}}",
					vars: { explicitVar: () => "v" },
				},
				output: z.object({ ok: z.boolean() }).strict(),
			},
		},
		build: (deps, { chain }) =>
			chain.andThen({
				id: "step",
				execute: async () => {
					void deps.inlineMissing;
					void deps.inlineOk;
					return {};
				},
			}),
	});
	const def = defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async () => ({ items: [] }),
		evaluate: {
			checks: [{ name: "ok", run: () => true }],
			metrics: [{ name: "count", primary: true, run: () => 1 }],
		},
	});
	const res = await validateProbeDefinition(def);
	const missingVars = res.issues.filter((i) => i.code === "prompt-missing-var");
	assert.equal(missingVars.length, 1);
	assert.ok(missingVars[0]?.message.includes("missingInlineVar"));
	assert.equal(
		missingVars[0]?.path,
		"workflow.inferences.inlineMissing.prompt",
	);
});

test("divergent-writers-check covers all 4 branches (0 writers, 1 writer, duplicate id, identical triple)", async () => {
	const p1 = definePrompt({ template: "A {{x}}", vars: { x: () => "1" } });
	const p2 = definePrompt({ template: "B {{x}}", vars: { x: () => "1" } });
	const infA = {
		agent: { ...baseAgent, name: "a1" },
		input: z.object({ x: z.string() }),
		prompt: p1,
		output: z.object({ ok: z.boolean() }).strict(),
	};
	const infB = {
		agent: { ...baseAgent, name: "a2" },
		input: z.object({ x: z.string() }),
		prompt: p2,
		output: z.object({ ok: z.boolean() }).strict(),
	};
	const wf = modernWorkflow({
		inferences: { infA, infB },
		build: (deps, { chain }) =>
			chain
				.andDivergent({ id: "div-zero", writers: [] })
				.andDivergent({
					id: "div-one",
					writers: [
						{
							id: "w1",
							inference: deps.infA as never,
							input: () => ({ x: "1" }),
						},
					],
				})
				.andDivergent({
					id: "div-dup",
					writers: [
						{
							id: "w1",
							inference: deps.infA as never,
							input: () => ({ x: "1" }),
						},
						{
							id: "w1",
							inference: deps.infB as never,
							input: () => ({ x: "1" }),
						},
					],
				})
				.andDivergent({
					id: "div-identical",
					writers: [
						{
							id: "w1",
							inference: deps.infA as never,
							input: () => ({ x: "1" }),
						},
						{
							id: "w2",
							inference: deps.infA as never,
							input: () => ({ x: "2" }),
						},
					],
				}),
	});
	const def = defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async () => ({ items: [] }),
		evaluate: {
			checks: [{ name: "ok", run: () => true }],
			metrics: [{ name: "count", primary: true, run: () => 1 }],
		},
	});
	const res = await validateProbeDefinition(def);
	assert.ok(
		res.issues.some(
			(i) =>
				i.code === "divergent-writers-check" && i.message.includes("0 writers"),
		),
	);
	assert.ok(
		res.warnings.some(
			(w) =>
				w.code === "divergent-writers-check" &&
				w.message.includes("only 1 writer"),
		),
	);
	assert.ok(
		res.issues.some(
			(i) =>
				i.code === "divergent-writers-check" &&
				i.message.includes('duplicate writer id "w1"'),
		),
	);
	assert.ok(
		res.warnings.some(
			(w) =>
				w.code === "divergent-writers-check" &&
				w.message.includes("identical (model, instructions, prompt)"),
		),
	);
});

test("H4 fix: partition without `of` does not require `kind`, and `discriminatorField` overrides `kind`", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "probe-validate-h4-"));
	const goldenFile = path.join(root, "golden-h4.json");
	writeFileSync(
		goldenFile,
		JSON.stringify([
			{ label: "A", clusterId: "c1", entityType: "room" },
			{ label: "B", clusterId: "c2", entityType: "room" },
		]),
	);

	// 1. Homogeneous partition `{ clusterBy }` without `of` or `kind`
	const homogeneous = defineProbe({
		version: 1,
		workflow: modernWorkflow(),
		prepareInput: async () => ({ items: [] }),
		stability: {
			items: () => [{ label: "A", clusterId: "c1" }],
			fields: {
				label: exactMatcher(),
				clusterId: exactMatcher(),
			},
			partition: { clusterBy: "clusterId" },
		},
		golden: {
			file: goldenFile,
			adapt: (p: { label: string; clusterId: string }) => ({
				label: p.label,
				clusterId: p.clusterId,
			}),
		},
		evaluate: {
			checks: [{ name: "ok", run: () => true }],
			metrics: [{ name: "count", primary: true, run: () => 1 }],
		},
	});
	const resHomog = await validateProbeDefinition(homogeneous);
	assert.deepEqual(resHomog.issues, []);
	assert.deepEqual(resHomog.warnings, []);

	// 2. Heterogeneous partition with custom `discriminatorField`
	const customDisc = defineProbe({
		version: 1,
		workflow: modernWorkflow(),
		prepareInput: async () => ({ items: [] }),
		stability: {
			items: () => [{ label: "A", clusterId: "c1", entityType: "suite" }],
			fields: {
				label: exactMatcher(),
				clusterId: exactMatcher(),
				entityType: exactMatcher(),
			},
			partition: {
				of: "suite",
				discriminatorField: "entityType",
				clusterBy: "clusterId",
			},
		},
		golden: {
			file: goldenFile,
			adapt: (p: { label: string; clusterId: string; entityType: string }) => p,
		},
		evaluate: {
			checks: [{ name: "ok", run: () => true }],
			metrics: [{ name: "count", primary: true, run: () => 1 }],
		},
	});
	const resDisc = await validateProbeDefinition(customDisc);
	assert.deepEqual(resDisc.issues, []);
	assert.ok(
		resDisc.warnings.some(
			(w) =>
				w.code === "golden-alignment" &&
				w.message.includes(
					'no golden item has entityType "suite" required by stability.partition.of',
				),
		),
	);
});

test("H5 & ambiguous-primary-metric: non-ASCII/malformed {{var}} placeholders and multi-number primary metric warning", async () => {
	const wf = modernWorkflow({
		inferences: {
			unicodeOk: {
				agent: baseAgent,
				input: z.object({ имя: z.string() }),
				prompt: {
					template: "Проверь {{имя}} и {{допПоле}}",
					vars: { допПоле: () => "ok" },
				},
				output: z.object({ ok: z.boolean() }).strict(),
			},
			unicodeMissing: {
				agent: baseAgent,
				input: z.object({ x: z.string() }),
				prompt: {
					template: "Используй {{x}} и {{неизвестнаяПеременная}}",
				},
				output: z.object({ ok: z.boolean() }).strict(),
			},
		},
		build: (deps, { chain }) =>
			chain.andThen({
				id: "step",
				execute: async () => {
					void deps.unicodeOk;
					void deps.unicodeMissing;
					return { items: [] };
				},
			}),
	});
	const def = defineProbe({
		version: 1,
		workflow: wf,
		prepareInput: async () => ({ items: [] }),
		evaluate: {
			checks: [{ name: "ok", run: () => true }],
			metrics: [
				{
					name: "ambiguousCounts",
					primary: true,
					run: ({ result }) => ({
						kept: (result as { items: unknown[] }).items.length,
						dropped: 0,
					}),
				},
			],
		},
	});

	const res = await validateProbeDefinition(def);
	assert.equal(res.issues.length, 1);
	assert.equal(res.issues[0]?.code, "prompt-missing-var");
	assert.ok(res.issues[0]?.message.includes("неизвестнаяПеременная"));
	assert.ok(
		res.warnings.some(
			(w) =>
				w.code === "ambiguous-primary-metric" &&
				w.message.includes("kept, dropped"),
		),
	);

	// Setting headlineKey clears ambiguous-primary-metric
	const resolvedDef = defineProbe({
		version: 1,
		workflow: modernWorkflow(),
		prepareInput: async () => ({ items: [] }),
		evaluate: {
			checks: [{ name: "ok", run: () => true }],
			metrics: [
				{
					name: "countsWithKey",
					primary: true,
					headlineKey: "kept",
					run: () => ({ kept: 5, dropped: 2 }),
				},
			],
		},
	});
	const resClean = await validateProbeDefinition(resolvedDef);
	assert.deepEqual(resClean.warnings, []);
});

test("golden-alignment allows null golden field values when stability.fields uses withNullish('bothNullMatch', ...)", async () => {
	const def = defineProbe({
		version: 1,
		workflow: modernWorkflow(),
		prepareInput: async () => ({ items: [] }),
		stability: {
			identity: "slug",
			items: (result) =>
				(result as { items: Array<{ slug: string; minRub: number | null }> })
					.items,
			fields: {
				slug: exactMatcher(),
				minRub: withNullish("bothNullMatch", exactMatcher()),
			},
		},
		golden: {
			set: "nullable-pricing-golden",
			adapt: (payload: Record<string, unknown>, itemKey) => ({
				slug: typeof payload?.slug === "string" ? payload.slug : itemKey,
				minRub: typeof payload?.minRub === "number" ? payload.minRub : null,
			}),
		},
		evaluate: {
			checks: [{ name: "ok", run: () => true }],
			metrics: [],
		},
	});
	const res = await validateProbeDefinition(def, {
		loadGoldenSetRows: async () => [
			{
				item_key: "neg-control",
				payload_json: JSON.stringify({ slug: "neg-control", minRub: null }),
			},
			{
				item_key: "priced",
				payload_json: JSON.stringify({ slug: "priced", minRub: 4800 }),
			},
		],
	});
	assert.deepEqual(
		res.issues.filter((i) => i.code === "golden-alignment"),
		[],
	);
});
