import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPlatformDb } from "@aqven/db";
import {
	collectPromptVariables,
	collectPromptedEnums,
	isWithCompleteness,
} from "@aqven/patterns";
import { z } from "zod";
import type { ProbeDefinition } from "../runtime";
import { createProbeRuntime } from "../runtime";
import { createMockEmbedder, createMockModel } from "./mock-model";

/**
 * Deterministic probe selftest (docs/probe-authoring-checks.md): runs the
 * probe against a mock LLM in a throwaway DB and asserts the domain-agnostic
 * invariants we historically broke by hand. No probe-specific code — the
 * test is generated from the probe definition and its journal.
 */

export interface SelfTestIssue {
	check: string;
	detail: string;
	/** Why this is an error — the lesson it maps to. */
	why: string;
}

export interface SelfTestReport {
	passed: boolean;
	issues: SelfTestIssue[];
	runId: string;
	determinismRunId?: string;
	/** Temp dir with the journal DB — set only with keepDb. */
	dbDir?: string;
}

interface AttemptRow {
	attempt_id: string;
	item_key: string | null;
	status: string;
	model_requested: string | null;
	model_observed: string | null;
	model_messages: string | null;
	raw_output: string | null;
	parsed_output: string | null;
}

function stringLeavesOf(value: unknown, out: string[] = []): string[] {
	if (typeof value === "string") {
		out.push(value);
	} else if (Array.isArray(value)) {
		for (const item of value) stringLeavesOf(item, out);
	} else if (value && typeof value === "object") {
		for (const child of Object.values(value)) stringLeavesOf(child, out);
	}
	return out;
}

function parseStringsOrRaw(rawJson: string): string[] {
	if (!rawJson) return [];
	try {
		return stringLeavesOf(JSON.parse(rawJson));
	} catch {
		return [rawJson];
	}
}
function tokensOf(value: unknown, tokens: string[] = []): string[] {
	if (typeof value === "string" && value.length >= 8) {
		tokens.push(value);
	} else if (Array.isArray(value)) {
		for (const item of value) tokensOf(item, tokens);
	} else if (value && typeof value === "object") {
		for (const child of Object.values(value)) tokensOf(child, tokens);
	}
	return tokens;
}

async function runOnce(
	probe: ProbeDefinition,
	options: { datasetRef: string; limit?: number; chaosFirstCalls?: number },
	dbUrl: string,
): Promise<{ runId: string; status: string; error?: string }> {
	const runtime = await createProbeRuntime({
		dbUrl,
		stability: { embedder: createMockEmbedder() },
		modelFactory: (modelId) =>
			createMockModel({
				modelId,
				failFirstCalls: options.chaosFirstCalls,
			}) as never,
	});
	const summary = await runtime.runProbe(probe, {
		datasetRef: options.datasetRef,
		limit: options.limit,
		kind: "smoke",
	});
	await runtime.close();
	return { runId: summary.runId, status: summary.status, error: summary.error };
}

/** Validate a run's result against `probe.workflow.result` (failing when a done run omits the result artifact). */
export function checkResultMatchesSchema(
	probe: ProbeDefinition,
	runStatus: string,
	result: unknown,
): SelfTestIssue | undefined {
	const resultSchema = probe.workflow?.result as z.ZodType | undefined;
	if (!resultSchema || typeof resultSchema.safeParse !== "function") {
		return undefined;
	}
	if (result === undefined) {
		if (runStatus !== "done") return undefined;
		return {
			check: "result-matches-schema",
			detail:
				"done run produced no result artifact while workflow.result schema is declared",
			why: "a completed workflow declaring workflow.result must persist a result artifact",
		};
	}
	const parsed = resultSchema.safeParse(result);
	if (parsed.success) return undefined;
	const totalIssues = parsed.error.issues.length;
	const previewLimit = 5;
	const detail = parsed.error.issues
		.slice(0, previewLimit)
		.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
		.join("; ");
	const moreSuffix =
		totalIssues > previewLimit ? ` (+${totalIssues - previewLimit} more)` : "";
	return {
		check: "result-matches-schema",
		detail: `result artifact failed workflow.result schema validation: ${detail}${moreSuffix}`,
		why: "the final workflow result must match workflow.result",
	};
}

