import assert from "node:assert/strict";
import { test } from "node:test";
import { StatusBadge } from "@/components/core";
import { axisTone } from "@/features/matrix/field-stability-card";
import {
	CONTROLLER_ALERT_CODES,
	CONTROLLER_ALERT_SEVERITIES,
	CONTROLLER_HEALTH_STATES,
	ISSUE_KINDS,
	ITEM_STABILITY_STATES,
} from "@aqven/db/enums";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	DOMAINS,
	DOMAIN_ENUMS,
	type StatusDomain,
	controllerAlertCodeMeta,
	controllerAlertSeverityTone,
	controllerHealthTone,
	isRetryableOrchestratorJobPhase,
	ratioTone,
	statusMeta,
} from "./tones";

test("ratioTone honors explicit probe threshold and falls back when omitted", () => {
	// Default fallback (0.95 / 0.8) when threshold is omitted or non-finite
	assert.equal(ratioTone(0.95), "success");
	assert.equal(ratioTone(0.94), "warning");
	assert.equal(ratioTone(0.8), "warning");
	assert.equal(ratioTone(0.79), "error");
	assert.equal(ratioTone(0.96, Number.NaN), "success");
	assert.equal(ratioTone(0.85, Number.NaN), "warning");

	// Explicit threshold (success >= t, warning >= t * 0.85, error < t * 0.85)
	assert.equal(ratioTone(0.85, 0.85), "success");
	assert.equal(ratioTone(0.75, 0.85), "warning"); // >= 0.7225
	assert.equal(ratioTone(0.7, 0.85), "error"); // < 0.7225

	assert.equal(ratioTone(0.6, 0.6), "success");
	assert.equal(ratioTone(0.52, 0.6), "warning"); // >= 0.51
	assert.equal(ratioTone(0.5, 0.6), "error"); // < 0.51

	// FieldStabilityCard axisTone uses declared threshold (or 0.85 fallback)
	assert.equal(axisTone(0.72, 0.7), "success");
	assert.equal(axisTone(0.62, 0.7), "warning"); // >= 0.595
	assert.equal(axisTone(0.55, 0.7), "error");
	assert.equal(axisTone(0.86), "success");
});

test("issueKind and itemStability derive from @aqven/db/enums with neutral raw fallback", () => {
	assert.deepEqual(DOMAIN_ENUMS.issueKind, ISSUE_KINDS);
	assert.deepEqual(DOMAIN_ENUMS.itemStability, ITEM_STABILITY_STATES);

	assert.equal(statusMeta("issueKind", "blind").tone, "warning");
	assert.equal(statusMeta("issueKind", "blind").label, "blind spot");
	assert.equal(statusMeta("issueKind", "flaky").tone, "info");
	assert.equal(statusMeta("issueKind", "flaky").label, "flaky");

	assert.equal(statusMeta("itemStability", "stable").tone, "success");
	assert.equal(statusMeta("itemStability", "stable").label, "stable");
	assert.equal(statusMeta("itemStability", "flaky").tone, "warning");
	assert.equal(statusMeta("itemStability", "flaky").label, "flaky");
	assert.equal(statusMeta("itemStability", "never").tone, "error");
	assert.equal(statusMeta("itemStability", "never").label, "never");

	// Unknown values degrade gracefully to neutral badge with raw value
	const unknownIssue = statusMeta("issueKind", "drift_outlier");
	assert.equal(unknownIssue.tone, "neutral");
	assert.equal(unknownIssue.label, "drift_outlier");
	assert.match(unknownIssue.tip ?? "", /Unknown value in domain issueKind/);

	const unknownStab = statusMeta("itemStability", "intermittent");
	assert.equal(unknownStab.tone, "neutral");
	assert.equal(unknownStab.label, "intermittent");
	assert.match(unknownStab.tip ?? "", /Unknown value in domain itemStability/);

	// Every registered StatusDomain covers every value in DOMAIN_ENUMS[domain]
	for (const domain of Object.keys(DOMAIN_ENUMS) as StatusDomain[]) {
		for (const val of DOMAIN_ENUMS[domain]) {
			assert.ok(DOMAINS[domain][val], `missing DOMAINS.${domain}.${val}`);
		}
	}

	const badgeHtml = renderToStaticMarkup(
		React.createElement(StatusBadge, {
			domain: "issueKind",
			value: "future_kind",
			size: "xs",
			soft: true,
		}),
	);
	assert.ok(badgeHtml.includes("future_kind"));
	assert.ok(badgeHtml.includes('data-unknown="true"'));
});

test("controller health, alert severities, alert codes, network_wait, and batch_sync derive strictly from @aqven/db/enums", () => {
	// network_wait & batch_sync
	const netWait = statusMeta("orchestratorJobPhase", "network_wait");
	assert.equal(netWait.tone, "warning");
	assert.equal(netWait.live, true);
	assert.equal(netWait.label, "Network Wait");

	const batchSync = statusMeta("orchestratorJobKind", "batch_sync");
	assert.equal(batchSync.tone, "info");
	assert.equal(batchSync.label, "Batch Sync");

	assert.equal(isRetryableOrchestratorJobPhase("failed"), true);
	assert.equal(isRetryableOrchestratorJobPhase("cancelled"), true);
	assert.equal(isRetryableOrchestratorJobPhase("crash_loop_backoff"), true);
	assert.equal(isRetryableOrchestratorJobPhase("network_wait"), true);
	assert.equal(isRetryableOrchestratorJobPhase("running"), false);
	assert.equal(isRetryableOrchestratorJobPhase("unknown_phase"), false);

	// CONTROLLER_HEALTH_STATES
	assert.deepEqual(DOMAIN_ENUMS.controllerHealth, CONTROLLER_HEALTH_STATES);
	assert.equal(controllerHealthTone("healthy"), "success");
	assert.equal(controllerHealthTone("degraded"), "warning");
	assert.equal(controllerHealthTone("critical"), "error");
	assert.equal(controllerHealthTone("stopped"), "neutral");
	assert.equal(controllerHealthTone("unknown_state"), "neutral");
	assert.equal(
		statusMeta("controllerHealth", "unknown_state").label,
		"unknown_state",
	);

	// CONTROLLER_ALERT_SEVERITIES
	assert.deepEqual(
		DOMAIN_ENUMS.controllerAlertSeverity,
		CONTROLLER_ALERT_SEVERITIES,
	);
	assert.equal(controllerAlertSeverityTone("critical"), "error");
	assert.equal(controllerAlertSeverityTone("warning"), "warning");
	assert.equal(controllerAlertSeverityTone("info"), "info");
	assert.equal(controllerAlertSeverityTone("future_sev"), "neutral");

	// CONTROLLER_ALERT_CODES
	for (const code of CONTROLLER_ALERT_CODES) {
		const meta = controllerAlertCodeMeta(code);
		assert.equal(meta.known, true, `alert code "${code}" should be known`);
		assert.ok(meta.label.length > 0);
	}
	const unknownCode = controllerAlertCodeMeta("future_invariant_code");
	assert.equal(unknownCode.known, false);
	assert.equal(unknownCode.tone, "neutral");
	assert.equal(unknownCode.label, "future_invariant_code");
});
