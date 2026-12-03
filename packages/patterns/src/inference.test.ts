import assert from "node:assert/strict";
import { test } from "node:test";
import { withScope } from "@aqven/core";
import type { Agent } from "@voltagent/core";
import type { ModelMessage, UIMessage } from "ai";
import { z } from "zod";
import {
	allowedField,
	collectPromptVariables,
	defineAgent,
	defineInference,
	definePrompt,
	promptedEnum,
} from "./index";
import { exactlyCovers } from "./refine";

const POLICY = {
	concurrency: "sequential",
	concurrencyLimit: 1,
	retry: "none",
	maxRetries: 0,
} as const;

const coverSchema = z
	.object({
		decisions: z.array(z.object({ candidateId: z.string() })),
	})
	.check(
		exactlyCovers(
			(output) => output.decisions.map((decision) => decision.candidateId),
			() => ["a", "b"],
		),
	);

const invalidCover = {
	decisions: [{ candidateId: "a" }, { candidateId: "a" }],
};
const validCover = { decisions: [{ candidateId: "a" }, { candidateId: "b" }] };

function journalRecorder(events: Array<{ type: string; payload: unknown }>) {
	return {
		startStep: async () => "step",
		finishStep: async () => {},
		emit: async (_runId: string, type: string, payload: unknown) => {
			events.push({ type, payload });
		},
	};
}

function inTestScope<T>(
	events: Array<{ type: string; payload: unknown }>,
	run: () => T,
): T {
	return withScope(
		{ runId: "run-repair", policy: POLICY, journal: journalRecorder(events) },
		run,
	);
}

test("runDetailed repairs schema cover violations and aggregates every round", async () => {
	const prompts: string[] = [];
	const events: Array<{ type: string; payload: unknown }> = [];
	const agent = {
		generateText: async (prompt: string) => {
			prompts.push(prompt);
			const round = prompts.length;
			return {
				output: round === 1 ? invalidCover : validCover,
				usage: {
					inputTokens: 10,
					outputTokens: round,
					totalTokens: 10 + round,
					raw: { cost: round / 100 },
				},
				response: { modelId: `mock-${round}` },
				providerMetadata: { mock: { round } },
			};
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Original cover prompt",
		output: coverSchema,
	});

	const detailed = await inTestScope(events, () => inference.runDetailed({}));

	assert.deepEqual(detailed.output, validCover);
	assert.equal(prompts.length, 2);
	assert.equal(
		prompts[1]?.includes("Previous output was rejected by the validator"),
		true,
	);
	assert.match(prompts[1] ?? "", /Original cover prompt/);
	assert.match(prompts[1] ?? "", /duplicate reference: a/);
	assert.match(prompts[1] ?? "", /missing decision for: b/);
	assert.match(prompts[1] ?? "", /"candidateId":"a"/);
	assert.deepEqual(detailed.usage, {
		inputTokens: 20,
		outputTokens: 3,
		totalTokens: 23,
		raw: { cost: 0.03 },
	});
	assert.deepEqual(detailed.response, { modelId: "mock-2" });

	const retries = events.filter((event) => event.type === "llm_retry");
	assert.equal(retries.length, 1);
	const retry = retries[0]?.payload as {
		class: string;
		retryable: boolean;
		message: string;
		details: {
			repair: boolean;
			round: number;
			issuesCount: number;
			issuesTop: unknown;
		};
	};
	assert.equal(retry.class, "schema_validation");
	assert.equal(retry.retryable, true);
	assert.equal(typeof retry.message, "string");
	assert.equal(retry.details.repair, true);
	assert.equal(retry.details.round, 1);
	assert.equal(retry.details.issuesCount, 2);
	assert.deepEqual(retry.details.issuesTop, [
		{ code: "custom", path: "$", message: "duplicate reference: a" },
		{ code: "custom", path: "$", message: "missing decision for: b" },
	]);
});

test("runDetailed stops after two repair rounds when output stays invalid", async () => {
	let calls = 0;
	const events: Array<{ type: string; payload: unknown }> = [];
	const agent = {
		generateText: async () => {
			calls += 1;
			return { output: invalidCover, usage: { totalTokens: 1 } };
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Cover",
		output: coverSchema,
	});

	await assert.rejects(
		inTestScope(events, () => inference.runDetailed({})),
		(error: unknown) =>
			error instanceof z.ZodError &&
			error.issues.some((issue) => issue.message.includes("missing decision")),
	);
	assert.equal(calls, 3, "one initial generation plus exactly two repairs");
	assert.deepEqual(
		events
			.filter((event) => event.type === "llm_retry")
			.map(
				(event) =>
					(event.payload as { details: { round: number } }).details.round,
			),
		[1, 2],
	);
});

