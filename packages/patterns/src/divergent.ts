import {
	PatternConfigError,
	PatternContractError,
	PatternExecutionError,
} from "./errors";
import type { InferenceDefinition, InferenceRunOptions } from "./inference";

// biome-ignore lint/suspicious/noExplicitAny: erased only at the heterogeneous engine boundary
type AnyInput = any;
// biome-ignore lint/suspicious/noExplicitAny: erased only at the heterogeneous engine boundary
type AnyOutput = any;

type WriterInput<TData> = 0 extends 1 & TData ? TData : Readonly<TData>;

export interface DivergentWriterContext<TData> {
	data: WriterInput<TData>;
}

export interface DivergentWriter<TData, I, O, Id extends string = string> {
	id: Id;
	inference: InferenceDefinition<I, O>;
	/** Pure selector: derive I without mutating the shared divergence input.
	 * Optional when a shared top-level `input` selector is provided on `andDivergent`. */
	input?: (context: DivergentWriterContext<TData>) => I;
	/** Pure selector: derive independent call options without mutating data. */
	runOptions?: (
		context: DivergentWriterContext<TData>,
	) => InferenceRunOptions | undefined;
}

type ErasedWriter<TData> = DivergentWriter<TData, AnyInput, AnyOutput>;
export type WriterTuple<TData> = readonly [
	ErasedWriter<TData>,
	ErasedWriter<TData>,
	...ErasedWriter<TData>[],
];

export type DivergentWriterHelper<TData, TSharedInput = never> = [
	TSharedInput,
] extends [never]
	? <I, O, const Id extends string>(
			writer: Omit<DivergentWriter<TData, I, O, Id>, "input"> & {
				input: (context: DivergentWriterContext<TData>) => NoInfer<I>;
			},
		) => DivergentWriter<TData, I, O, Id>
	: <I, O, const Id extends string>(
			writer: Omit<DivergentWriter<TData, I, O, Id>, "input"> &
				([TSharedInput] extends [I]
					? {
							input?: (context: DivergentWriterContext<TData>) => NoInfer<I>;
						}
					: {
							input: (context: DivergentWriterContext<TData>) => NoInfer<I>;
						}),
		) => DivergentWriter<TData, I, O, Id>;

export interface DivergentConfig<
	TData = unknown,
	Writers extends WriterTuple<TData> = WriterTuple<TData>,
	TSharedInput = never,
> {
	id: string;
	/** Optional shared pure input selector inherited by writers that omit `input`. */
	input?: (context: DivergentWriterContext<TData>) => TSharedInput;
	writers:
		| Writers
		| ((writer: DivergentWriterHelper<TData, TSharedInput>) => Writers);
	containment?: "fail" | "collect";
}

/**
 * Declare one writer with I/O inferred from its InferenceDefinition. NoInfer
 * keeps the mapper from changing I. Raw DivergentConfig remains the erased,
 * heterogeneous aggregate escape hatch.
 */
export function defineDivergentWriter<TData>() {
	return <I, O, const Id extends string>(
		writer: Omit<DivergentWriter<TData, I, O, Id>, "input"> & {
			input: (context: DivergentWriterContext<TData>) => NoInfer<I>;
		},
	): DivergentWriter<TData, I, O, Id> => writer;
}

export interface DivergentVariant<
	Id extends string = string,
	Output = unknown,
> {
	writerId: Id;
	output: Output;
}

/** Exact writer IDs and their corresponding inference outputs. This belongs to
 * andDivergent's result only; no writer-map type is carried by andMerge. */
export type DivergentVariants<Writers extends readonly { id: string }[]> =
	Writers[number] extends infer Writer
		? Writer extends {
				id: infer Id extends string;
				inference: InferenceDefinition<infer _Input, infer Output>;
			}
			? DivergentVariant<Id, Output>
			: never
		: never;

export interface DivergentError {
	writerId: string;
	error: string;
}

export interface DivergentResult<
	TData = unknown,
	Variant extends DivergentVariant = DivergentVariant,
> {
	input: TData;
	variants: Variant[];
	errors: DivergentError[];
}

interface WriterOutcome {
	writerId: string;
	status: "ok" | "error";
	output?: unknown;
	error?: string;
	/** Durable immediately-preceding input, attached only to the first outcome. */
	groupInput?: unknown;
}

