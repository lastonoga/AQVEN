import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProbeValidationItem } from "@aqven/shared";
import {
	definitionReviewSearch,
	deriveProbeValidation,
	probeValidationEntries,
	restoreFocusToTrigger,
} from "./probe-validation";

const item = (message: string): ProbeValidationItem => ({
	code: "test-code",
	message,
});

test("validation badge is honest for unavailable, loading and request-error states", () => {
	assert.equal(
		deriveProbeValidation({ probeSelected: false }).kind,
		"unavailable",
	);
	assert.equal(
		deriveProbeValidation({ probeSelected: true, loading: true }).kind,
		"loading",
	);
	const failure = deriveProbeValidation({
		probeSelected: true,
		error: new Error("API offline"),
	});
	assert.equal(failure.kind, "error");
	assert.equal(failure.detail, "API offline");
});

test("loaded DTO derives clean, warnings and errors without invented statuses", () => {
	assert.equal(
		deriveProbeValidation({ probeSelected: true, data: {} }).kind,
		"clean",
	);
	assert.deepEqual(
		deriveProbeValidation({
			probeSelected: true,
			data: { validation: { issues: [], warnings: [item("w")] } },
		}),
		{
			kind: "warnings",
			label: "Build 1 warning",
			tone: "warning",
			issues: 0,
			warnings: 1,
			detail: null,
		},
	);
	const errors = deriveProbeValidation({
		probeSelected: true,
		data: {
			validation: { issues: [item("e1"), item("e2")], warnings: [item("w")] },
		},
	});
	assert.equal(errors.kind, "errors");
	assert.equal(errors.label, "Build 2 errors");
	assert.equal(errors.warnings, 1);
});

test("a stale DTO from another probe is never reported for the new route", () => {
	const model = deriveProbeValidation({
		probeSelected: true,
		probeId: "new-probe",
		loading: true,
		data: {
			id: "old-probe",
			validation: { issues: [item("old error")], warnings: [] },
		},
	});
	assert.equal(model.kind, "loading");
	assert.equal(model.issues, 0);
});

test("diagnostic entries retain every item and raw unknown metadata", () => {
	const unknown = {
		code: "future-code",
		message: "Future diagnostic",
		section: "future-section",
	} as unknown as ProbeValidationItem;
	const entries = probeValidationEntries({
		issues: [unknown],
		warnings: Array.from({ length: 120 }, (_, i) => item(`warning ${i}`)),
	});
	assert.equal(entries.length, 121);
	assert.equal(entries[0]?.item, unknown);
	assert.equal(entries[0]?.item.section, "future-section");
	assert.equal(entries.at(-1)?.item.message, "warning 119");
});

test("review selection preserves real URL state and focus returns to the trigger", () => {
	const search = definitionReviewSearch("?scenario=validation&tab=runs");
	const params = new URLSearchParams(search);
	assert.equal(params.get("scenario"), "validation");
	assert.equal(params.get("tab"), "definition");

	let focused = 0;
	restoreFocusToTrigger({ focus: () => focused++ });
	restoreFocusToTrigger(null);
	assert.equal(focused, 1);
});
