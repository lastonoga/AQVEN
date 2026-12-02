import type { UiRunControl } from "./ui-actions";

function esc(value: unknown): string {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function tooltip(label: string, content: string): string {
	return `<span class="du-tooltip du-tooltip-bottom run-control-tip" data-tip="${esc(label)}" aria-label="${esc(label)}" tabindex="0">${content}</span>`;
}

function runAction(input: {
	action: "pause" | "unpause" | "stop" | "resume" | "replay";
	runId: string;
	back: string;
	stepId?: string;
	label: string;
	ariaLabel: string;
	tip: string;
	disabled?: boolean;
	restart?: boolean;
	verbose?: boolean;
}): string {
	const fields = `<input type="hidden" name="runId" value="${esc(input.runId)}"><input type="hidden" name="back" value="${esc(input.back)}">${input.stepId ? `<input type="hidden" name="stepId" value="${esc(input.stepId)}">` : ""}${input.restart ? '<input type="hidden" name="restart" value="true">' : ""}`;
	const text = input.verbose
		? input.label
		: input.label
				.replace("Unpause", "▶")
				.replace("Pause", "⏸")
				.replace("Stop", "■");
	const button = `<button type="submit" class="du-btn du-btn-sm du-btn-outline run-control-button" aria-label="${esc(input.ariaLabel)}"${input.disabled ? " disabled" : ""}>${text}</button>`;
	return `<form method="post" action="/ui-actions/${input.action}" class="run-control-form">${fields}${tooltip(input.tip, button)}</form>`;
}

export function runControlsHtml(input: {
	runId: string;
	live: boolean;
	failed: boolean;
	control: UiRunControl;
	back: string;
	verbose?: boolean;
	aborted?: boolean;
	restartAvailable?: boolean;
	restartDisabledReason?: string;
}): string {
	const common = {
		runId: input.runId,
		back: input.back,
		verbose: input.verbose,
	};
	if (input.aborted) {
		const available = input.restartAvailable === true;
		const tip = available
			? "Crash recovery: restart the stopped run from its running durable checkpoint"
			: (input.restartDisabledReason ??
				"Restart requires a dead UI-owned process and a running durable checkpoint");
		return `<span class="run-controls">${runAction({
			...common,
			action: "resume",
			label: "↻ Restart",
			ariaLabel: `Restart stopped run ${input.runId}`,
			tip,
			disabled: !available,
			restart: true,
		})}</span>`;
	}
	if (input.failed) {
		return `<span class="run-controls">${runAction({
			...common,
			action: "resume",
			label: "↻ Resume",
			ariaLabel: `Resume run ${input.runId}`,
			tip: "Create a resumed run from the recorded durable checkpoint",
		})}</span>`;
	}
	if (!input.live) return "";
	if (input.control.ownership === "external") {
		const reason = `Run ${input.runId} was started outside the UI; Pause/Stop are unavailable because its process is not UI-owned`;
		return `<span class="run-controls">${runAction({
			...common,
			action: "pause",
			label: "Pause",
			ariaLabel: `Pause unavailable for run ${input.runId}`,
			tip: reason,
			disabled: true,
		})}${runAction({
			...common,
			action: "stop",
			label: "Stop",
			ariaLabel: `Stop unavailable for run ${input.runId}`,
			tip: reason,
			disabled: true,
		})}</span>`;
	}
	if (!input.control.alive) {
		return `<span class="run-controls">${runAction({
			...common,
			action: "resume",
			label: "↻ Restart",
			ariaLabel: `Restart orphaned run ${input.runId}`,
			tip: "The UI-owned process is dead; restart the durable run from its checkpoint",
			restart: true,
		})}</span>`;
	}
	return `<span class="run-controls">${runAction({
		...common,
		action: input.control.paused ? "unpause" : "pause",
		label: input.control.paused ? "Unpause" : "Pause",
		ariaLabel: `${input.control.paused ? "Unpause" : "Pause"} run ${input.runId}`,
		tip: input.control.paused
			? `Send SIGCONT to UI-owned process ${input.control.pid}`
			: `Send SIGSTOP to UI-owned process ${input.control.pid}`,
	})}${runAction({
		...common,
		action: "stop",
		label: "Stop",
		ariaLabel: `Stop run ${input.runId}`,
		tip: `Send SIGTERM to UI-owned process ${input.control.pid}; escalate to SIGKILL if needed`,
	})}</span>`;
}

export function stepControlsHtml(input: {
	runId: string;
	stepId: string;
	back: string;
	topLevel: boolean;
	runTerminal: boolean;
	restartAvailable: boolean;
	replayDisabledReason?: string;
}): string {
	const replayTip = input.replayDisabledReason
		? input.replayDisabledReason
		: !input.topLevel
			? "Replay is disabled: only exact top-level workflow steps are replayable; nested/foreach item ids are not resume targets"
			: !input.runTerminal
				? "Replay requires a terminal failed or aborted run; use Restart run for crash recovery"
				: `New run: steps before ${input.stepId} restore from the journal; ${input.stepId} and following steps recompute`;
	const restartTip = input.restartAvailable
		? "Crash recovery: restart this orphaned run in place from its durable checkpoint"
		: "Restart run is crash recovery for an orphaned running/evaluating run whose process is dead";
	return `<span class="step-controls">${runAction({
		action: "replay",
		runId: input.runId,
		stepId: input.stepId,
		back: input.back,
		label: "↻ Replay from step",
		ariaLabel: `Replay run ${input.runId} from step ${input.stepId}`,
		tip: replayTip,
		disabled:
			!input.topLevel ||
			!input.runTerminal ||
			Boolean(input.replayDisabledReason),
		verbose: true,
	})}${runAction({
		action: "resume",
		runId: input.runId,
		back: input.back,
		label: "Restart run",
		ariaLabel: `Restart run ${input.runId} after a crash`,
		tip: restartTip,
		disabled: !input.restartAvailable,
		restart: true,
		verbose: true,
	})}</span>`;
}

export function probeLauncherHtml(input: {
	probeId: string;
	back: string;
	selectedDataset?: string;
	datasets: Array<{
		ref: string;
		label: string;
		smokeAllowed: boolean;
		latestSmoke?: {
			runId: string;
			status: string;
			startedAt: string;
			startedAtLabel: string;
			accepted: boolean;
		};
	}>;
	unavailableReason?: string;
}): string {
	const selected = input.datasets.find(
		(dataset) => dataset.ref === input.selectedDataset,
	);
	const unavailable = input.unavailableReason !== undefined || !selected;
	const unavailableReason =
		input.unavailableReason ??
		"No recorded dataset is available; run once from the CLI to register a dataset";
	const smokeGate =
		"requires a done smoke for the current probe_hash and selected dataset";
	const options = input.datasets
		.map((dataset) => {
			const smoke = dataset.latestSmoke;
			return `<option value="${esc(dataset.ref)}" data-smoke-ok="${dataset.smokeAllowed}" data-smoke-accepted="${smoke?.accepted === true}" data-smoke-run-id="${esc(smoke?.runId ?? "")}" data-smoke-status="${esc(smoke?.status ?? "none")}" data-smoke-started="${esc(smoke?.startedAt ?? "")}" data-smoke-started-label="${esc(smoke?.startedAtLabel ?? "")}" title="${esc(dataset.ref)}"${dataset.ref === input.selectedDataset ? " selected" : ""}>${esc(dataset.label)}</option>`;
		})
		.join("");
	const select = `<label class="sr-only" for="probe-run-dataset">Dataset for run</label><select id="probe-run-dataset" class="du-select du-select-sm probe-dataset-select" name="dataset" data-dataset-key="aqven:run-dataset" aria-label="Dataset for run"${unavailable ? " disabled" : ""}>${options || '<option value="">No recorded datasets</option>'}</select>`;
	const action = (
		label: string,
		kind: "smoke" | "full",
		tip: string,
		disabled: boolean,
	): string => {
		const disabledTip = unavailable ? unavailableReason : smokeGate;
		const needsConfirm =
			kind === "full" && selected?.latestSmoke?.accepted !== true;
		return tooltip(
			disabled ? (kind === "smoke" ? unavailableReason : disabledTip) : tip,
			`<button type="${needsConfirm ? "button" : "submit"}" class="du-btn du-btn-sm du-btn-outline" formaction="/ui-actions/run" name="kind" value="${kind}" aria-label="${esc(tip)}"${kind === "full" ? ` data-requires-smoke data-enabled-tip="${esc(tip)}" data-disabled-tip="${esc(disabledTip)}"${needsConfirm ? ' data-confirm-open="full"' : ""}` : ""}${disabled ? " disabled" : ""}>${label}</button>`,
		);
	};
	const stabilityTip = "Run 10 full repetitions as a stability matrix";
	const stabilityDisabled = unavailable || !selected?.smokeAllowed;
	const stabilityDisabledTip = unavailable ? unavailableReason : smokeGate;
	const initialSmoke = selected?.latestSmoke;
	const initialSmokeText = initialSmoke
		? `Latest smoke: ${initialSmoke.status} · ${initialSmoke.startedAtLabel} · ${initialSmoke.runId.slice(0, 8)}`
		: "No smoke recorded for this probe_hash + dataset";
	return `<form method="post" action="/ui-actions/run" class="probe-run-launcher" data-probe-launcher>
<input type="hidden" name="probeId" value="${esc(input.probeId)}"><input type="hidden" name="back" value="${esc(input.back)}"><input type="hidden" name="smokeLimit" value="2">
${select}
${action("▶ Smoke", "smoke", "Run a 2-item smoke", unavailable)}
${action("▶ Full", "full", "Run the full selected dataset", unavailable || !selected?.smokeAllowed)}
${tooltip(
	stabilityDisabled ? stabilityDisabledTip : stabilityTip,
	`<button type="button" class="du-btn du-btn-sm du-btn-outline" formaction="/ui-actions/stabilize" name="n" value="10" aria-label="${esc(stabilityTip)}" data-requires-smoke data-confirm-open="stability" data-enabled-tip="${esc(stabilityTip)}" data-disabled-tip="${esc(stabilityDisabledTip)}"${stabilityDisabled ? " disabled" : ""}>▶▶ Stability</button>`,
)}
${unavailable ? `<span class="sr-only">${esc(unavailableReason)}</span>` : ""}
</form>
<dialog class="run-confirm-dialog" data-run-confirm aria-labelledby="run-confirm-title">
<form method="post" action="/ui-actions/run" class="run-confirm-form" data-confirm-form>
<input type="hidden" name="probeId" value="${esc(input.probeId)}"><input type="hidden" name="dataset" value="${esc(selected?.ref ?? "")}" data-confirm-dataset><input type="hidden" name="back" value="${esc(input.back)}"><input type="hidden" name="confirm" value="true"><input type="hidden" name="smokeLimit" value="2" data-confirm-smoke-limit><input type="hidden" name="kind" value="full" data-confirm-kind><input type="hidden" name="n" value="10" data-confirm-n disabled>
<h2 id="run-confirm-title" data-confirm-title>Confirm Full run</h2>
<p data-confirm-copy>Full runs the entire dataset. Launch only after the owner reviewed the latest smoke of this probe+dataset.</p>
<p class="run-confirm-smoke" data-confirm-smoke>${esc(initialSmokeText)}</p>
<a href="${initialSmoke ? `/runs/${encodeURIComponent(initialSmoke.runId)}` : "#"}" data-confirm-smoke-link target="_blank" rel="noopener">Open latest smoke ↗</a>
<div class="run-confirm-actions"><button type="button" class="du-btn du-btn-sm du-btn-outline" data-confirm-cancel autofocus>Cancel</button><button type="submit" class="du-btn du-btn-sm du-btn-primary" data-confirm-launch${initialSmoke?.status === "done" ? "" : " disabled"}>I reviewed — launch</button></div>
</form>
</dialog>`;
}
