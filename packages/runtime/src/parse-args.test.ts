/**
 * CLI arg parsing — battle defect 2026-11-25 (matrix 2200 ran rep 1/10 instead
 * of the requested 3): the UI/API invocation sends `-n 3`, the old parser only
 * understood `--` tokens, so the flag fell into positionals and stabilize
 * defaulted to n=10. Fail-before target: restoring the `--`-only parser makes
 * the single-dash and invocation-wiring tests red.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseArgs } from "./parse-args";
import { buildPlatformInvocation } from "./ui-actions";

test("single-dash -n 3 is a flag with a value; positionals stay clean", () => {
	const parsed = parseArgs([
		"stabilize",
		"zone.clean-dedup",
		"--dataset",
		"d.json",
		"-n",
		"3",
		"--concurrency",
		"max",
		"--ui-launch",
		"launch-1",
	]);
	assert.equal(parsed.command, "stabilize");
	assert.deepEqual(parsed.positionals, ["zone.clean-dedup"]);
	assert.equal(parsed.flags.get("-n"), "3");
	assert.equal(parsed.flags.get("--dataset"), "d.json");
	assert.equal(parsed.flags.get("--concurrency"), "max");
	assert.equal(parsed.flags.get("--ui-launch"), "launch-1");
});

test("-- semantics are unchanged: values, bare flags, flag-after-flag", () => {
	const parsed = parseArgs([
		"run",
		"probe.x",
		"--dataset",
		"d.json",
		"--smoke",
		"--force",
		"--full",
	]);
	assert.deepEqual(parsed.positionals, ["probe.x"]);
	assert.equal(parsed.flags.get("--dataset"), "d.json");
	assert.equal(parsed.flags.get("--smoke"), "true");
	assert.equal(parsed.flags.get("--force"), "true");
	assert.equal(parsed.flags.get("--full"), "true");
	// A single-dash VALUE after a -- flag is still consumed (old semantics).
	const dashValue = parseArgs(["run", "p", "--model", "-weird-model"]);
	assert.equal(dashValue.flags.get("--model"), "-weird-model");
});

test("bare single-dash flag is true; a lone - stays a positional", () => {
	const bare = parseArgs(["stabilize", "p", "-n", "--full"]);
	assert.equal(bare.flags.get("-n"), "true");
	assert.equal(bare.flags.get("--full"), "true");
	assert.deepEqual(bare.positionals, ["p"]);
	const noteText = parseArgs(["note", "--run", "r", "-", "kept", "text"]);
	assert.deepEqual(noteText.positionals, ["-", "kept", "text"]);
});

test("REAL invocation wiring: stabilize n=3 reaches the parser as a flag", () => {
	// The exact arg list UiRunController spawns — parsed the way cli.ts main()
	// parses process.argv. Mutant target: the old --only parser loses -n here.
	const invocation = buildPlatformInvocation({
		cwd: "/project",
		launchId: "launch-wiring",
		action: {
			type: "stabilize",
			probeId: "zone.clean-dedup",
			dataset: "data/input.json",
			n: 3,
		},
	});
	const cliIndex = invocation.args.findIndex((arg) =>
		arg.endsWith("packages/runtime/src/cli.ts"),
	);
	assert.ok(cliIndex >= 0);
	const parsed = parseArgs(invocation.args.slice(cliIndex + 1));
	assert.equal(parsed.command, "stabilize");
	assert.deepEqual(parsed.positionals, ["zone.clean-dedup"]);
	assert.equal(parsed.flags.get("-n"), "3");
	assert.equal(Number(parsed.flags.get("-n")), 3);
});

test("smoke/full/resume/replay invocation paths keep their -- flags parseable", () => {
	const parse = (args: string[]) => {
		const cliIndex = args.findIndex((arg) => arg.endsWith("cli.ts"));
		return parseArgs(args.slice(cliIndex + 1));
	};
	const smoke = parse(
		buildPlatformInvocation({
			cwd: "/project",
			launchId: "L",
			action: {
				type: "run",
				probeId: "p",
				kind: "smoke",
				dataset: "d.json",
				smokeLimit: 10,
			},
		}).args,
	);
	assert.equal(smoke.flags.get("--smoke"), "10");
	assert.deepEqual(smoke.positionals, ["p"]);
	const full = parse(
		buildPlatformInvocation({
			cwd: "/project",
			launchId: "L",
			action: { type: "run", probeId: "p", kind: "full", dataset: "d.json" },
		}).args,
	);
	assert.equal(full.flags.get("--full"), "true");
	const restart = parse(
		buildPlatformInvocation({
			cwd: "/project",
			launchId: "L",
			action: { type: "resume", runId: "run-1", restart: true },
		}).args,
	);
	assert.equal(restart.flags.get("--restart"), "true");
	assert.deepEqual(restart.positionals, ["run-1"]);
	const replay = parse(
		buildPlatformInvocation({
			cwd: "/project",
			launchId: "L",
			action: { type: "replay", runId: "run-1", stepId: "merge" },
		}).args,
	);
	assert.equal(replay.flags.get("--step"), "merge");

	const configGovernedRun = parse(
		buildPlatformInvocation({
			cwd: "/project",
			launchId: "L",
			action: {
				type: "run",
				probeId: "p",
				kind: "full",
				dataset: "d.json",
				options: { retry: "standard" },
			},
		}).args,
	);
	assert.equal(configGovernedRun.flags.has("--concurrency"), false);
	assert.equal(configGovernedRun.flags.get("--retry"), "standard");
});
