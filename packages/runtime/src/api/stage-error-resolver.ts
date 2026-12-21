import type { Client } from "@libsql/client";

const GENERIC_STAGE_FAILURE_RE =
	/^Stage "([^"]+)" failed \((?:error|cancelled|failed)\)$/;

export function parseGenericStageFailureStageId(
	errorText: string | null | undefined,
): string | null {
	if (!errorText) return null;
	const match = GENERIC_STAGE_FAILURE_RE.exec(errorText.trim());
	return match?.[1] ?? null;
}

function extractMessageFromStateRow(row: {
	metadata?: unknown;
	cancellation?: unknown;
	events?: unknown;
}): string | null {
	let baseMessage: string | null = null;
	if (typeof row.metadata === "string" && row.metadata.length > 0) {
		try {
			const meta = JSON.parse(row.metadata) as Record<string, unknown>;
			if (
				typeof meta.errorMessage === "string" &&
				meta.errorMessage.trim().length > 0
			) {
				baseMessage = meta.errorMessage.trim();
			} else if (
				typeof meta.cancellationReason === "string" &&
				meta.cancellationReason.trim().length > 0
			) {
				baseMessage = meta.cancellationReason.trim();
			}
		} catch {
			// Ignore malformed metadata JSON
		}
	}

	if (
		!baseMessage &&
		typeof row.cancellation === "string" &&
		row.cancellation.length > 0
	) {
		try {
			const cancel = JSON.parse(row.cancellation) as Record<string, unknown>;
			if (
				typeof cancel.reason === "string" &&
				cancel.reason.trim().length > 0
			) {
				baseMessage = cancel.reason.trim();
			}
		} catch {
			// Ignore malformed cancellation JSON
		}
	}

	let lastStartedStep: string | null = null;
	let lastCompletedStep: string | null = null;
	let eventErrMessage: string | null = null;
	let eventErrCode: string | null = null;
	if (typeof row.events === "string" && row.events.length > 0) {
		try {
			const events = JSON.parse(row.events) as unknown[];
			if (Array.isArray(events)) {
				const completedSteps = new Set<string>();
				for (const ev of events) {
					if (!ev || typeof ev !== "object") continue;
					const rec = ev as Record<string, unknown>;
					if (rec.type === "step-complete" && typeof rec.from === "string") {
						completedSteps.add(rec.from);
						lastCompletedStep = rec.from;
					} else if (
						rec.type === "step-start" &&
						typeof rec.from === "string"
					) {
						lastStartedStep = rec.from;
					}
				}
				if (lastStartedStep && completedSteps.has(lastStartedStep)) {
					lastStartedStep = null;
				}
				for (let i = events.length - 1; i >= 0; i -= 1) {
					const ev = events[i];
					if (
						ev &&
						typeof ev === "object" &&
						(ev as { type?: unknown }).type === "workflow-error"
					) {
						const errField = (ev as { error?: unknown }).error;
						if (typeof errField === "string" && errField.trim().length > 0) {
							eventErrMessage = errField.trim();
						} else if (errField && typeof errField === "object") {
							const errObj = errField as Record<string, unknown>;
							if (
								typeof errObj.message === "string" &&
								errObj.message.trim().length > 0
							) {
								eventErrMessage = errObj.message.trim();
							}
							if (
								typeof errObj.code === "string" &&
								errObj.code.trim().length > 0
							) {
								eventErrCode = errObj.code.trim();
							}
						}
						break;
					}
				}
			}
		} catch {
			// Ignore malformed events JSON
		}
	}

	const msg = baseMessage ?? eventErrMessage;
	if (!msg) return null;
	const codeTag =
		eventErrCode && !msg.includes(eventErrCode) ? ` (${eventErrCode})` : "";
	const stepContext = lastStartedStep
		? ` [step "${lastStartedStep}"]`
		: lastCompletedStep
			? ` [after step "${lastCompletedStep}"]`
			: "";
	return `${msg}${codeTag}${stepContext}`;
}

/**
 * Resolves underlying child-workflow error details from `voltagent_memory_workflow_states`
 * (and failed stage child `steps` / `attempts`) for historical or active
 * `Stage "<stageId>" failed (error)` placeholders.
 */
