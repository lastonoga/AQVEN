import assert from "node:assert/strict";
import { test } from "node:test";
import {
	probeLauncherHtml,
	runControlsHtml,
	stepControlsHtml,
} from "./ui-controls";

test("owned running controls are real POST forms; paused state offers Unpause", () => {
	const running = runControlsHtml({
		runId: "run-1",
		live: true,
		failed: false,
		control: { ownership: "ui", pid: 42, alive: true, paused: false },
		back: "/probes/probe.ui?tab=runs",
	});
	assert.match(running, /action="\/ui-actions\/pause"/);
	assert.match(running, /action="\/ui-actions\/stop"/);
	assert.match(running, /name="back" value="\/probes\/probe.ui\?tab=runs"/);
	assert.match(running, /aria-label="Pause run run-1"/);
	assert.match(running, /aria-label="Stop run run-1"/);
	assert.doesNotMatch(running, /disabled/);
	const paused = runControlsHtml({
		runId: "run-1",
		live: true,
		failed: false,
		control: { ownership: "ui", pid: 42, alive: true, paused: true },
		back: "/",
	});
	assert.match(paused, /action="\/ui-actions\/unpause"/);
	assert.doesNotMatch(paused, /action="\/ui-actions\/pause"/);
});

test("foreign running controls are disabled with an ownership explanation", () => {
	const html = runControlsHtml({
		runId: "cli-1",
		live: true,
		failed: false,
		control: { ownership: "external" },
		back: "/",
	});
	assert.match(html, /disabled/);
	assert.match(html, /started outside the UI/);
	assert.match(html, /data-tip="/);
	const buttons = html.match(/<button\b[^>]*>/g) ?? [];
	assert.equal(buttons.length, 2);
	assert.ok(buttons.every((button) => button.includes("disabled")));
});

test("failed runs resume and an owned dead running run restarts", () => {
	const failed = runControlsHtml({
		runId: "failed-1",
		live: false,
		failed: true,
		control: { ownership: "external" },
		back: "/",
	});
	assert.match(failed, /action="\/ui-actions\/resume"/);
	assert.match(failed, /↻ Resume/);
	assert.doesNotMatch(failed, /name="restart"/);
	const orphaned = runControlsHtml({
		runId: "orphan-1",
		live: true,
		failed: false,
		control: { ownership: "ui", pid: 42, alive: false, paused: false },
		back: "/",
	});
	assert.match(orphaned, /name="restart" value="true"/);
	assert.match(orphaned, /↻ Restart/);
});

test("aborted crashed run offers Restart only when a running durable checkpoint is available", () => {
	const available = runControlsHtml({
		runId: "aborted-1",
		live: false,
		failed: true,
		aborted: true,
		restartAvailable: true,
		control: { ownership: "ui", pid: 42, alive: false, paused: false },
		back: "/",
	});
	assert.match(available, /↻ Restart/);
	assert.match(available, /name="restart" value="true"/);
	assert.doesNotMatch(available, /disabled/);
	const legacy = runControlsHtml({
		runId: "legacy-aborted",
		live: false,
		failed: true,
		aborted: true,
		restartAvailable: false,
		restartDisabledReason: "No running durable checkpoint is recorded",
		control: { ownership: "ui", pid: 42, alive: false, paused: false },
		back: "/",
	});
	assert.match(legacy, /disabled/);
	assert.match(legacy, /No running durable checkpoint/);
});

test("unavailable launchers explain the actual missing prerequisite", () => {
	const html = probeLauncherHtml({
		probeId: "historical.probe",
		back: "/",
		datasets: [],
		unavailableReason: "This historical probe is not in the current registry",
	});
	const tips = html.match(/data-tip="[^"]+"/g) ?? [];
	assert.ok(tips.every((tip) => tip.includes("not in the current registry")));
	const launcher = html.split("</form>")[0];
	const buttons = launcher.match(/<button\b[^>]*>/g) ?? [];
	assert.equal(buttons.length, 3);
	assert.ok(buttons.every((button) => button.includes("disabled")));
});

test("probe launcher has one remembered dataset select and honest smoke gates", () => {
	const html = probeLauncherHtml({
		probeId: "probe.ui",
		back: "/probes/probe.ui",
		selectedDataset: "b.json",
		datasets: [
			{ ref: "a.json", label: "a.json", smokeAllowed: true },
			{ ref: "b.json", label: "b.json", smokeAllowed: false },
		],
	});
	assert.equal((html.match(/id="probe-run-dataset"/g) ?? []).length, 1);
	assert.match(html, /data-dataset-key="aqven:run-dataset"/);
	assert.match(html, /<option value="a.json" data-smoke-ok="true"[^>]*>/);
	assert.match(
		html,
		/<option value="b.json" data-smoke-ok="false"[^>]* selected>/,
	);
	assert.match(html, /formaction="\/ui-actions\/run"/);
	assert.match(html, /name="kind" value="smoke"/);
	assert.match(html, /name="kind" value="full"/);
	assert.match(html, /formaction="\/ui-actions\/stabilize"/);
	assert.match(html, /name="n" value="10"/);
	assert.match(html, /▶▶ Stability/);
	assert.match(html, /disabled/);
	assert.match(
		html,
		/requires a done smoke for the current probe_hash and selected dataset/,
	);
});

test("failed top-level step offers replay with honest prefix semantics and crash-only restart", () => {
	const html = stepControlsHtml({
		runId: "run-1",
		stepId: "merge",
		back: "/runs/run-1#steps",
		topLevel: true,
		runTerminal: true,
		restartAvailable: false,
	});
	assert.match(html, /action="\/ui-actions\/replay"/);
	assert.match(html, /name="stepId" value="merge"/);
	assert.match(html, /Replay from step/);
	assert.match(
		html,
		/New run: steps before merge restore from the journal; merge and following steps recompute/,
	);
	assert.match(html, /Restart run/);
	assert.match(html, /crash recovery/);
	const restart = html.match(
		/<form method="post" action="\/ui-actions\/resume"[\s\S]*?<\/form>/,
	)?.[0];
	assert.match(restart ?? "", /disabled/);
});

test("Full requires confirmation until the latest smoke is accepted; Stability always confirms", () => {
	const unreviewed = probeLauncherHtml({
		probeId: "probe.ui",
		back: "/probes/probe.ui",
		selectedDataset: "a.json",
		datasets: [
			{
				ref: "a.json",
				label: "a.json",
				smokeAllowed: true,
				latestSmoke: {
					runId: "smoke-1",
					status: "done",
					startedAt: "2026-11-22T12:00:00.000Z",
					startedAtLabel: "22 Nov, 12:00 UTC",
					accepted: false,
				},
			},
		],
	});
	assert.match(unreviewed, /data-confirm-open="full"/);
	assert.match(unreviewed, /data-confirm-open="stability"/);
	assert.match(unreviewed, /Stability runs N full runs|data-confirm-copy/);
	assert.match(unreviewed, /Latest smoke: done · 22 Nov, 12:00 UTC · smoke-1/);
	assert.match(unreviewed, /data-run-confirm/);
	const accepted = probeLauncherHtml({
		probeId: "probe.ui",
		back: "/",
		selectedDataset: "a.json",
		datasets: [
			{
				ref: "a.json",
				label: "a.json",
				smokeAllowed: true,
				latestSmoke: {
					runId: "smoke-1",
					status: "done",
					startedAt: "2026-11-22T12:00:00.000Z",
					startedAtLabel: "22 Nov, 12:00 UTC",
					accepted: true,
				},
			},
		],
	});
	const full = accepted.match(
		/<button type="submit"[^>]*name="kind" value="full"[^>]*>/,
	)?.[0];
	assert.ok(full);
	assert.doesNotMatch(full, /data-confirm-open/);
	assert.match(accepted, /data-confirm-open="stability"/);
});

test("legacy replay shows the durable-state reason instead of a false success", () => {
	const html = stepControlsHtml({
		runId: "legacy-1",
		stepId: "merge",
		back: "/",
		topLevel: true,
		runTerminal: false,
		restartAvailable: false,
		replayDisabledReason: "No durable workflow state is recorded for this run",
	});
	const replay = html.match(
		/<form method="post" action="\/ui-actions\/replay"[\s\S]*?<\/form>/,
	)?.[0];
	assert.match(replay ?? "", /disabled/);
	assert.match(replay ?? "", /No durable workflow state/);
});

test("nested or non-terminal step replay is disabled with the actual reason", () => {
	const nested = stepControlsHtml({
		runId: "run-1",
		stepId: "dedup-cluster[cluster-0001]",
		back: "/",
		topLevel: false,
		runTerminal: true,
		restartAvailable: false,
	});
	const replay = nested.match(
		/<form method="post" action="\/ui-actions\/replay"[\s\S]*?<\/form>/,
	)?.[0];
	assert.match(replay ?? "", /disabled/);
	assert.match(
		replay ?? "",
		/only exact top-level workflow steps are replayable/,
	);
	const orphaned = stepControlsHtml({
		runId: "run-2",
		stepId: "merge",
		back: "/",
		topLevel: true,
		runTerminal: false,
		restartAvailable: true,
	});
	const orphanedReplay = orphaned.match(
		/<form method="post" action="\/ui-actions\/replay"[\s\S]*?<\/form>/,
	)?.[0];
	assert.match(orphanedReplay ?? "", /disabled/);
	assert.match(orphanedReplay ?? "", /terminal failed or aborted run/);
	assert.match(orphaned, /name="restart" value="true"/);
	assert.doesNotMatch(
		orphaned.match(
			/<form method="post" action="\/ui-actions\/resume"[\s\S]*?<\/form>/,
		)?.[0] ?? "",
		/disabled/,
	);
});