export async function runProbeSelfTest(
	probe: ProbeDefinition,
	options: {
		datasetRef: string;
		limit?: number;
		chaosFirstCalls?: number;
		/** Keep the temp journal DB for post-mortem inspection (debug flag:
		 * the selftest otherwise erases it — a failed chaos run left no
		 * trace to inspect, 2026-11-20). */
		keepDb?: boolean;
	},
): Promise<SelfTestReport> {
	const dir = mkdtempSync(path.join(tmpdir(), "probe-selftest-"));
	const issues: SelfTestIssue[] = [];
	try {
		const sharedDb = `file:${path.join(dir, "selftest.db")}`;
		const first = await runOnce(probe, options, sharedDb);
		const runId = first.runId;
		if (first.status !== "done") {
			issues.push({
				check: "run-completed",
				detail: `run finished with status "${first.status}"${first.error ? `: ${first.error}` : ""}`,
				why: "the selftest run must complete before its journal can be trusted",
			});
		}
		// Same DB, second run — the determinism comparison is per run_id.
		const determinismRunId = (await runOnce(probe, options, sharedDb)).runId;

		const client = await createPlatformDb(sharedDb);
		const attempts = (
			await client.execute({
				sql: "SELECT attempt_id, item_key, status, model_requested, model_observed, model_messages, raw_output, parsed_output FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
				args: [runId],
			})
		).rows as unknown as AttemptRow[];
		const steps = (
			await client.execute({
				sql: "SELECT step_id, status, input_json FROM steps WHERE run_id = ?",
				args: [runId],
			})
		).rows;
		const checks = (
			await client.execute({
				sql: "SELECT name, status FROM checks WHERE run_id = ?",
				args: [runId],
			})
		).rows;
		const artifactRow = (
			await client.execute({
				sql: "SELECT json FROM artifacts WHERE run_id = ? AND name = 'result'",
				args: [runId],
			})
		).rows[0];
		const determinismAttempts = (
			await client.execute({
				sql: "SELECT item_key, model_messages FROM attempts WHERE run_id = ?",
				args: [determinismRunId],
			})
		).rows;
		const allowedSetEvents = (
			await client.execute({
				sql: "SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'allowed_sets'",
				args: [runId],
			})
		).rows;

		// 1. attempts-exist (D1: unjournaled requests went unnoticed)
		if (attempts.length === 0) {
			issues.push({
				check: "attempts-exist",
				detail: "no attempts journaled for the whole run",
				why: "an unobserved request cannot be trusted (D1)",
			});
		}

		// 2. steps-journaled
		if (steps.length === 0) {
			issues.push({
				check: "steps-journaled",
				detail: "no step rows journaled",
				why: "platformStep steps must journal themselves",
			});
		}

		// 3. non-empty-result (500→20 went unnoticed)
		const result = artifactRow
			? JSON.parse(String(artifactRow.json))
			: undefined;
		const resultArrays: unknown[][] = Array.isArray(result)
			? [result]
			: result && typeof result === "object"
				? Object.values(result).filter(Array.isArray)
				: [];
		if (
			resultArrays.length > 0 &&
			resultArrays.every((arr) => arr.length === 0)
		) {
			issues.push({
				check: "non-empty-result",
				detail: "result artifact is an empty array",
				why: "a vacuum pass hides truncated input (500→20 lesson)",
			});
		}

		// 4. input-coverage: every collected item across any result array has an attempt
		const attemptKeys = new Set(
			attempts.map((row) => row.item_key).filter(Boolean),
		);
		const checkedItemKeys = new Set<string>();
		for (const arr of resultArrays) {
			for (const entry of arr) {
				if (!entry || typeof entry !== "object") continue;
				const itemKey = (entry as { itemKey?: unknown }).itemKey;
				if (typeof itemKey !== "string" || itemKey.length === 0) continue;
				if (checkedItemKeys.has(itemKey)) continue;
				checkedItemKeys.add(itemKey);
				if (!attemptKeys.has(itemKey)) {
					issues.push({
						check: "input-coverage",
						detail: `item "${itemKey}" has no LLM attempt`,
						why: "every planned item must actually reach the model",
					});
				}
			}
		}

		// 5. request-contains-item: across ALL stages, at least one attempt per
		// item carries the item's content — downstream transform stages
		// legitimately see transformed data, so we aggregate per item.
		const stepInputs = new Map<string, string>();
		for (const step of steps) {
			const match = /^(?<stage>.+)\[(?<key>.+)\]$/.exec(String(step.step_id));
			// First stage wins: raw item input, not downstream transformed data.
			if (match?.groups?.key && step.input_json) {
				if (!stepInputs.has(match.groups.key)) {
					stepInputs.set(match.groups.key, String(step.input_json));
				}
			}
		}
		const attemptsByItem = new Map<string, AttemptRow[]>();
		for (const attempt of attempts) {
			if (!attempt.item_key) continue;
			const key = attempt.item_key;
			attemptsByItem.set(key, [...(attemptsByItem.get(key) ?? []), attempt]);
		}
		for (const [itemKey, rows] of attemptsByItem) {
			const itemJson = stepInputs.get(itemKey);
			if (!itemJson) continue;
			const tokens = tokensOf(JSON.parse(itemJson))
				.sort((a, b) => b.length - a.length)
				.slice(0, 3);
			if (tokens.length === 0) continue;
			const present = rows.some((attempt) =>
				tokens.some((token) =>
					attempt.model_messages?.includes(token.slice(0, 64)),
				),
			);
			if (!present) {
				issues.push({
					check: "request-contains-item",
					detail: `no attempt for "${itemKey}" contains the item content in the request payload (any stage)`,
					why: "the item may never have reached the model (wrong payload)",
				});
			}
		}

		// 6. observed-model (D7)
		for (const attempt of attempts) {
			if (attempt.status !== "ok") continue;
			if (!attempt.model_observed) {
				issues.push({
					check: "observed-model",
					detail: `attempt ${attempt.attempt_id.slice(0, 8)} has no observed model`,
					why: "never assert the requested model (D7); observed is the truth",
				});
			} else if (
				attempt.model_requested &&
				attempt.model_observed !== attempt.model_requested
			) {
				issues.push({
					check: "observed-model",
					detail: `observed "${attempt.model_observed}" != requested "${attempt.model_requested}"`,
					why: "provider fallback would silently change the model (D7)",
				});
			}
		}

		// 7. structured-output
		for (const attempt of attempts) {
			const raw = attempt.raw_output?.trim();
			if (
				attempt.status === "ok" &&
				raw &&
				(raw.startsWith("{") || raw.startsWith("[")) &&
				!attempt.parsed_output
			) {
				issues.push({
					check: "structured-output",
					detail: `attempt ${attempt.attempt_id.slice(0, 8)}: JSON-looking raw output was not parsed`,
					why: "structured output must land parsed in the journal",
				});
			}
		}

		// 8. retry-rows (chaos mode)
		if (options.chaosFirstCalls) {
			const byItem = new Map<string, AttemptRow[]>();
			for (const attempt of attempts) {
				const key = attempt.item_key ?? "_";
				byItem.set(key, [...(byItem.get(key) ?? []), attempt]);
			}
			// Retry evidence: status "retried" (legacy VoltAgent semantics)
			// OR an llm_retry event (model layer owns retries since 2026-11-20).
			const retryEvents = (
				await client.execute({
					sql: "SELECT COUNT(*) AS n FROM run_events WHERE type = 'llm_retry'",
				})
			).rows[0];
			let sawRetried = Number(retryEvents?.n ?? 0) > 0;
			let sawRecovered = false;
			for (const rows of byItem.values()) {
				if (rows.some((row) => row.status === "retried")) sawRetried = true;
				if (rows.some((row) => row.status === "ok")) sawRecovered = true;
			}
			if (!sawRetried || !sawRecovered) {
				issues.push({
					check: "retry-rows",
					detail: `chaos mode (${options.chaosFirstCalls} forced failures): retry evidence=${sawRetried}, recovered=${sawRecovered}`,
					why: "a failed attempt must leave journaled retry evidence (llm_retry event or retried row), never vanish",
				});
			}
		}

		// 9. checks-declared
		if (checks.length === 0) {
			issues.push({
				check: "checks-declared",
				detail: "probe declares no checks — the run can pass vacuously",
				why: "done must be a computed state, not a flag",
			});
		}

		// 10. prompt-deterministic
		const normalize = (
			rows: { item_key: unknown; model_messages: unknown }[],
		) =>
			rows
				.map((row) => `${String(row.item_key)}::${String(row.model_messages)}`)
				.sort();
		const firstRun = normalize(
			attempts.map((row) => ({
				item_key: row.item_key,
				model_messages: row.model_messages,
			})),
		);
		const secondRun = normalize(
			determinismAttempts.map((row) => ({
				item_key: row.item_key,
				model_messages: row.model_messages,
			})),
		);
		if (JSON.stringify(firstRun) !== JSON.stringify(secondRun)) {
			issues.push({
				check: "prompt-deterministic",
				detail: "two identical runs produced different request payloads",
				why: "prompt construction must be deterministic (no Date.now/random in templates)",
			});
		}

		// 11. no-unresolved-placeholders
		for (const attempt of attempts) {
			const messagesText = attempt.model_messages ?? "";
			const itemInput = attempt.item_key
				? (stepInputs.get(attempt.item_key) ?? "")
				: "";
			const itemInputLeaves = parseStringsOrRaw(itemInput);
			const messageLeaves = parseStringsOrRaw(messagesText);
			const matches: string[] = [];
			for (const leaf of messageLeaves) {
				for (const varName of collectPromptVariables(leaf)) {
					const token = `{{${varName}}}`;
					const fromInput =
						itemInput.includes(token) ||
						itemInputLeaves.some((s) => s.includes(token));
					if (!fromInput) {
						matches.push(token);
					}
				}
			}
			if (matches.length > 0) {
				issues.push({
					check: "no-unresolved-placeholders",
					detail: `attempt ${attempt.attempt_id.slice(0, 8)} has unresolved template placeholder(s): ${[...new Set(matches)].join(", ")}`,
					why: "all {{var}} template placeholders must be resolved before reaching the model",
				});
			}
		}

		// 12. prompted-enums-delivered
		const allInferences = {
			...(probe.workflow?.inferences ?? {}),
			...(probe.inferences ?? {}),
		} as Record<string, { input?: unknown; output?: unknown }>;
		const declaredEnums = new Map<string, string[]>();
		for (const spec of Object.values(allInferences)) {
			const inputSchema =
				spec?.input instanceof z.ZodType ? spec.input : undefined;
			const outputSchema = isWithCompleteness(spec?.output)
				? spec.output.schema
				: spec?.output instanceof z.ZodType
					? spec.output
					: undefined;
			for (const entry of collectPromptedEnums(inputSchema, outputSchema)) {
				declaredEnums.set(entry.name, entry.values);
			}
		}
		if (declaredEnums.size > 0 && attempts.length > 0) {
			const allMessages = attempts
				.map((attempt) => attempt.model_messages ?? "")
				.join("\n");
			for (const [enumName, values] of declaredEnums) {
				const missingName = !allMessages.includes(enumName);
				const missingValues = values.filter(
					(value) => !allMessages.includes(value),
				);
				if (missingName || missingValues.length > 0) {
					issues.push({
						check: "prompted-enums-delivered",
						detail: `promptedEnum "${enumName}" was not delivered in model_messages (missingName=${missingName}, missingValues=${JSON.stringify(missingValues)})`,
						why: "promptedEnum definitions must reach the model prompt and not be stripped by overrides",
					});
				}
			}
		}

		// 13. allowed-sets-healthy
		for (const event of allowedSetEvents) {
			let payload: { sets?: Record<string, unknown> } | undefined;
			try {
				payload = JSON.parse(String(event.payload_json)) as {
					sets?: Record<string, unknown>;
				};
			} catch {
				continue;
			}
			for (const [setName, rawValues] of Object.entries(payload?.sets ?? {})) {
				if (!Array.isArray(rawValues) || rawValues.length === 0) {
					issues.push({
						check: "allowed-sets-healthy",
						detail: `allowed_sets event logged an empty list for "${setName}"`,
						why: "empty allowed sets break structured enum constraints",
					});
					continue;
				}
				const stringValues = rawValues.map(String);
				if (new Set(stringValues).size !== stringValues.length) {
					issues.push({
						check: "allowed-sets-healthy",
						detail: `allowed_sets event for "${setName}" contains duplicate values`,
						why: "duplicate allowed-set values cause ambiguous enum validation",
					});
				}
			}
		}

		// 14. result-matches-schema
		const resultSchemaIssue = checkResultMatchesSchema(
			probe,
			first.status,
			result,
		);
		if (resultSchemaIssue) {
			issues.push(resultSchemaIssue);
		}

		client.close();
		return {
			passed: issues.length === 0,
			issues,
			runId,
			determinismRunId,
			dbDir: options.keepDb ? dir : undefined,
		};
	} finally {
		if (!options.keepDb) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}
