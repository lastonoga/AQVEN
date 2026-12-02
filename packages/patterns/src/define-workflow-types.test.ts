import type { EmbedderInput, EmbeddingVectorCache } from "@aqven/matching";
import type { ProbeDefinition } from "@aqven/runtime";
import { z } from "zod";
import type { RunnableChain } from "../../runtime/src/runtime";
import { type DefinedWorkflow, defineWorkflow } from "./define-workflow";
import type { InferenceDefinition } from "./inference";
import { createWorkflowChain } from "./workflow";

/** Compile-only integration contract. This function is deliberately not run. */

type IsAny<T> = 0 extends 1 & T ? true : false;
type Not<T extends boolean> = T extends true ? false : true;
type Equal<Left, Right> = (<T>() => T extends Left ? 1 : 2) extends <
	T,
>() => T extends Right ? 1 : 2
	? (<T>() => T extends Right ? 1 : 2) extends <T>() => T extends Left ? 1 : 2
		? true
		: false
	: false;
type Assert<T extends true> = T;

const inputSchema = z.object({
	text: z.string(),
	count: z.number().optional(),
});
const resultSchema = z.object({ label: z.string() });
type Input = z.infer<typeof inputSchema>;

interface Deps {
	classify: InferenceDefinition<{ text: string }, { label: string }>;
}

function compileOnlyWorkflowDefinitions() {
	const workflow = defineWorkflow({
		id: "types.defined",
		name: "Typed definition",
		input: inputSchema,
		result: resultSchema,
		inferences: {},
		build: (deps: Deps, { chain, stability }) => {
			const classify: Deps["classify"] = deps.classify;
			const embedder: EmbedderInput | undefined = stability?.embedder;
			const cache: EmbeddingVectorCache | undefined = stability?.cache;
			const model: unknown =
				typeof embedder === "function"
					? embedder.model
					: embedder && "getModelName" in embedder
						? embedder.getModelName()
						: embedder?.modelId;
			void classify;
			void cache;
			void model;
			return chain.andThen({
				id: "read-input",
				execute: ({ data }) => {
					type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
					type DataIsExact = Assert<Equal<typeof data, Input>>;
					return { label: data.text };
				},
			});
		},
	});

	type InputSchemaIsExact = Assert<
		Equal<typeof workflow.input, typeof inputSchema | undefined>
	>;
	type ResultSchemaIsExact = Assert<
		Equal<typeof workflow.result, typeof resultSchema | undefined>
	>;
	const registryWorkflow: DefinedWorkflow<never> = workflow;
	const probe: ProbeDefinition = {
		id: "types.defined",
		version: 1,
		workflow,
	};

	const withoutSchemas = defineWorkflow({
		inferences: {},
		build: (_deps: Record<string, never>, { chain }) =>
			chain.andThen({
				id: "unknown-input",
				execute: ({ data }) => {
					type DefaultInputIsUnknown = Assert<Equal<typeof data, unknown>>;
					return data;
				},
			}),
	});
	type OptionalInputIsPreserved = Assert<
		Equal<typeof withoutSchemas.input, z.ZodUnknown | undefined>
	>;
	type OptionalResultIsPreserved = Assert<
		Equal<typeof withoutSchemas.result, z.ZodAny | undefined>
	>;

	const direct = createWorkflowChain({
		id: "types.direct-runnable",
		name: "Direct Runnable",
		input: inputSchema,
		result: resultSchema,
	}).andThen({
		id: "direct-result",
		execute: ({ data }) => ({ label: data.text }),
	});
	const runnable: RunnableChain = direct;
	// @ts-expect-error the erased boundary cannot safely accept arbitrary input
	void runnable.run({ text: "not a validated direct-chain call" });
	// @ts-expect-error the concrete native chain retains its declared input type
	void direct.run({ text: 1 });

	const configSchema = z.object({
		threshold: z.number().default(0.85),
		label: z.string().default("default"),
	});
	const configuredWorkflow = defineWorkflow({
		id: "types.configured",
		input: inputSchema,
		result: resultSchema,
		config: configSchema,
		inferences: {},
		build: (_deps, { chain, config }) => {
			type ConfigIsExact = Assert<
				Equal<typeof config, { threshold: number; label: string }>
			>;
			return chain.andThen({
				id: "read-config",
				execute: ({ data }) => ({
					label: `${config.label}:${data.text}:${config.threshold}`,
				}),
			});
		},
	});
	type ConfigSchemaExposed = Assert<
		Equal<typeof configuredWorkflow.config, typeof configSchema | undefined>
	>;

	return {
		probe,
		registryWorkflow,
		runnable,
		withoutSchemas,
		configuredWorkflow,
	};
}

void compileOnlyWorkflowDefinitions;