/** Live ordinary thrown values only; never serialized into workflow artifacts. */
const ordinaryErrors = new WeakMap<WriterOutcome, unknown>();

interface DivergentStep extends Record<string, unknown> {
	execute: (context: {
		data: unknown;
		getStepData?: (
			stepId: string,
		) => { input: unknown; output: unknown } | undefined;
	}) => Promise<unknown>;
}

function nonblank(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function resolveWriters<TData>(
	config: DivergentConfig<TData, WriterTuple<TData>, AnyInput>,
): readonly ErasedWriter<TData>[] {
	if (typeof config.writers === "function") {
		const helper = <I, O, const Id extends string>(
			writer: DivergentWriter<TData, I, O, Id>,
		): DivergentWriter<TData, I, O, Id> => writer;
		return config.writers(helper as never);
	}
	return config.writers;
}

function validate<TData>(
	config: DivergentConfig<TData, WriterTuple<TData>, AnyInput>,
	writers: readonly ErasedWriter<TData>[],
): void {
	if (!nonblank(config?.id)) {
		throw new PatternConfigError("andDivergent requires a nonblank id");
	}
	if (config.input !== undefined && typeof config.input !== "function") {
		throw new PatternConfigError("andDivergent input must be a function");
	}
	if (!Array.isArray(writers) || writers.length < 2) {
		throw new PatternConfigError(
			"andDivergent requires at least 2 static writers",
		);
	}
	if (
		config.containment !== undefined &&
		config.containment !== "fail" &&
		config.containment !== "collect"
	) {
		throw new PatternConfigError(
			'andDivergent containment must be "fail" or "collect"',
		);
	}
	const ids = new Set<string>();
	for (const [index, writer] of writers.entries()) {
		if (!nonblank(writer?.id)) {
			throw new PatternConfigError(
				`andDivergent writer ${index} requires a nonblank id`,
			);
		}
		if (ids.has(writer.id)) {
			throw new PatternConfigError(
				`andDivergent writer ids must be unique: ${writer.id}`,
			);
		}
		ids.add(writer.id);
		if (typeof writer.inference?.run !== "function") {
			throw new PatternConfigError(
				`andDivergent writer ${writer.id} requires inference.run`,
			);
		}
		const inputMapper = writer.input ?? config.input;
		if (typeof inputMapper !== "function") {
			throw new PatternConfigError(
				`andDivergent writer ${writer.id} requires input`,
			);
		}
		if (
			writer.runOptions !== undefined &&
			typeof writer.runOptions !== "function"
		) {
			throw new PatternConfigError(
				`andDivergent writer ${writer.id} runOptions must be a function`,
			);
		}
	}
}

function controlFlow(error: unknown): boolean {
	try {
		if (!(error instanceof Error)) return false;
		const message = error.message;
		return message === "WORKFLOW_SUSPENDED" || message === "WORKFLOW_CANCELLED";
	} catch {
		return false;
	}
}

function nativeRethrowSafe(error: unknown): boolean {
	try {
		if (!(error instanceof Error)) return false;
		String(error);
		return true;
	} catch {
		return false;
	}
}

function errorMessage(error: unknown): string {
	try {
		if (error instanceof Error) {
			const message = error.message;
			if (typeof message === "string") return message;
		}
	} catch {
		// Fall through to the total non-Error formatting path.
	}
	if (typeof error === "string") return error;
	try {
		const serialized = JSON.stringify(error);
		if (serialized !== undefined) return serialized;
	} catch {
		// String may still provide a useful message.
	}
	try {
		return String(error);
	} catch {
		return "[unprintable thrown value]";
	}
}

/** Reject values JSON artifacts would coerce, drop, or fail to serialize. */
function assertJsonDurable(value: unknown, label: string): void {
	const active = new WeakSet<object>();
	const fail = (path: string, reason: string): never => {
		throw new PatternContractError(
			`${label} is not JSON-durable: ${reason} at ${path}`,
		);
	};
	const visit = (current: unknown, path: string): void => {
		if (
			current === null ||
			typeof current === "string" ||
			typeof current === "boolean"
		) {
			return;
		}
		if (typeof current === "number") {
			if (!Number.isFinite(current)) fail(path, "non-finite number");
			return;
		}
		if (typeof current !== "object")
			fail(path, `unsupported ${typeof current}`);
		const object = current as object;
		if (active.has(object)) fail(path, "cycle");
		if ("toJSON" in object) fail(path, "custom toJSON");
		if (!Array.isArray(object)) {
			const prototype = Object.getPrototypeOf(object) as unknown;
			if (prototype !== Object.prototype && prototype !== null) {
				fail(path, "non-JSON object");
			}
		}
		active.add(object);
		try {
			if (Array.isArray(object)) {
				for (const [index, item] of object.entries()) {
					visit(item, `${path}[${index}]`);
				}
				return;
			}
			for (const [key, item] of Object.entries(object)) {
				visit(item, `${path}.${key}`);
			}
		} finally {
			active.delete(object);
		}
	};
	visit(value, label);
}

function recordedError(id: string): Error {
	return new PatternExecutionError(
		`andDivergent result requires recorded ${id} step data`,
	);
}

/**
 * Build the two deterministic pieces of a divergence. The workflow proxy owns
 * native step normalization and registration; no user callback runs here.
 */
export function buildDivergent<TData>(
	config: DivergentConfig<TData, WriterTuple<TData>, AnyInput>,
): {
	steps: DivergentStep[];
	result: DivergentStep;
} {
	const writers = config ? resolveWriters(config) : [];
	validate(config, writers);
	const containment = config.containment ?? "fail";
	const steps = writers.map((writer, index): DivergentStep => {
		const writerId = writer.id;
		const inputMapper = (writer.input ?? config.input) as (
			context: DivergentWriterContext<TData>,
		) => AnyInput;
		return {
			id: `${config.id}-${writerId}`,
			// Private instrumentFuncStep extra: prevents an outer item from leaking.
			scopeItemKey: writerId,
			__graphInference: writer.inference,
			execute: async ({ data }): Promise<WriterOutcome> => {
				const groupInput = index === 0 ? { groupInput: data } : {};
				try {
					const context = {
						data: data as DivergentWriterContext<TData>["data"],
					};
					const input = inputMapper(context);
					const options = writer.runOptions?.(context);
					const output = await writer.inference.run(input, options);
					if (output === undefined) {
						throw new PatternContractError(
							`andDivergent writer ${writerId} returned undefined output (not JSON-durable)`,
						);
					}
					assertJsonDurable(output, `andDivergent writer ${writerId} output`);
					return { writerId, status: "ok", output, ...groupInput };
				} catch (error) {
					if (controlFlow(error)) throw error;
					const outcome: WriterOutcome = {
						writerId,
						status: "error",
						error: errorMessage(error),
						...groupInput,
					};
					ordinaryErrors.set(outcome, error);
					// Both modes contain ordinary failures here so only control flow can
					// reject native andAll. The fail finalizer rethrows the first error.
					return outcome;
				}
			},
		};
	});

	const result: DivergentStep = {
		id: `${config.id}-result`,
		platformGraph: { pattern: "task", parentStepId: config.id },
		execute: async ({ getStepData }): Promise<DivergentResult<TData>> => {
			const recorded = getStepData?.(config.id);
			if (!recorded || !Array.isArray(recorded.output)) {
				throw recordedError(config.id);
			}
			const outcomes = recorded.output as WriterOutcome[];
			const first = outcomes[0];
			if (
				outcomes.length !== writers.length ||
				!first ||
				!("groupInput" in first)
			) {
				throw recordedError(config.id);
			}
			const input = first.groupInput as TData;
			assertJsonDurable(input, "andDivergent input");

			if (containment === "fail") {
				const failure = outcomes.find((outcome) => outcome.status === "error");
				if (failure) {
					if (ordinaryErrors.has(failure)) {
						const original = ordinaryErrors.get(failure);
						if (nativeRethrowSafe(original)) throw original;
					}
					throw new PatternExecutionError(
						failure.error ?? "unknown writer error",
					);
				}
			}

			const variants: DivergentVariant[] = [];
			const errors: DivergentError[] = [];
			for (const outcome of outcomes) {
				if (outcome.status === "ok") {
					variants.push({
						writerId: outcome.writerId,
						output: outcome.output,
					});
				} else {
					errors.push({
						writerId: outcome.writerId,
						error: outcome.error ?? "unknown writer error",
					});
				}
			}
			const result = { input, variants, errors };
			assertJsonDurable(result, "andDivergent result");
			return result;
		},
	};
	return { steps, result };
}
