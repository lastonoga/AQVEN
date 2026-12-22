/**
 * Agent hook composition (`composeAgentHooks`), operator-guidance message
 * injection, and per-invocation `generateText` / `prepareStep` chaining.
 */
import {
	type Journal,
	bindJournalCall,
	createJournalHooks,
} from "@aqven/journal";
import {
	type PlatformAgentConfig,
	guardBinaryMediaInInput,
} from "@aqven/patterns";
import type { Agent, AgentHooks, PrepareStep } from "@voltagent/core";
import {
	currentOperatorGuidance,
	injectOperatorGuidanceIntoModelMessages,
} from "../operator-guidance";
import { isPlainRecord, mergeProviderOptions } from "./types";

export const SYSTEM_APPEND_KEY = Symbol.for("aqven.agent.systemAppend");

/**
 * Compose platform journal hooks with user-supplied `AgentHooks` so:
 * - `onPrepareMessages` chains `{ messages }` transformations;
 * - `onPrepareModelMessages` runs user transformations first, then journals the
 *   final `modelMessages` actually sent to the provider;
 * - `onToolEnd` / `onToolError` journal first, then return user `{ output }` overrides;
 * - `onHandoffComplete` journals first, leaving `args.bail` untouched for user hooks;
 * - all other lifecycle hooks run journal observation first, then user hooks.
 */
export function composeAgentHooks(
	journalHooks: AgentHooks,
	rawUserHooks: AgentHooks | Record<string, unknown> | undefined,
): AgentHooks {
	if (!rawUserHooks) return { ...journalHooks };
	const userHooks = rawUserHooks as AgentHooks & Record<string, unknown>;
	const merged: Record<string, unknown> = { ...journalHooks };

	for (const [name, hook] of Object.entries(userHooks)) {
		if (typeof hook !== "function") continue;
		const ours = merged[name] as ((...args: unknown[]) => unknown) | undefined;
		if (!ours) {
			merged[name] = hook;
			continue;
		}
		if (name === "onPrepareMessages") {
			const basePrepare = journalHooks.onPrepareMessages;
			const userPrepare = userHooks.onPrepareMessages;
			if (basePrepare && userPrepare) {
				merged.onPrepareMessages = async (
					args: Parameters<NonNullable<AgentHooks["onPrepareMessages"]>>[0],
				) => {
					const baseRes = await basePrepare(args);
					const nextMessages = baseRes?.messages ?? args.messages;
					const userRes = await userPrepare({
						...args,
						messages: nextMessages,
					});
					if (userRes?.messages) return { messages: userRes.messages };
					if (baseRes?.messages) return { messages: baseRes.messages };
					return {};
				};
			}
			continue;
		}
		if (name === "onPrepareModelMessages") {
			const basePrepareModel = journalHooks.onPrepareModelMessages;
			const userPrepareModel = userHooks.onPrepareModelMessages;
			if (basePrepareModel && userPrepareModel) {
				merged.onPrepareModelMessages = async (
					args: Parameters<
						NonNullable<AgentHooks["onPrepareModelMessages"]>
					>[0],
				) => {
					const userRes = await userPrepareModel(args);
					const finalMessages = userRes?.modelMessages ?? args.modelMessages;
					const baseRes = await basePrepareModel({
						...args,
						modelMessages: finalMessages,
					});
					if (baseRes?.modelMessages) {
						return { modelMessages: baseRes.modelMessages };
					}
					return userRes?.modelMessages ? { modelMessages: finalMessages } : {};
				};
			}
			continue;
		}
		if (name === "onToolEnd") {
			const baseToolEnd = journalHooks.onToolEnd;
			const userToolEnd = userHooks.onToolEnd;
			if (baseToolEnd && userToolEnd) {
				merged.onToolEnd = async (
					args: Parameters<NonNullable<AgentHooks["onToolEnd"]>>[0],
				) => {
					await baseToolEnd(args);
					return await userToolEnd(args);
				};
			}
			continue;
		}
		merged[name] = async (...args: unknown[]) => {
			await ours(...args);
			return await (hook as (...a: unknown[]) => unknown)(...args);
		};
	}

	return merged as AgentHooks;
}

export function createGuidanceAwareJournalHooks(
	journal: Journal,
	options: { agentName: string; modelRequested?: string },
): AgentHooks {
	const rawJournalHooks = createJournalHooks(journal, options);
	const baseOnPrepareModelMessages = rawJournalHooks.onPrepareModelMessages;
	rawJournalHooks.onPrepareModelMessages = async (args) => {
		const guidance = currentOperatorGuidance();
		const hasGuidance =
			guidance !== undefined &&
			typeof guidance.note === "string" &&
			guidance.note.trim().length > 0;
		const nextModelMessages = hasGuidance
			? injectOperatorGuidanceIntoModelMessages(args.modelMessages, guidance)
			: args.modelMessages;
		await baseOnPrepareModelMessages?.({
			...args,
			modelMessages: nextModelMessages,
		});
		return hasGuidance ? { modelMessages: nextModelMessages } : {};
	};
	return rawJournalHooks;
}

/**
 * Wrap `builtAgent.generateText` to apply agent-level `callDefaults`, per-call
 * `system` instructions, per-call hook chaining, and `prepareStep` attempt
 * journaling without shared mutable state across concurrent invocations.
 */
