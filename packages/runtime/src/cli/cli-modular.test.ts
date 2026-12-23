import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stopControllerIfRunning } from "../controller";
import { runCli } from "./main";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"..",
	"..",
);
const REPO_NODE_MODULES = path.join(REPO_ROOT, "node_modules");

async function captureCli(
	argv: string[],
	envOverrides: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
	const outLines: string[] = [];
	const errLines: string[] = [];
	const origLog = console.log;
	const origErr = console.error;
	const prevEnv = new Map<string, string | undefined>();

	for (const [k, v] of Object.entries(envOverrides)) {
		prevEnv.set(k, process.env[k]);
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}

	console.log = (...args: unknown[]) => {
		outLines.push(args.map(String).join(" "));
	};
	console.error = (...args: unknown[]) => {
		errLines.push(args.map(String).join(" "));
	};

	try {
		const code = await runCli(argv);
		return {
			code,
			stdout: outLines.join("\n"),
			stderr: errLines.join("\n"),
		};
	} finally {
		console.log = origLog;
		console.error = origErr;
		for (const [k, v] of prevEnv) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

test("modular runCli: --help, controller lifecycle (status/start/logs/stop), $0 probe validate & pipeline validate, and --controller probe run", async () => {
	const workspaceRoot = mkdtempSync(path.join(tmpdir(), "aqven-cli-mod-"));
	writeFileSync(
		path.join(workspaceRoot, "package.json"),
		JSON.stringify({ name: "cli-test-ws", private: true, type: "module" }),
		"utf8",
	);
	symlinkSync(
		REPO_NODE_MODULES,
		path.join(workspaceRoot, "node_modules"),
		"dir",
	);
	const probesDir = path.join(workspaceRoot, "probes");
	const pipelinesDir = path.join(workspaceRoot, "pipelines");
	const dbUrl = `file:${path.join(workspaceRoot, ".aqven", "platform.db")}`;
	const infoFile = path.join(workspaceRoot, ".aqven", "controller.json");
	mkdirSync(path.join(probesDir, "sample"), { recursive: true });
	mkdirSync(path.join(pipelinesDir, "sample-pipe"), { recursive: true });

	const datasetPath = path.join(workspaceRoot, "dataset.json");
	writeFileSync(datasetPath, JSON.stringify({ items: ["one"] }));

	writeFileSync(
		path.join(probesDir, "sample", "probe.ts"),
		`import { readFileSync } from "node:fs";
import { defineWorkflow } from "@aqven/patterns";
import { defineProbe } from "@aqven/runtime";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";

const model = new MockLanguageModelV3({
  provider: "mock",
  modelId: "cli-test-model",
  doGenerate: async () => ({
    content: [{ type: "text", text: JSON.stringify({ label: "alpha" }) }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 3, noCache: 3 },
      outputTokens: { total: 3, text: 3 },
    },
    warnings: [],
  }),
});

const wf = defineWorkflow({
  id: "cli.sample",
  name: "CLI Sample",
  input: z.object({ items: z.array(z.string()) }),
  result: z.object({ label: z.string() }).strict(),
  inferences: {
    classify: {
      agent: {
        name: "classifier",
        instructions: "Return JSON with label.",
        model,
      },
      prompt: (data: { items: string[] }) => "Classify: " + data.items.join(","),
      output: z.object({ label: z.string() }).strict(),
    },
  },
  build: (inf, { chain }) =>
    chain.andAgent(
      ({ data }) => inf.classify.prompt(data),
      inf.classify.agent,
      {
        schema: inf.classify.output,
      },
    ),
});

export const probe = defineProbe({
  id: "cli.sample",
  version: 1,
  description: "Sample modular CLI probe",
  prepareInput: async ({ datasetPath }: { datasetPath: string }) =>
    JSON.parse(readFileSync(datasetPath, "utf8")),
  workflow: wf,
  evaluate: ({ check, metric }) => ({
    checks: [
      check.everyItem({
        name: "non_empty_label",
        items: ({ result }) => [result],
        where: (item) => item.label.trim().length > 0,
      }),
    ],
    metrics: [metric.retryRate()],
  }),
});
`,
		"utf8",
	);

	writeFileSync(
		path.join(pipelinesDir, "sample-pipe", "pipeline.ts"),
		`import { z } from "zod";
import { definePipeline } from "@aqven/runtime";
import { probe as sampleProbe } from "../../probes/sample/probe";

export const pipeline = definePipeline({
  id: "cli.sample-pipe",
  version: 1,
  description: "Sample modular CLI pipeline",
  input: z.object({ items: z.array(z.string()) }),
  prepareItems: async () => [{ key: "item-1", input: { items: ["one"] } }],
  build: ({ chain }) =>
    chain.andProbe(sampleProbe, {
      id: "s1",
      adapt: ({ data }) => data,
    }),
});
`,
		"utf8",
	);

	const env = {
		AQVEN_WORKSPACE_ROOT: workspaceRoot,
		PLATFORM_DB_URL: dbUrl,
		AQVEN_DB_URL: dbUrl,
		PROBE_DIR: probesDir,
	};

	try {
		// 1. --help includes controller subcommand
		const helpRes = await captureCli(["--help"], env);
		assert.equal(helpRes.code, 0);
		assert.match(
			helpRes.stdout,
			/aqven controller \[start\|stop\|status\|logs\]/,
		);

		// 2. $0 `probes`, `probe validate`, and `pipeline validate --json` run in-process without starting a daemon!
		const probesList = await captureCli(["probes"], env);
		assert.equal(probesList.code, 0);
		assert.match(probesList.stdout, /cli\.sample/);
		assert.equal(
			existsSync(infoFile),
			false,
			"probes must not boot controller",
		);

		const probeVal = await captureCli(["probe", "validate", "cli.sample"], env);
		assert.equal(probeVal.code, 0, `${probeVal.stdout}\n${probeVal.stderr}`);
		assert.match(probeVal.stdout, /cli\.sample: valid/);
		assert.equal(
			existsSync(infoFile),
			false,
			"$0 probe validate must not boot controller",
		);

		const pipeVal = await captureCli(
			["pipeline", "validate", "cli.sample-pipe", "--json"],
			env,
		);
		assert.equal(pipeVal.code, 0, `${pipeVal.stdout}\n${pipeVal.stderr}`);
		const pipeJson = JSON.parse(pipeVal.stdout) as {
			valid: boolean;
			stageCount: number;
		};
		assert.equal(pipeJson.valid, true);
		assert.equal(pipeJson.stageCount, 1);
		assert.equal(
			existsSync(infoFile),
			false,
			"$0 pipeline validate must not boot controller",
		);

		// 3. `controller status` -> stopped
		const st0 = await captureCli(["controller", "status", "--json"], env);
		assert.equal(st0.code, 0);
		assert.equal(
			(JSON.parse(st0.stdout) as { running: boolean }).running,
			false,
		);

		// 4. `controller start` -> running
		const started = await captureCli(["controller", "start", "--json"], env);
		assert.equal(started.code, 0, started.stderr);
		const startedJson = JSON.parse(started.stdout) as {
			ok: boolean;
			running: boolean;
			health: { pid: number };
		};
		assert.equal(startedJson.running, true);
		assert.notEqual(startedJson.health.pid, process.pid);

		// 5. `run --controller` delegates to the running controller daemon and prints exact standard CLI output
		const runRes = await captureCli(
			[
				"run",
				"cli.sample",
				"--dataset",
				datasetPath,
				"--smoke",
				"1",
				"--controller",
			],
			env,
		);
		assert.equal(runRes.code, 0, `${runRes.stdout}\n${runRes.stderr}`);
		assert.match(runRes.stdout, /run [0-9a-f-]{36} probe=cli\.sample/);
		assert.match(runRes.stdout, /status=done/);

		// 5b. `pipeline run --controller` delegates `pipeline_run` to controller daemon
		const pipeRunRes = await captureCli(
			[
				"pipeline",
				"run",
				"cli.sample-pipe",
				"--dataset",
				datasetPath,
				"--smoke",
				"1",
				"--controller",
			],
			env,
		);
		assert.equal(
			pipeRunRes.code,
			0,
			`${pipeRunRes.stdout}\n${pipeRunRes.stderr}`,
		);
		assert.match(
			pipeRunRes.stdout,
			/pipeline_run [0-9a-f-]{36} pipeline=cli\.sample-pipe/,
		);
		assert.match(pipeRunRes.stdout, /status=done/);

		// 5c. `stabilize -n 2 --controller` delegates `matrix_run` to controller daemon
		const stabRes = await captureCli(
			[
				"stabilize",
				"cli.sample",
				"--dataset",
				datasetPath,
				"-n",
				"2",
				"--controller",
			],
			env,
		);
		assert.equal(stabRes.code, 0, `${stabRes.stdout}\n${stabRes.stderr}`);
		assert.match(stabRes.stdout, /rep 1\/2: run [0-9a-f]{8} done/);
		assert.match(stabRes.stdout, /rep 2\/2: run [0-9a-f]{8} done/);

		// 5d. `db gc --keep-days 0 --json` runs unified storage GC cleanly
		const gcRes = await captureCli(
			["db", "gc", "--keep-days", "0", "--json"],
			env,
		);
		assert.equal(gcRes.code, 0, `${gcRes.stdout}\n${gcRes.stderr}`);
		const gcJson = JSON.parse(gcRes.stdout) as {
			dryRun: boolean;
			checkpoints: { statesDeleted: number };
		};
		assert.equal(gcJson.dryRun, false);
		assert.ok(
			gcJson.checkpoints.statesDeleted >= 2,
			`expected settled probe & pipeline checkpoints to be garbage-collected (got ${gcJson.checkpoints.statesDeleted})`,
		);

		// 6. `controller logs --json` & `controller stop --json`
		const logsRes = await captureCli(["controller", "logs", "--json"], env);
		assert.equal(logsRes.code, 0);
		assert.equal((JSON.parse(logsRes.stdout) as { ok: boolean }).ok, true);

		const stopRes = await captureCli(["controller", "stop", "--json"], env);
		assert.equal(stopRes.code, 0);
		assert.equal(
			(JSON.parse(stopRes.stdout) as { stopped: boolean }).stopped,
			true,
		);

		const stAfter = await captureCli(["controller", "status", "--json"], env);
		assert.equal(stAfter.code, 0);
		assert.equal(
			(JSON.parse(stAfter.stdout) as { running: boolean }).running,
			false,
		);
	} finally {
		await stopControllerIfRunning({ workspaceRoot, dbUrl }).catch(() => {});
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
});
