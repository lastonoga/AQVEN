import { currentScope } from "@aqven/core";
import type { z } from "zod";
import { PatternExecutionError } from "../errors";
import type { CollectItemResult } from "../step";

export interface ChainRuntimeState {
	firstStepId?: string;
	stepResultAliases: Map<string, string>;
	workflowSuspendSchema?: z.ZodTypeAny;
	workflowResumeSchema?: z.ZodTypeAny;
}

export function isPlainRecord(
	value: unknown,
): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function defaultItemKey(item: unknown, index: number): string {
	if (item && typeof item === "object" && "id" in item) {
		const id = (item as { id?: unknown }).id;
		if (typeof id === "string" && id.length > 0) return id;
	}
	return String(index);
}

/** Outputs of all ok items, in item order (drops errored items). */
export function successfulOutputs<T>(items: Array<CollectItemResult<T>>): T[] {
	const outputs: T[] = [];
	for (const item of items) {
		if (item.status === "ok" && item.output !== undefined) {
			outputs.push(item.output);
		}
	}
	return outputs;
}

/** The first ok item's output, or throw — for single-job workflows. */
export function requireSingleSuccess<T>(
	items: Array<CollectItemResult<T>>,
	what = "inference",
): T {
	for (const item of items) {
		if (item.status === "ok" && item.output !== undefined) return item.output;
	}
	throw new PatternExecutionError(
		`${what} did not complete (${items.length} item(s))`,
	);
}

export function enrichStepContext<T extends { data: unknown }>(
	context: T,
	chainState: ChainRuntimeState,
): T & {
	initialInput: unknown;
	steps: Record<string, unknown>;
	emit: (type: string, payload: unknown) => Promise<void>;
} {
	const raw = context as T & {
		getStepData?: (
			stepId: string,
		) => { input?: unknown; output?: unknown } | undefined;
		getInitData?: () => unknown;
	};
	const resolveInitialInput = (): unknown => {
		if (typeof raw.getInitData === "function") {
			const init = raw.getInitData();
			if (init !== undefined) return init;
		}
		if (chainState.firstStepId) {
			const first = raw.getStepData?.(chainState.firstStepId);
			if (first && first.input !== undefined) return first.input;
		}
		return context.data;
	};
	const steps = new Proxy(
		{},
		{
			get(_target, prop) {
				if (typeof prop !== "string") return undefined;
				const stepId = chainState.stepResultAliases.get(prop) ?? prop;
				const record = raw.getStepData?.(stepId);
				if (record === undefined || record.output === undefined) {
					throw new PatternExecutionError(`step "${prop}" produced no output`);
				}
				return record.output;
			},
			has(_target, prop) {
				if (typeof prop !== "string") return false;
				const stepId = chainState.stepResultAliases.get(prop) ?? prop;
				return raw.getStepData?.(stepId)?.output !== undefined;
			},
		},
	) as Record<string, unknown>;
	const emit = async (type: string, payload: unknown): Promise<void> => {
		const scope = currentScope();
		await scope?.journal?.emit?.(scope.runId, type, payload);
	};
	return Object.defineProperty(
		{
			...context,
			steps,
			emit,
		},
		"initialInput",
		{
			enumerable: true,
			configurable: true,
			get: resolveInitialInput,
		},
	) as T & {
		initialInput: unknown;
		steps: Record<string, unknown>;
		emit: (type: string, payload: unknown) => Promise<void>;
	};
}

export function applyHitlSchemaValidation<
	TContext extends {
		data: unknown;
		resumeData?: unknown;
		suspend?: (reason?: string, suspendData?: unknown) => Promise<never>;
	},
>(
	context: TContext,
	stepSuspendSchema: z.ZodTypeAny | undefined,
	stepResumeSchema: z.ZodTypeAny | undefined,
): TContext {
	let validatedContext = context;
	if (
		context.resumeData !== undefined &&
		stepResumeSchema &&
		typeof stepResumeSchema.parse === "function"
	) {
		validatedContext = {
			...validatedContext,
			resumeData: stepResumeSchema.parse(context.resumeData),
		};
	}
	if (
		typeof context.suspend === "function" &&
		stepSuspendSchema &&
		typeof stepSuspendSchema.parse === "function"
	) {
		const rawSuspend = context.suspend;
		validatedContext = {
			...validatedContext,
			suspend: (reason?: string, suspendData?: unknown) =>
				rawSuspend(
					reason,
					suspendData === undefined
						? undefined
						: stepSuspendSchema.parse(suspendData),
				),
		};
	}
	return validatedContext;
}