export async function resolveStageFailureDetails(
	client: Pick<Client, "execute">,
	targets: ReadonlyArray<{ runId: string; stageId: string }>,
): Promise<Map<string, string>> {
	const resolved = new Map<string, string>();
	if (targets.length === 0) return resolved;

	const unique = new Map<string, { runId: string; stageId: string }>();
	for (const t of targets) {
		if (!t.runId || !t.stageId) continue;
		unique.set(`${t.runId}::stage::${t.stageId}`, t);
	}
	if (unique.size === 0) return resolved;

	try {
		const tableRes = await client.execute(
			"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'voltagent_memory_workflow_states' LIMIT 1",
		);
		if (tableRes.rows.length > 0) {
			const ids = [...unique.keys()];
			const chunkSize = 100;
			for (let offset = 0; offset < ids.length; offset += chunkSize) {
				const slice = ids.slice(offset, offset + chunkSize);
				const ph = slice.map(() => "?").join(", ");
				const rowsRes = await client.execute({
					sql: `SELECT id, metadata, cancellation, events
					      FROM voltagent_memory_workflow_states
					      WHERE id IN (${ph})`,
					args: slice,
				});
				for (const r of rowsRes.rows) {
					const execId = String(r.id ?? "");
					const detail = extractMessageFromStateRow({
						metadata: r.metadata,
						cancellation: r.cancellation,
						events: r.events,
					});
					if (execId && detail) {
						resolved.set(execId, detail);
					}
				}
			}
		}
	} catch {
		// Minimal read-only or test DB without voltagent_memory_workflow_states
	}

	for (const [execId, target] of unique) {
		if (resolved.has(execId)) continue;
		try {
			const stepRes = await client.execute({
				sql: `SELECT step_id, error
				      FROM steps
				      WHERE run_id = ?
				        AND stage_id = ?
				        AND step_id != ?
				        AND status = 'error'
				        AND error IS NOT NULL
				        AND TRIM(error) != ''
				      ORDER BY rowid DESC
				      LIMIT 1`,
				args: [target.runId, target.stageId, target.stageId],
			});
			const stepRow = stepRes.rows[0];
			if (stepRow?.error) {
				const stepId = String(stepRow.step_id ?? "");
				const errText = String(stepRow.error).trim();
				if (!GENERIC_STAGE_FAILURE_RE.test(errText)) {
					resolved.set(execId, stepId ? `${stepId}: ${errText}` : errText);
					continue;
				}
			}

			const attemptRes = await client.execute({
				sql: `SELECT stage, item_key, error
				      FROM attempts
				      WHERE run_id = ?
				        AND stage_id = ?
				        AND status = 'error'
				        AND error IS NOT NULL
				        AND TRIM(error) != ''
				      ORDER BY attempt_seq DESC
				      LIMIT 1`,
				args: [target.runId, target.stageId],
			});
			const attRow = attemptRes.rows[0];
			if (attRow?.error) {
				const rawAttErr = String(attRow.error).trim();
				let parsedMsg = rawAttErr;
				try {
					const obj = JSON.parse(rawAttErr) as { message?: unknown };
					if (
						typeof obj?.message === "string" &&
						obj.message.trim().length > 0
					) {
						parsedMsg = obj.message.trim();
					}
				} catch {
					// Plain string error
				}
				const prefix = [attRow.stage, attRow.item_key]
					.filter((v) => v != null && String(v).length > 0)
					.join("/");
				resolved.set(execId, prefix ? `${prefix}: ${parsedMsg}` : parsedMsg);
			}
		} catch {
			// Ignore missing columns on legacy test schemas
		}
	}

	return resolved;
}

export function enrichGenericStageFailureText(
	errorText: string | null | undefined,
	runId: string,
	detailMap: ReadonlyMap<string, string>,
): string | null {
	if (!errorText) return null;
	const stageId = parseGenericStageFailureStageId(errorText);
	if (!stageId) return errorText;
	const detail = detailMap.get(`${runId}::stage::${stageId}`);
	if (!detail) return errorText;
	return `Stage "${stageId}" failed: ${detail}`;
}
