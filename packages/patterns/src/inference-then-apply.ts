import { PatternExecutionError } from "./errors";
import type { InferenceDefinition } from "./inference";

/**
 * @deprecated Use `chain.andAgent({ id, inference, input?, map? })` instead.
 *
 * Public/private split as a first-class step: the LLM sees only the
 * projection, the deterministic apply sees the full input.
 */
export function inferenceThenApply<
	FullInput,
	JobInput,
	LlmOutput,
	Result,
>(config: {
	id: string;
	pattern?: string;
	inference: InferenceDefinition<JobInput, LlmOutput>;
	/** Full input → the compact view the LLM receives. */
	project: (input: FullInput) => JobInput;
	/** LLM output + FULL input → the step result (deterministic). */
	apply: (output: LlmOutput, input: FullInput) => Result | Promise<Result>;
}) {
	return {
		id: config.id,
		pattern: config.pattern ?? "task",
		execute: async ({ data }: { data: FullInput }) => {
			const output = await config.inference.run(config.project(data));
			return config.apply(output, data);
		},
	};
}

/**
 * Typed access to an earlier step's output — the supported replacement for
 * `getStepData?.("step-id")?.output as T` (stringly-typed id + unchecked
 * cast). Throws with the step id when the output is absent.
 */
export function stepOutput<T>(
	getStepData:
		| ((stepId: string) => { output?: unknown } | undefined)
		| undefined,
	stepId: string,
): T {
	const output = getStepData?.(stepId)?.output;
	if (output === undefined) {
		throw new PatternExecutionError(`step "${stepId}" produced no output`);
	}
	return output as T;
}
