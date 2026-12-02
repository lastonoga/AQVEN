import type { InferenceDefinition } from "./inference";

/**
 * Pattern: repair — a workflow-level loop over VoltAgent's andDoUntil.
 * run → validate → feedback turn, until valid or maxAttempts. Each iteration
 * is a journaled workflow step (visible in `steps` and in the UI graph),
 * unlike a hidden function loop inside an inference call.
 *
 * The loop's state/history is explicit in the workflow data:
 * { attempt, previous, error, output } — every iteration carries the
 * rejected output and the rejection reason into the feedback prompt.
 */

export interface RepairContext<I, O> {
	input: I;
	previous: O;
	/** What the validator rejected in the previous output. */
	error: string;
	attempt: number;
}

export interface RepairState<I, O> {
	input: I;
	attempt: number;
	previous?: O;
	error?: string;
	output?: O;
}

export function repair<I, O>(config: {
	id: string;
	purpose?: string;
	/** The inference repaired per iteration (feedback prompt on retries). */
	infer: InferenceDefinition<I, O>;
	/** Where the input lives in the workflow data. */
	input: (data: Record<string, unknown>) => I;
	/** Returns a rejection reason, or undefined when the output is valid. */
	validate: (output: O, input: I) => string | undefined;
	maxAttempts?: number;
	/** Feedback turn prompt; default carries previous output + reason. */
	feedback?: (ctx: RepairContext<I, O>) => string;
}) {
	const maxAttempts = config.maxAttempts ?? 3;
	return {
		id: config.id,
		purpose: config.purpose,
		platformGraph: { pattern: "repair" },
		step: {
			id: `${config.id}-iterate`,
			type: "func",
			execute: async ({ data }: { data: Record<string, unknown> }) => {
				const state = data as unknown as RepairState<I, O>;
				const input = config.input(data);
				const attempt = (state.attempt ?? 0) + 1;
				const promptOverride =
					attempt > 1
						? (config.feedback?.({
								input,
								previous: state.previous as O,
								error: state.error as string,
								attempt,
							}) ??
							`${config.infer.prompt(input)}\n\nPrevious attempt was rejected:\n${JSON.stringify(state.previous)}\nReason: ${state.error}\nFix it and return a corrected object.`)
						: undefined;
				const output = await config.infer.run(input, { promptOverride });
				const rejection = config.validate(output, input);
				return {
					...state,
					attempt,
					previous: output,
					error: rejection,
					output: rejection === undefined ? output : state.output,
				};
			},
		},
		condition: ({ data }: { data: Record<string, unknown> }) => {
			const state = data as unknown as RepairState<I, O>;
			return state.error === undefined || (state.attempt ?? 0) >= maxAttempts;
		},
	};
}

/** Residual rejection after the loop exhausted — for checks/evaluate. */
export function repairFailed<O>(state: RepairState<unknown, O>): boolean {
	return state.error !== undefined;
}