export function wrapAgentGenerateText(params: {
	builtAgent: Agent;
	config: PlatformAgentConfig;
	journalHooks: AgentHooks;
	mergedHooks: AgentHooks;
}): void {
	const { builtAgent, config, journalHooks, mergedHooks } = params;
	const baseGenerateText = builtAgent.generateText.bind(builtAgent);

	builtAgent.generateText = ((input: unknown, callOptions: unknown) => {
		guardBinaryMediaInInput(input);
		const incoming = isPlainRecord(callOptions) ? callOptions : undefined;
		const {
			system,
			context: incomingContext,
			prepareStep: incomingPrepareStepRaw,
			hooks: incomingHooksRaw,
			...restCallOptions
		} = incoming ?? {};

		let nextContext = incomingContext;
		if (typeof system === "string" && system.trim().length > 0) {
			const contextMap =
				incomingContext instanceof Map
					? new Map(incomingContext)
					: isPlainRecord(incomingContext)
						? new Map<string | symbol, unknown>(Object.entries(incomingContext))
						: new Map<string | symbol, unknown>();
			contextMap.set(SYSTEM_APPEND_KEY, system);
			nextContext = contextMap;
		}

		// VoltAgent's getMergedHooks uses `options.hooks.onPrepareModelMessages || this.hooks.onPrepareModelMessages`
		// instead of chaining; chain prepare hooks explicitly so per-call hooks never drop journaling.
		let resolvedCallHooks: AgentHooks | undefined;
		if (isPlainRecord(incomingHooksRaw)) {
			const callHooks = incomingHooksRaw as AgentHooks;
			resolvedCallHooks = { ...callHooks };
			if (callHooks.onPrepareMessages && mergedHooks.onPrepareMessages) {
				const agentPrep = mergedHooks.onPrepareMessages;
				const callPrep = callHooks.onPrepareMessages;
				resolvedCallHooks.onPrepareMessages = async (args) => {
					const r1 = await agentPrep(args);
					const nextMsgs = r1?.messages ?? args.messages;
					const r2 = await callPrep({ ...args, messages: nextMsgs });
					if (r2?.messages) return { messages: r2.messages };
					if (r1?.messages) return { messages: r1.messages };
					return {};
				};
			}
			if (
				callHooks.onPrepareModelMessages &&
				mergedHooks.onPrepareModelMessages
			) {
				const agentPrepModel = mergedHooks.onPrepareModelMessages;
				const callPrepModel = callHooks.onPrepareModelMessages;
				resolvedCallHooks.onPrepareModelMessages = async (args) => {
					const callRes = await callPrepModel(args);
					const finalMessages = callRes?.modelMessages ?? args.modelMessages;
					const agentRes = await agentPrepModel({
						...args,
						modelMessages: finalMessages,
					});
					const resolvedMessages = agentRes?.modelMessages ?? finalMessages;
					return callRes?.modelMessages || agentRes?.modelMessages
						? { modelMessages: resolvedMessages }
						: {};
				};
			}
		}

		const callBinding = bindJournalCall(journalHooks);
		const defaultPrepareStep = (
			config.callDefaults as { prepareStep?: unknown } | undefined
		)?.prepareStep;
		const incomingPrepareStep = (
			typeof incomingPrepareStepRaw === "function"
				? incomingPrepareStepRaw
				: typeof defaultPrepareStep === "function"
					? defaultPrepareStep
					: undefined
		) as PrepareStep | undefined;
		const agentPrepareStep = config.prepareStep;

		const composedPrepareStep: PrepareStep | undefined =
			callBinding || agentPrepareStep || incomingPrepareStep
				? async (stepArgs) => {
						if (callBinding) {
							await callBinding.prepareStep({
								stepNumber: stepArgs.stepNumber,
								messages: stepArgs.messages,
							});
						}
						const agentRes = agentPrepareStep
							? await agentPrepareStep(stepArgs)
							: undefined;
						const callRes = incomingPrepareStep
							? await incomingPrepareStep(stepArgs)
							: undefined;
						if (!agentRes && !callRes) return undefined;
						return {
							...(agentRes ?? {}),
							...(callRes ?? {}),
						};
					}
				: undefined;

		const callDefaultProviderOptions = isPlainRecord(
			config.callDefaults?.providerOptions,
		)
			? (config.callDefaults.providerOptions as Record<string, unknown>)
			: undefined;
		const directCallProviderOptions = isPlainRecord(
			restCallOptions.providerOptions,
		)
			? restCallOptions.providerOptions
			: undefined;
		const perCallProviderOptions = mergeProviderOptions(
			callDefaultProviderOptions,
			directCallProviderOptions,
		);
		// For fallback lists, per-candidate `entry.providerOptions ?? config.providerOptions`
		// is applied inside `doGenerateOnce` so primary's provider namespace never leaks onto
		// heterogeneous fallback providers, while per-call overrides still win on top.
		const forwardedProviderOptions = Array.isArray(config.model)
			? perCallProviderOptions
			: mergeProviderOptions(config.providerOptions, perCallProviderOptions);

		const executeCall = () =>
			baseGenerateText(
				input as never,
				{
					...config.callDefaults,
					...restCallOptions,
					...(forwardedProviderOptions !== undefined
						? { providerOptions: forwardedProviderOptions }
						: {}),
					...(resolvedCallHooks !== undefined
						? { hooks: resolvedCallHooks }
						: {}),
					...(composedPrepareStep !== undefined
						? { prepareStep: composedPrepareStep }
						: {}),
					...(nextContext !== undefined ? { context: nextContext } : {}),
				} as never,
			);

		return callBinding ? callBinding.run(executeCall) : executeCall();
	}) as never;
}