test("runDetailed does not repair timeout errors", async () => {
	let calls = 0;
	const events: Array<{ type: string; payload: unknown }> = [];
	const agent = {
		generateText: async () => {
			calls += 1;
			throw new Error("LLM call timed out after 10ms");
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Cover",
		output: coverSchema,
	});

	await assert.rejects(
		inTestScope(events, () => inference.runDetailed({})),
		/timed out/,
	);
	assert.equal(calls, 1);
	assert.equal(events.filter((event) => event.type === "llm_retry").length, 0);
});

test("repair maxRounds 0 disables schema repair", async () => {
	let calls = 0;
	const agent = {
		generateText: async () => {
			calls += 1;
			return { output: invalidCover };
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Cover",
		output: coverSchema,
		repair: { maxRounds: 0 },
	});

	await assert.rejects(inference.runDetailed({}), z.ZodError);
	assert.equal(calls, 1);
});

test("runDetailed repairs parse-class failures with the rejected raw text", async () => {
	const prompts: string[] = [];
	const events: Array<{ type: string; payload: unknown }> = [];
	const agent = {
		generateText: async (prompt: string) => {
			prompts.push(prompt);
			if (prompts.length === 1) {
				const error = new Error(
					"Invalid JSON returned by provider",
				) as Error & {
					text?: string;
					usage?: unknown;
				};
				error.text = '{"decisions":';
				error.usage = { inputTokens: 4, outputTokens: 2, totalTokens: 6 };
				throw error;
			}
			return {
				output: validCover,
				usage: { inputTokens: 6, outputTokens: 3, totalTokens: 9 },
			};
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Cover",
		output: coverSchema,
	});

	const detailed = await inTestScope(events, () => inference.runDetailed({}));
	assert.deepEqual(detailed.output, validCover);
	assert.match(prompts[1] ?? "", /\{"decisions":/);
	assert.deepEqual(detailed.usage, {
		inputTokens: 10,
		outputTokens: 5,
		totalTokens: 15,
	});
	const retry = events.find((event) => event.type === "llm_retry");
	assert.equal((retry?.payload as { class: string }).class, "parse");
	assert.equal(
		(retry?.payload as { details: { issuesCount: number } }).details
			.issuesCount,
		1,
	);
	assert.equal(
		/Valid targets/.test(prompts[1] ?? ""),
		false,
		"unparseable raw output cannot yield target hints",
	);
});

// --- Generic repair hints (owner @218; battle evidence matrix 0801 rep3 d61f0571).
// Fixture vocabulary is deliberately NOT the probe's (entryId/action retain/
// attach/discard/attachTo vs zoneId/keep/merge/drop/mergeInto): the hint
// heuristic must be structural, not a domain-literal lookup.

const repairEntrySchema = z
	.object({
		entryId: z.string(),
		action: z.enum(["retain", "attach", "discard"]),
		attachTo: z.string().optional(),
		label: z.string().optional(),
		note: z.string(),
	})
	.strict();
type RepairEntry = z.infer<typeof repairEntrySchema>;
const repairOutputSchema = z
	.object({ entries: z.array(repairEntrySchema) })
	.check(
		z.check((payload) => {
			const data = payload.value as { entries: RepairEntry[] };
			const byId = new Map(data.entries.map((entry) => [entry.entryId, entry]));
			data.entries.forEach((entry, index) => {
				if (entry.action === "retain" && !entry.label) {
					payload.issues.push({
						code: "custom",
						path: ["entries", index, "label"],
						message: `retain requires label: ${entry.entryId}`,
						input: data,
					});
				}
				if (entry.action !== "attach") return;
				const target = entry.attachTo ? byId.get(entry.attachTo) : undefined;
				if (!entry.attachTo || !target) {
					payload.issues.push({
						code: "custom",
						path: ["entries", index, "attachTo"],
						message: `attachTo references unknown entry: ${entry.attachTo ?? entry.entryId}`,
						input: data,
					});
				} else if (target.action === "discard") {
					payload.issues.push({
						code: "custom",
						path: ["entries", index, "attachTo"],
						message: `attachTo targets a discarded entry: ${entry.attachTo}`,
						input: data,
					});
				}
			});
		}),
	);

const stubbornInvalid = {
	entries: [
		{ entryId: "e1", action: "retain", label: "Alpha", note: "first" },
		{ entryId: "e2", action: "attach", attachTo: "e3", note: "second" },
		{ entryId: "e3", action: "discard", note: "third" },
	],
};
const stubbornFixed = {
	entries: [
		{ entryId: "e1", action: "retain", label: "Alpha", note: "first" },
		{ entryId: "e2", action: "attach", attachTo: "e1", note: "second" },
		{ entryId: "e3", action: "discard", note: "third" },
	],
};

test("stubborn model repeats the invalid reference until the repair prompt lists valid alternatives", async () => {
	const prompts: string[] = [];
	const events: Array<{ type: string; payload: unknown }> = [];
	// Deterministic stubborn model: returns byte-identical invalid output every round
	// UNLESS the prompt carries the derived valid-target list (not merely the
	// raw previous output, which also contains "e1").
	const agent = {
		generateText: async (prompt: string) => {
			prompts.push(prompt);
			const seesAlternatives = /Valid targets \(action=retain\): e1/.test(
				prompt,
			);
			return {
				output: seesAlternatives ? stubbornFixed : stubbornInvalid,
				usage: { totalTokens: 1 },
			};
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Reference prompt",
		output: repairOutputSchema,
	});

	const detailed = await inTestScope(events, () => inference.runDetailed({}));

	assert.deepEqual(detailed.output, stubbornFixed);
	assert.equal(prompts.length, 2, "fixed in repair round 1, budget intact");
	assert.match(prompts[1] ?? "", /Valid targets \(action=retain\): e1/);
	assert.match(
		prompts[1] ?? "",
		/Target e3 currently has action=discard \(rejected target state\)/,
	);
	assert.match(
		prompts[1] ?? "",
		/If no suitable target exists, switch action of this entry to retain/,
	);
	assert.match(
		prompts[1] ?? "",
		/When switching action, also populate the retention entry fields: label/,
	);
	assert.match(
		prompts[1] ?? "",
		/Fix ONLY the listed validation errors with minimal edits/,
	);
	assert.match(
		prompts[1] ?? "",
		/byte-for-byte identical to the previous output/,
	);
	// Minimal change: only the offending reference differs from the rejected output.
	assert.deepEqual(stubbornFixed.entries[0], stubbornInvalid.entries[0]);
	assert.deepEqual(stubbornFixed.entries[2], stubbornInvalid.entries[2]);
	assert.equal(stubbornFixed.entries[1]?.attachTo, "e1");
	assert.equal(stubbornInvalid.entries[1]?.attachTo, "e3");
	assert.equal(events.filter((event) => event.type === "llm_retry").length, 1);
});

test("repair hint names an absent target and still lists retention alternatives", async () => {
	const prompts: string[] = [];
	const invalid = {
		entries: [
			{ entryId: "e1", action: "retain", label: "Alpha", note: "first" },
			{ entryId: "e2", action: "attach", attachTo: "ghost", note: "second" },
		],
	};
	const fixed = {
		entries: [
			{ entryId: "e1", action: "retain", label: "Alpha", note: "first" },
			{ entryId: "e2", action: "attach", attachTo: "e1", note: "second" },
		],
	};
	const agent = {
		generateText: async (prompt: string) => {
			prompts.push(prompt);
			return {
				output: prompts.length === 1 ? invalid : fixed,
				usage: { totalTokens: 1 },
			};
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Reference prompt",
		output: repairOutputSchema,
	});

	await inference.runDetailed({});

	assert.match(
		prompts[1] ?? "",
		/Target ghost is absent from the array entries/,
	);
	assert.match(prompts[1] ?? "", /Valid targets \(action=retain\): e1/);
});

test("repair hint without any retention entry falls back to switching the marker, never lists the entry itself", async () => {
	const prompts: string[] = [];
	const invalid = {
		entries: [
			{ entryId: "e1", action: "attach", attachTo: "e2", note: "first" },
			{ entryId: "e2", action: "discard", note: "second" },
			{ entryId: "e3", action: "discard", note: "third" },
		],
	};
	const fixed = {
		entries: [
			{ entryId: "e1", action: "retain", label: "Alpha", note: "first" },
			{ entryId: "e2", action: "discard", note: "second" },
			{ entryId: "e3", action: "discard", note: "third" },
		],
	};
	const agent = {
		generateText: async (prompt: string) => {
			prompts.push(prompt);
			return {
				output: prompts.length === 1 ? invalid : fixed,
				usage: { totalTokens: 1 },
			};
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Reference prompt",
		output: repairOutputSchema,
	});

	await inference.runDetailed({});

	assert.match(prompts[1] ?? "", /No valid targets exist in the array/);
	assert.match(
		prompts[1] ?? "",
		/If no suitable target exists, switch this entry's marker to a retention marker/,
	);
	assert.equal(
		/Valid targets \(/.test(prompts[1] ?? ""),
		false,
		"no fabricated target list when no retention marker exists",
	);
});

test("non-reference issues get no target hint", async () => {
	const prompts: string[] = [];
	const invalid = {
		entries: [{ entryId: "e1", action: "retain", note: "first" }],
	};
	const fixed = {
		entries: [
			{ entryId: "e1", action: "retain", label: "Alpha", note: "first" },
		],
	};
	const agent = {
		generateText: async (prompt: string) => {
			prompts.push(prompt);
			return {
				output: prompts.length === 1 ? invalid : fixed,
				usage: { totalTokens: 1 },
			};
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Reference prompt",
		output: repairOutputSchema,
	});

	await inference.runDetailed({});

	assert.match(prompts[1] ?? "", /retain requires label: e1/);
	assert.equal(/Valid targets/.test(prompts[1] ?? ""), false);
	assert.equal(/Requirement:/.test(prompts[1] ?? ""), false);
});

test("identical hint lines are emitted once across issues (no prompt bloat)", async () => {
	const prompts: string[] = [];
	const invalid = {
		entries: [
			{ entryId: "e1", action: "retain", label: "Alpha", note: "first" },
			{ entryId: "e2", action: "attach", attachTo: "e4", note: "second" },
			{ entryId: "e3", action: "attach", attachTo: "e4", note: "third" },
			{ entryId: "e4", action: "discard", note: "fourth" },
		],
	};
	const fixed = {
		entries: [
			{ entryId: "e1", action: "retain", label: "Alpha", note: "first" },
			{ entryId: "e2", action: "attach", attachTo: "e1", note: "second" },
			{ entryId: "e3", action: "attach", attachTo: "e1", note: "third" },
			{ entryId: "e4", action: "discard", note: "fourth" },
		],
	};
	const agent = {
		generateText: async (prompt: string) => {
			prompts.push(prompt);
			return {
				output: prompts.length === 1 ? invalid : fixed,
				usage: { totalTokens: 1 },
			};
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Reference prompt",
		output: repairOutputSchema,
	});

	await inference.runDetailed({});

	const feedback = prompts[1] ?? "";
	assert.equal(
		(feedback.match(/Valid targets \(action=retain\): e1/g) ?? []).length,
		1,
		"the shared target list appears exactly once",
	);
	assert.match(feedback, /Requirement: attachTo of entry \[1\]/);
	assert.match(feedback, /Requirement: attachTo of entry \[2\]/);
});

test("healthy first-round output is byte-identical: no repair section in the prompt", async () => {
	const prompts: string[] = [];
	const agent = {
		generateText: async (prompt: string) => {
			prompts.push(prompt);
			return {
				output: validCover,
				usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
				response: { modelId: "mock-healthy" },
				providerMetadata: { mock: { round: 1 } },
			};
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Healthy cover prompt",
		output: coverSchema,
	});

	const detailed = await inference.runDetailed({});

	assert.deepEqual(detailed.output, validCover);
	assert.equal(prompts.length, 1);
	assert.equal(prompts[0], "Healthy cover prompt");
	assert.deepEqual(detailed.usage, {
		inputTokens: 5,
		outputTokens: 2,
		totalTokens: 7,
	});
	assert.deepEqual(detailed.response, { modelId: "mock-healthy" });
	assert.deepEqual(detailed.providerMetadata, { mock: { round: 1 } });
});

test("messages preserve history and append repair feedback", async () => {
	const calls: unknown[] = [];
	const agent = {
		generateText: async (input: unknown) => {
			calls.push(input);
			return {
				output: calls.length === 1 ? invalidCover : validCover,
				usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
			};
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "unused base prompt",
		output: coverSchema,
	});
	const history: UIMessage[] = [
		{ id: "initial", role: "user", parts: [{ type: "text", text: "initial" }] },
		{
			id: "writer",
			role: "assistant",
			parts: [{ type: "text", text: "draft" }],
		},
	];
	const result = await inference.run({}, { messages: [...history] });
	assert.deepEqual(result, validCover);
	assert.deepEqual(calls[0], history);
	const repair = calls[1] as unknown as Array<{
		role: string;
		parts: Array<{ text: string }>;
	}>;
	assert.deepEqual(repair.slice(0, 2), history);
	assert.equal(repair.at(-1)?.role, "user");
	assert.match(
		repair.at(-1)?.parts[0]?.text ?? "",
		/Previous output was rejected by the validator/,
	);
});

test("history option appends the inference's own prompt, prompted enums, and allowed sets", async () => {
	const calls: unknown[] = [];
	const agent = {
		generateText: async (input: unknown) => {
			calls.push(input);
			return {
				output: { decisions: [{ candidateId: "a" }, { candidateId: "b" }] },
				usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
			};
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Critic turn prompt",
		output: coverSchema,
	});
	const history: UIMessage[] = [
		{ id: "initial", role: "user", parts: [{ type: "text", text: "task" }] },
		{
			id: "writer-0",
			role: "user",
			parts: [{ type: "text", text: '{"draft":true}' }],
		},
	];
	await inference.run({}, { history });
	const sent = calls[0] as Array<{
		id: string;
		role: string;
		parts: Array<{ text: string }>;
	}>;
	assert.deepEqual(sent.slice(0, 2), history);
	assert.equal(sent.length, 3);
	assert.equal(sent[2]?.role, "user");
	assert.equal(sent[2]?.parts[0]?.text, "Critic turn prompt");
});

test("withOverrides changes declarative fields and keeps the instrumented agent", async () => {
	const prompts: string[] = [];
	const agent = {
		generateText: async (input: unknown) => {
			prompts.push(input as string);
			return { output: validCover, usage: { totalTokens: 1 } };
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "initial",
		output: coverSchema,
	});
	const overridden = inference.withOverrides({
		prompt: () => "revision",
		callOptions: { temperature: 0 },
	});
	await overridden.run({});
	assert.deepEqual(prompts, ["revision"]);
	assert.equal(overridden.agent, agent);
	assert.deepEqual(overridden.callOptions, { temperature: 0 });
});

test("defineAgent returns immutable config with .with() cloning and non-enumerable .with", () => {
	const base = defineAgent({
		name: "base-agent",
		model: "openai/gpt-4o-mini",
		instructions: "Classify items cleanly.",
		providerOptions: { vendor: { mode: "strict" } },
		callDefaults: { temperature: 0, maxOutputTokens: 512 },
	});
	assert.throws(() => {
		(base as { name: string }).name = "mutated";
	});
	assert.equal(Object.keys(base).includes("with"), false);

	const derived = base.with({
		name: "derived-agent",
		callDefaults: { temperature: 0.2 },
	});
	assert.equal(derived.name, "derived-agent");
	assert.equal(derived.instructions, "Classify items cleanly.");
	assert.deepEqual(derived.callDefaults, {
		temperature: 0.2,
		maxOutputTokens: 512,
	});
	assert.deepEqual(base.callDefaults, {
		temperature: 0,
		maxOutputTokens: 512,
	});
});

test("definePrompt infers ExtractVariableNames and preserves .build, .requiredKeys, .template", () => {
	const prompt = definePrompt({
		template: "Item {{id}}: {{label}}",
		vars: {
			id: (input: { id: string; label: string }) => input.id,
			label: (input: { id: string; label: string }) => input.label,
		},
	});
	assert.deepEqual(prompt.requiredKeys, ["id", "label"]);
	assert.deepEqual(collectPromptVariables("A {{x}} B {{y}} C {{x}}"), [
		"x",
		"y",
	]);
	assert.equal(
		prompt.build({ id: "i1", label: "alpha" }),
		'Item "i1": "alpha"',
	);
	assert.equal(prompt.template({ id: "i2", label: "beta" }), "Item i2: beta");

	// Compile-time ExtractVariableNames check:
	void definePrompt({
		template: "Item {{id}}: {{label}}",
		// @ts-expect-error missing placeholder key `label`
		vars: { id: (i: { id: string }) => i.id },
	});
});

test("1-arg declarative defineInference supports agent config, inline template, validate, .with(), and stepRowId journaling", async () => {
	const baseAgent = defineAgent({
		name: "classifier",
		model: "openai/gpt-4o-mini",
		instructions: "Return category decisions.",
	});
	const inputSchema = z.object({
		itemId: z.string(),
		options: z.array(z.string()),
	});
	const outputSchema = z.object({
		selectedId: allowedField("optionId"),
		score: z.number(),
	});

	const declared = defineInference({
		id: "classify-item",
		agent: baseAgent,
		input: inputSchema,
		prompt: { template: "Pick one for {{itemId}} from {{options}}" },
		allowedSets: {
			optionId: (input) => input.options,
		},
		output: outputSchema,
		maxRounds: 1,
		validate: ({ output, input }) =>
			output.score < 0
				? [
						{
							path: ["score"],
							message: `score must be non-negative for ${input.itemId}`,
						},
					]
				: [],
	});

	const variant = declared.with({
		agent: baseAgent.with({ name: "classifier-v2" }),
	});
	assert.equal((variant.agent as { name: string }).name, "classifier-v2");
	assert.equal((declared.agent as { name: string }).name, "classifier");

	const prompts: string[] = [];
	const events: Array<{ type: string; payload: unknown }> = [];
	let attempts = 0;
	const mockCtx = {
		agent: () =>
			({
				generateText: async (prompt: string) => {
					prompts.push(prompt);
					attempts += 1;
					return {
						output: {
							selectedId: "opt-a",
							score: attempts === 1 ? -1 : 1,
						},
						usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
					};
				},
			}) as unknown as Agent,
	};

	const materialized = defineInference(mockCtx, variant);
	const output = await withScope(
		{
			runId: "run-step-row",
			stepRowId: "step-row-42",
			stage: "classify",
			itemKey: "item-1",
			policy: POLICY,
			journal: journalRecorder(events),
		},
		() =>
			materialized.run({
				itemId: "item-1",
				options: ["opt-a", "opt-b"],
			}),
	);

	assert.deepEqual(output, { selectedId: "opt-a", score: 1 });
	assert.equal(attempts, 2);
	assert.match(prompts[0] ?? "", /Pick one for "item-1"/);
	assert.match(prompts[1] ?? "", /score must be non-negative for item-1/);

	const allowedEvent = events.find((e) => e.type === "allowed_sets")
		?.payload as { stepRowId?: string };
	assert.equal(allowedEvent?.stepRowId, "step-row-42");

	const retryEvent = events.find((e) => e.type === "llm_retry")?.payload as {
		stepRowId?: string;
	};
	assert.equal(retryEvent?.stepRowId, "step-row-42");
});

test("1-arg defineInference + defineInference(ctx, spec) runs validate EXACTLY ONCE per parse", async () => {
	let validateCalls = 0;
	const declared = defineInference({
		agent: defineAgent({
			name: "once-agent",
			model: "openai/gpt-4o-mini",
			instructions: "Check.",
		}),
		input: z.object({ id: z.string() }),
		prompt: { template: "Check {{id}}" },
		output: z.object({ ok: z.boolean() }),
		validate: () => {
			validateCalls += 1;
			return [];
		},
	});
	const withVariant = declared.with({ callOptions: { temperature: 0 } });
	const mockCtx = {
		agent: () =>
			({
				generateText: async () => ({
					output: { ok: true },
					usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
				}),
			}) as unknown as Agent,
	};

	const materialized = defineInference(mockCtx, declared);
	await materialized.run({ id: "x1" });
	assert.equal(validateCalls, 1);

	validateCalls = 0;
	const materializedVariant = defineInference(mockCtx, withVariant);
	await materializedVariant.run({ id: "x2" });
	assert.equal(validateCalls, 1);
});

test("defineAgent.with recursively deep-merges plain objects in providerOptions and callDefaults while preserving override semantics", () => {
	const hookA = () => {};
	const hookB = () => {};
	const base = defineAgent({
		name: "base",
		model: "openai/gpt-4o-mini",
		instructions: "Base",
		providerOptions: {
			openrouter: {
				provider: { order: ["anthropic", "openai"], allow_fallbacks: false },
				reasoning: { effort: "low", max_tokens: 100 },
			},
		},
		callDefaults: {
			temperature: 0,
			nested: { keep: true, level: "low" },
			tags: ["a", "b"],
		},
		hooks: { onStart: hookA } as never,
	});

	const derived = base.with({
		providerOptions: {
			openrouter: {
				reasoning: { effort: "high" },
			},
		},
		callDefaults: {
			nested: { level: "high" },
			tags: ["c"],
		},
		hooks: { onEnd: hookB } as never,
	});

	assert.deepEqual(derived.providerOptions, {
		openrouter: {
			provider: { order: ["anthropic", "openai"], allow_fallbacks: false },
			reasoning: { effort: "high", max_tokens: 100 },
		},
	});
	assert.deepEqual(base.providerOptions, {
		openrouter: {
			provider: { order: ["anthropic", "openai"], allow_fallbacks: false },
			reasoning: { effort: "low", max_tokens: 100 },
		},
	});
	assert.deepEqual(derived.callDefaults, {
		temperature: 0,
		nested: { keep: true, level: "high" },
		tags: ["c"],
	});
	assert.deepEqual(derived.hooks, { onStart: hookA, onEnd: hookB });
});

test("InferenceSpec.messages supports multimodal ModelMessage[] with schema validation, repair loop, allowed_sets, and hooks", async () => {
	const recordedCalls: Array<{
		input: unknown;
		options: Record<string, unknown>;
	}> = [];
	const events: Array<{ type: string; payload: unknown }> = [];
	const hookCalls: string[] = [];

	const modeEnum = promptedEnum("mode", [
		{ value: "indoor", description: "Indoor facility" },
		{ value: "outdoor", description: "Outdoor facility" },
	]);
	const inputSchema = z.object({
		imageBase64: z.string(),
		candidates: z.array(z.string()),
	});
	const outputSchema = z.object({
		zoneId: allowedField("zoneId"),
		mode: modeEnum.schema,
		confidence: z.number().min(0),
	});

	const declared = defineInference({
		id: "vision-classify",
		agent: defineAgent({
			name: "vision-agent",
			model: "openai/gpt-4o-mini",
			instructions: "Classify image.",
			hooks: {
				onStart: () => {
					hookCalls.push("start");
				},
			},
		}),
		input: inputSchema,
		prompt: { template: "Classify image against candidates {{candidates}}" },
		messages: (input, renderedPrompt) => [
			{
				role: "user",
				content: [
					{ type: "text", text: renderedPrompt },
					{
						type: "image",
						image: Buffer.from(input.imageBase64, "base64"),
						mediaType: "image/png",
					},
				],
			},
		],
		allowedSets: {
			zoneId: (input) => input.candidates,
		},
		output: outputSchema,
		repair: { maxRounds: 1 },
	});

	let callCount = 0;
	const mockCtx = {
		agent: (cfg: { hooks?: unknown }) =>
			({
				generateText: async (
					input: unknown,
					options: Record<string, unknown>,
				) => {
					(cfg.hooks as { onStart?: () => void } | undefined)?.onStart?.();
					recordedCalls.push({ input, options });
					callCount += 1;
					return {
						output:
							callCount === 1
								? { zoneId: "z1", mode: "indoor", confidence: -1 }
								: { zoneId: "z1", mode: "indoor", confidence: 0.9 },
						usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
					};
				},
			}) as unknown as Agent,
	};

	const materialized = defineInference(mockCtx, declared);
	const result = await inTestScope(events, () =>
		materialized.run({
			imageBase64: "AQID",
			candidates: ["z1", "z2"],
		}),
	);

	assert.deepEqual(result, { zoneId: "z1", mode: "indoor", confidence: 0.9 });
	assert.equal(callCount, 2);
	assert.deepEqual(hookCalls, ["start", "start"]);

	const firstMessages = recordedCalls[0]?.input as ModelMessage[];
	assert.equal(firstMessages.length, 1);
	assert.equal(firstMessages[0]?.role, "user");
	assert.equal(Array.isArray(firstMessages[0]?.content), true);
	const firstParts = firstMessages[0]?.content as Array<{
		type: string;
		text?: string;
	}>;
	assert.equal(firstParts[0]?.type, "text");
	assert.match(firstParts[0]?.text ?? "", /Classify image against candidates/);
	assert.match(firstParts[0]?.text ?? "", /Input data format:/);
	assert.match(firstParts[0]?.text ?? "", /Indoor facility/);
	assert.match(firstParts[0]?.text ?? "", /zoneId: z1, z2/);
	assert.equal(firstParts[1]?.type, "image");

	const repairMessages = recordedCalls[1]?.input as ModelMessage[];
	assert.equal(repairMessages.length, 2);
	assert.equal(repairMessages[1]?.role, "user");
	assert.equal(typeof repairMessages[1]?.content, "string");
	assert.match(
		String(repairMessages[1]?.content ?? ""),
		/Previous output was rejected by the validator/,
	);

	const allowedEvent = events.find((e) => e.type === "allowed_sets");
	assert.ok(allowedEvent);
	assert.deepEqual((allowedEvent.payload as { sets: unknown }).sets, {
		zoneId: ["z1", "z2"],
	});
});

test("definePrompt allows omitting vars matching input keys and preserves declaredVarKeys on inline prompts", () => {
	type PromptInput = { id: string; label: string; extra: number };
	const autoPrompt = definePrompt<PromptInput>({
		template: "Item {{id}}: {{label}}",
	});
	assert.equal(
		autoPrompt.build({ id: "i1", label: "alpha", extra: 1 }),
		'Item "i1": "alpha"',
	);
	assert.deepEqual(autoPrompt.declaredVarKeys, []);
	assert.deepEqual(Object.keys(autoPrompt.vars), []);

	const partialPrompt = definePrompt<PromptInput>({
		template: "Item {{id}}: {{computed}}",
		vars: {
			computed: (i) => i.extra * 2,
		},
	});
	assert.equal(
		partialPrompt.build({ id: "i2", label: "beta", extra: 3 }),
		'Item "i2": 6',
	);
	assert.deepEqual(partialPrompt.declaredVarKeys, ["computed"]);

	// Compile-time check: non-input key still requires explicit var when Template is inferred
	void definePrompt({
		template: "Item {{id}}: {{missingKey}}",
		// @ts-expect-error missingKey is not in vars
		vars: { id: (i: { id: string }) => i.id },
	});

	const declaredInline = defineInference({
		agent: defineAgent({
			name: "inline-agent",
			model: "openai/gpt-4o-mini",
			instructions: "Test",
		}),
		input: z.object({ foo: z.string() }),
		prompt: {
			template: "Hello {{foo}} {{typoKey}}",
			vars: { foo: (i) => i.foo },
		},
		output: z.object({ ok: z.boolean() }),
	});
	const bundle = declaredInline.prompt as {
		declaredVarKeys?: readonly string[];
		vars?: Record<string, unknown>;
	};
	assert.deepEqual(bundle.declaredVarKeys, ["foo"]);
	assert.deepEqual(Object.keys(bundle.vars ?? {}), ["foo"]);
});

test("allowed_sets journal event preserves raw selector arrays including duplicates", async () => {
	const events: Array<{ type: string; payload: unknown }> = [];
	const inference = defineInference({
		agent: {
			generateText: async () => ({
				output: { choice: "a" },
				usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
			}),
		} as unknown as Agent,
		prompt: () => "Pick one",
		allowedSets: {
			choice: () => ["a", "a", "b"],
		},
		output: z.object({ choice: allowedField("choice") }),
	});

	await inTestScope(events, () => inference.run({}));
	const allowedEvent = events.find((e) => e.type === "allowed_sets")
		?.payload as { sets?: Record<string, string[]> };
	assert.deepEqual(allowedEvent?.sets, { choice: ["a", "a", "b"] });
});

test("runDetailed performs 1 clean retry on finishReason=length without repair feedback", async () => {
	const prompts: string[] = [];
	const events: Array<{ type: string; payload: unknown }> = [];
	const agent = {
		generateText: async (prompt: string) => {
			prompts.push(prompt);
			if (prompts.length === 1) {
				throw Object.assign(
					new Error(
						"Structured output was requested but no final output was generated (finishReason: length). Ensure the model emits a final response that matches the requested output schema.",
					),
					{
						usage: {
							inputTokens: 100,
							outputTokens: 49152,
							totalTokens: 49252,
							raw: { cost: 0.03 },
						},
					},
				);
			}
			return {
				output: validCover,
				usage: {
					inputTokens: 100,
					outputTokens: 500,
					totalTokens: 600,
					raw: { cost: 0.01 },
				},
			};
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Original cover prompt",
		output: coverSchema,
	});

	const detailed = await inTestScope(events, () => inference.runDetailed({}));
	assert.deepEqual(detailed.output, validCover);
	assert.equal(prompts.length, 2);
	assert.equal(
		prompts[1],
		prompts[0],
		"clean retry must keep the exact original prompt without repair feedback",
	);
	assert.deepEqual(detailed.usage, {
		inputTokens: 200,
		outputTokens: 49652,
		totalTokens: 49852,
		raw: { cost: 0.04 },
	});
	const retries = events.filter((e) => e.type === "llm_retry");
	assert.equal(retries.length, 1);
	assert.deepEqual(retries[0]?.payload, {
		class: "truncated",
		retryable: true,
		message:
			"[truncated] Structured output was requested but no final output was generated (finishReason: length). Ensure the model emits a final response that matches the requested output schema.",
		stage: undefined,
		itemKey: undefined,
		stepRowId: null,
		attempt: 1,
		maxRetries: 1,
		retryBudget: "bounded",
		details: {
			repair: false,
			round: 1,
		},
	});
});

test("runDetailed stops after 1 truncated retry when finishReason=length persists", async () => {
	let calls = 0;
	const events: Array<{ type: string; payload: unknown }> = [];
	const agent = {
		generateText: async () => {
			calls += 1;
			throw Object.assign(new Error("No object generated: hit token limit"), {
				name: "AI_NoObjectGeneratedError",
				finishReason: "length",
			});
		},
	} as unknown as Agent;
	const inference = defineInference({
		agent,
		prompt: () => "Cover",
		output: coverSchema,
	});

	await assert.rejects(
		inTestScope(events, () => inference.runDetailed({})),
		/hit token limit/,
	);
	assert.equal(calls, 2, "one initial call plus one clean truncated retry");
	assert.equal(events.filter((e) => e.type === "llm_retry").length, 1);
});

test("truncated retry respects retry.truncated=0 and agent retryPolicy=none / maxRetries=0", async () => {
	let specCalls = 0;
	const noRetryInference = defineInference({
		agent: {
			generateText: async () => {
				specCalls += 1;
				throw Object.assign(new Error("truncated"), { finishReason: "length" });
			},
		} as unknown as Agent,
		prompt: () => "Cover",
		output: coverSchema,
		retry: { truncated: 0 },
	});
	await assert.rejects(
		inTestScope([], () => noRetryInference.run({})),
		/truncated/,
	);
	assert.equal(specCalls, 1);

	let agentCalls = 0;
	const agentNoRetry = defineInference(
		{
			agent: () =>
				({
					generateText: async () => {
						agentCalls += 1;
						throw Object.assign(new Error("truncated"), {
							finishReason: "length",
						});
					},
				}) as unknown as Agent,
		},
		{
			agent: defineAgent({
				name: "no-retry-agent",
				model: "mock",
				instructions: "Test",
				retryPolicy: "none",
			}),
			prompt: () => "Cover",
			output: coverSchema,
		},
	);
	await assert.rejects(
		inTestScope([], () => agentNoRetry.run({})),
		/truncated/,
	);
	assert.equal(agentCalls, 1);

	let zeroMaxCalls = 0;
	const agentZeroMax = defineInference(
		{
			agent: () =>
				({
					generateText: async () => {
						zeroMaxCalls += 1;
						throw Object.assign(new Error("truncated"), {
							finishReason: "length",
						});
					},
				}) as unknown as Agent,
		},
		{
			agent: defineAgent({
				name: "zero-max-agent",
				model: "mock",
				instructions: "Test",
				maxRetries: 0,
			}),
			prompt: () => "Cover",
			output: coverSchema,
		},
	);
	await assert.rejects(
		inTestScope([], () => agentZeroMax.run({})),
		/truncated/,
	);
	assert.equal(zeroMaxCalls, 1);
});
