import assert from "node:assert/strict";
import { test } from "node:test";
import { fmtCountNoun, fmtDuration } from "./format";
import { humanizeTechnicalError } from "./humanize-error";

test("fmtDuration formats sub-minute durations in seconds and multi-minute/hour/day durations humanly", () => {
	assert.equal(fmtDuration(null), "—");
	assert.equal(fmtDuration(undefined), "—");
	assert.equal(fmtDuration(58_600), "58.6s");
	assert.equal(fmtDuration(450), "0.5s");
	assert.equal(fmtDuration(60_000), "1m");
	assert.equal(fmtDuration(860_000), "14m 20s");
	assert.equal(fmtDuration(3_600_000), "1h");
	assert.equal(fmtDuration(11_640_000), "3h 14m");
	assert.equal(fmtDuration(1_045_621_600), "12d 2h");
});

test("fmtCountNoun pluralizes singular and irregular nouns cleanly", () => {
	assert.equal(fmtCountNoun(0, "batch", "batches"), "0 batches");
	assert.equal(fmtCountNoun(1, "batch", "batches"), "1 batch");
	assert.equal(fmtCountNoun(2, "batch", "batches"), "2 batches");
	assert.equal(fmtCountNoun(1, "active task"), "1 active task");
	assert.equal(fmtCountNoun(4, "model route"), "4 model routes");
});

test("humanizeTechnicalError translates raw provider/network/SQLite errors into plain English while preserving verbatim raw text", () => {
	const creditErr =
		"This batch is estimated to cost $76.77, which exceeds your available balance of $24.13. Add credits at https://openrouter.ai/settings/credits and resubmit.";
	const hCredit = humanizeTechnicalError(creditErr);
	assert.equal(hCredit.headline, "Not enough provider credits for this batch");
	assert.ok(hCredit.hint?.includes("credit hold"));
	assert.equal(hCredit.raw, creditErr);
	assert.equal(hCredit.showTechnicalDetails, true);

	const pinErr =
		'HTTP 404: {"error":{"message":"No endpoints found matching provider.only: morph/fp8 for :batch"}}';
	const hPin = humanizeTechnicalError(pinErr);
	assert.equal(
		hPin.headline,
		"Selected provider does not support batch mode for this model",
	);
	assert.equal(hPin.raw, pinErr);
	assert.equal(hPin.showTechnicalDetails, true);

	const netErr = "Unable to make request: TypeError: fetch failed";
	const hNet = humanizeTechnicalError(netErr);
	assert.equal(
		hNet.headline,
		"Temporary network connection drop while contacting provider",
	);
	assert.equal(hNet.raw, netErr);

	const busyErr = "SQLITE_BUSY: database is locked";
	const hBusy = humanizeTechnicalError(busyErr);
	assert.equal(hBusy.headline, "Temporary local database write contention");
	assert.equal(hBusy.raw, busyErr);

	const crashErr = "CrashLoopBackOff exhausted (6 crashes > max_crashes=5)";
	const hCrash = humanizeTechnicalError(crashErr);
	assert.equal(
		hCrash.headline,
		"Stopped after reaching the automatic restart limit",
	);
	assert.equal(hCrash.raw, crashErr);

	const shortClean = "Cancelled by operator";
	const hClean = humanizeTechnicalError(shortClean);
	assert.equal(hClean.headline, shortClean);
	assert.equal(hClean.showTechnicalDetails, false);

	const localCancelWarn =
		"Cancelled locally — provider did not cancel remote job (Batch cancellation is not enabled for this organization.)";
	const hCancel = humanizeTechnicalError(localCancelWarn);
	assert.equal(
		hCancel.headline,
		"Detached locally — provider does not support remote batch cancellation",
	);
	assert.equal(hCancel.raw, localCancelWarn);
	assert.equal(hCancel.showTechnicalDetails, true);

	const stageEpipe =
		'Run failed: Stage "entity.extract-batched" failed: write EPIPE [step "extract"]. Partial data, no verdict.';
	const hStageEpipe = humanizeTechnicalError(stageEpipe);
	assert.equal(
		hStageEpipe.headline,
		'Stage "entity.extract-batched" (step "extract"): Temporary worker connection drop (broken socket pipe)',
	);
	assert.equal(hStageEpipe.raw, stageEpipe);
	assert.equal(hStageEpipe.showTechnicalDetails, true);

	const stageHangUp =
		'Stage "entity.extract-batched" failed: socket hang up [step "extract"]';
	const hStageHangUp = humanizeTechnicalError(stageHangUp);
	assert.equal(
		hStageHangUp.headline,
		'Stage "entity.extract-batched" (step "extract"): Temporary network connection drop while contacting provider',
	);
	assert.equal(hStageHangUp.raw, stageHangUp);
});
