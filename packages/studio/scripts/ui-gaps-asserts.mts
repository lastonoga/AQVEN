/**
 * R75/R76 fixture asserts (UI-gaps line). Run:
 *   npx tsx packages/studio/scripts/ui-gaps-asserts.mts
 *
 * Asserts the FAULT each scenario exists to catch, with in-memory fault
 * mutants (§6: narrow neutralisations computed here — never mutating the
 * working fixtures):
 *  - M1 «error run loses per-step replay reasons» → disabled-state asserts red;
 *  - M2 «validation scenario loses its issues» → strip/cards data asserts red;
 *  - M3 «healthy scenarios grow resume/validation keys» → byte-identity red.
 */
import assert from "node:assert/strict";
import {
	PROBE_ID,
	probeDetailScenario,
	runDetailScenario,
} from "../src/mocks/fixtures.ts";

let checks = 0;
const ok = (cond: boolean, msg: string) => {
	assert.ok(cond, msg);
	checks++;
};

/* ---- R75: probe validation scenario (marked reconstruction) ---- */
const validation = probeDetailScenario(PROBE_ID, "validation");
assert.ok(validation != null, "validation scenario resolves");
checks++;
const v = validation.validation;
assert.ok(v != null, "validation scenario carries the validation field");
checks++;
ok(v.issues.length === 3, "3 issues (content-hash / inference / golden)");
ok(v.warnings.length === 1, "1 warning");
ok(
	v.issues.every((i) => i.code && i.message && i.path && i.section),
	"every issue is data-first: code + message + path + section",
);
ok(
	v.issues.some((i) => i.section === "golden"),
	"golden-alignment routes to the Review tab",
);
ok(
	v.issues.some((i) => i.code === "content-hash-coverage"),
	"content-hash coverage issue present",
);

/* M2 mutant: issues dropped → the strip would render nothing for a broken
 * probe (the exact fault the UI line must catch). */
const m2 = { ...v, issues: [] };
let m2Red = false;
try {
	assert.ok(m2.issues.length === 3, "M2: issues must survive");
} catch {
	m2Red = true;
}
ok(m2Red, "M2 mutant kills the issues-count assert");

/* M3 mutant: healthy scenarios must NOT carry validation. */
for (const scenario of ["done-fresh", "running", "error", "no-runs"] as const) {
	const p = probeDetailScenario(PROBE_ID, scenario);
	assert.ok(p != null, `probe scenario ${scenario} resolves`);
	checks++;
	ok(
		!("validation" in p),
		`M3: healthy probe scenario ${scenario} carries NO validation key`,
	);
}

/* ---- R76: run resume/replay scenario data ---- */
const errorRun = runDetailScenario("error");
ok(
	errorRun.resume?.available === true,
	"error scenario: resume available (terminal durable, marked reconstruction)",
);
const failedStep = errorRun.steps.find((s) => s.id === "group");
assert.ok(failedStep != null, "error scenario has the failed group step");
checks++;
ok(
	failedStep.replayDisabledReason === undefined,
	"failed top-level step is replayable (no disabled reason)",
);
const siblings = errorRun.steps.filter((s) => s.id !== "group");
ok(siblings.length > 0, "error scenario has sibling steps");
ok(
	siblings.every(
		(s) =>
			s.replayDisabledReason ===
			"Replay requires a failed/error step in the source run",
	),
	"every success sibling carries the EXACT guard reason (honest disabled)",
);

/* M1 mutant: per-step reasons stripped → the UI would enable Replay on
 * steps the server will refuse (the exact fault R76 must catch). */
const m1Steps = errorRun.steps.map((s) => {
	const { replayDisabledReason: _drop, ...rest } = s;
	return rest;
});
let m1Red = false;
try {
	assert.ok(
		m1Steps
			.filter((s) => s.id !== "group")
			.every(
				(s) =>
					(s as { replayDisabledReason?: string }).replayDisabledReason ===
					"Replay requires a failed/error step in the source run",
			),
		"M1: reasons must survive",
	);
} catch {
	m1Red = true;
}
ok(m1Red, "M1 mutant kills the per-step reason assert");

const abortedRun = runDetailScenario("aborted");
ok(
	abortedRun.resume?.available === false,
	"aborted scenario: resume honestly disabled",
);
ok(
	abortedRun.resume?.disabledReason ===
		"Run has no durable workflow state; Resume is unavailable",
	"aborted scenario carries the EXACT server guard reason",
);

/* M3: healthy run scenarios must NOT carry resume/replay keys. */
for (const scenario of ["done-fresh", "running", "not_computed"] as const) {
	const r = runDetailScenario(scenario);
	ok(!("resume" in r), `M3: run scenario ${scenario} carries NO resume key`);
	ok(
		r.steps.every((s) => !("replayDisabledReason" in s)),
		`M3: run scenario ${scenario} steps carry NO replay keys`,
	);
}

console.log(
	`ui-gaps-asserts: ${checks} checks passed (M1/M2 mutants killed, M3 healthy controls green)`,
);
