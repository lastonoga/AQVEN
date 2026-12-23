import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createPlatformDb } from "@aqven/db";
import { startApiServer } from "./server";

function touchFuture(filePath: string, offsetMs: number): void {
	const t = (Date.now() + offsetMs) / 1000;
	utimesSync(filePath, t, t);
}

test("project-agnostic zero-restart hot reload: updates transitive external dependencies, probes, pipelines, and CLI DB writes in place", async () => {
	const runtimeIndexUrl = pathToFileURL(
		path.resolve("packages/runtime/src/index.ts"),
	).href;
	const patternsIndexUrl = pathToFileURL(
		path.resolve("packages/patterns/src/index.ts"),
	).href;
	const matchingIndexUrl = pathToFileURL(
		path.resolve("packages/matching/src/index.ts"),
	).href;
	const zodUrl = pathToFileURL(path.resolve("node_modules/zod/index.js")).href;

	// Arbitrary custom directory layout (NOT named `probes` or `example`)
	const root = mkdtempSync(path.join(os.tmpdir(), "aqven-agnostic-hr-"));
	writeFileSync(
		path.join(root, "package.json"),
		JSON.stringify({
			name: "arbitrary-workspace",
			private: true,
			type: "module",
		}),
	);

	const customProjectDir = path.join(root, "nested-app", "ai-suite");
	const sharedDir = path.join(customProjectDir, "shared-domain");
	const probesDir = path.join(customProjectDir, "probes");
	const pipelinesDir = path.join(customProjectDir, "pipelines");
	const probeAlphaDir = path.join(probesDir, "alpha-check");
	const pipelineDir = path.join(pipelinesDir, "alpha-flow");
	mkdirSync(sharedDir, { recursive: true });
	mkdirSync(probeAlphaDir, { recursive: true });
	mkdirSync(pipelineDir, { recursive: true });

	const dbFile = path.join(root, "platform.db");
	const dbUrl = `file:${dbFile}`;
	const writer = await createPlatformDb(dbUrl);

	const sharedConstFile = path.join(sharedDir, "constants.ts");
	const goldenFile = path.join(customProjectDir, "alpha-golden.json");
	const probeAlphaFile = path.join(probeAlphaDir, "probe.ts");
	const pipelineAlphaFile = path.join(pipelineDir, "pipeline.ts");

	writeFileSync(
		goldenFile,
		JSON.stringify({
			items: [
				{ id: "1", y: 1, opt: null },
				{ id: "2", y: 2, opt: 10 },
			],
		}),
	);
	writeFileSync(
		sharedConstFile,
		`export const SHARED_DESC = "desc-v1-from-external-shared-folder";\nexport const METRIC_NAME = "score-v1";\n`,
	);
	writeFileSync(
		probeAlphaFile,
		`import { defineProbe } from ${JSON.stringify(runtimeIndexUrl)};
import { defineWorkflow } from ${JSON.stringify(patternsIndexUrl)};
import { exactMatcher, withNullish } from ${JSON.stringify(matchingIndexUrl)};
import { z } from ${JSON.stringify(zodUrl)};
import { SHARED_DESC, METRIC_NAME } from "../../shared-domain/constants";

const wf = defineWorkflow({
	id: "alpha.check",
	name: "Alpha Check",
	input: z.object({ x: z.number() }).strict(),
	result: z.object({ y: z.number(), opt: z.number().nullable() }).strict(),
	inferences: {},
	build(_deps, { chain }) {
		return chain.andThen({
			id: "step-1",
			execute: ({ data }) => ({ y: data.x, opt: null }),
		});
	},
});

export const probe = defineProbe({
	version: 1,
	description: SHARED_DESC,
	workflow: wf,
	prepareInput: async () => ({ x: 1 }),
	stability: {
		identity: "id",
		items: (res) => [{ id: "1", y: res.y, opt: res.opt }],
		fields: {
			id: exactMatcher(),
			y: exactMatcher(),
			opt: withNullish("bothNullMatch", exactMatcher()),
		},
	},
	golden: {
		file: ${JSON.stringify(goldenFile)},
	},
	evaluate: ({ check, metric }) => ({
		checks: [check.attempts({ maxFailed: 0 })],
		metrics: [
			metric.scalar({
				name: METRIC_NAME,
				primary: true,
				value: ({ result }) => result.y,
			}),
		],
	}),
});
`,
	);
	writeFileSync(
		pipelineAlphaFile,
		`import { definePipeline } from ${JSON.stringify(runtimeIndexUrl)};
import { probe as alphaProbe } from "../../probes/alpha-check/probe";
import { SHARED_DESC } from "../../shared-domain/constants";

export const pipeline = definePipeline({
	id: "alpha.flow",
	name: "Alpha Flow",
	version: 1,
	description: SHARED_DESC,
	prepareItems: async () => [{ key: "item-1", input: { x: 1 } }],
	build: ({ chain }) => chain.andProbe(alphaProbe),
});
`,
	);

	const server = await startApiServer({
		port: 0,
		probeDir: probesDir,
		dbUrl,
		cwd: customProjectDir,
		enableController: false,
	});

	try {
		const baseUrl = `http://127.0.0.1:${server.port}`;

		// 1. Initial load reflects v1 from arbitrary directory with 0 definition validation issues
		const pulse1 = await (await fetch(`${baseUrl}/api/pulse`)).json();
		const detail1Resp = await fetch(`${baseUrl}/api/probes/alpha.check`);
		assert.equal(detail1Resp.status, 200);
		const detail1 = await detail1Resp.json();
		assert.equal(detail1.validation, undefined);
		const def1 = await (
			await fetch(`${baseUrl}/api/probes/alpha.check/definition`)
		).json();
		assert.equal(def1.metrics?.[0]?.name, "score-v1");
		const pipe1 = await (
			await fetch(`${baseUrl}/api/pipelines/alpha.flow`)
		).json();
		assert.equal(pipe1.description, "desc-v1-from-external-shared-folder");

		// 2. Edit ONLY the transitive file OUTSIDE `probesDir` (`shared-domain/constants.ts`)
		// without touching `probe.ts` or `pipeline.ts` and without restarting the API server!
		writeFileSync(
			sharedConstFile,
			`export const SHARED_DESC = "desc-v2-hot-reloaded-without-restart";\nexport const METRIC_NAME = "score-v2-live";\n`,
		);
		touchFuture(sharedConstFile, 10_000);

		// Wait past the 2.5s definitions fs throttle window
		await new Promise((r) => setTimeout(r, 2650));

		const pulse2 = await (await fetch(`${baseUrl}/api/pulse`)).json();
		assert.notEqual(
			pulse2.stamps.definitions,
			pulse1.stamps.definitions,
			"definitions watermark must advance when an external shared dependency changes",
		);

		const detail2Resp = await fetch(`${baseUrl}/api/probes/alpha.check`);
		assert.equal(detail2Resp.status, 200);
		const detail2 = await detail2Resp.json();
		assert.equal(
			detail2.validation,
			undefined,
			"branded FieldMatchers, withNullish('bothNullMatch'), and Zod schemas must validate with 0 issues after hot reload",
		);
		const def2 = await (
			await fetch(`${baseUrl}/api/probes/alpha.check/definition`)
		).json();
		assert.equal(
			def2.metrics?.[0]?.name,
			"score-v2-live",
			"transitive module import outside PROBE_DIR must reload probe metrics cleanly in-process",
		);
		const pipe2 = await (
			await fetch(`${baseUrl}/api/pipelines/alpha.flow`)
		).json();
		assert.equal(
			pipe2.description,
			"desc-v2-hot-reloaded-without-restart",
			"pipeline importing transitive external file must also hot-reload in-process",
		);

		// 3. Add a brand new probe folder while server stays up
		const probeBetaDir = path.join(probesDir, "beta-check");
		mkdirSync(probeBetaDir, { recursive: true });
		const betaFile = path.join(probeBetaDir, "probe.ts");
		writeFileSync(
			betaFile,
			`import { defineProbe } from ${JSON.stringify(runtimeIndexUrl)};
import { defineWorkflow } from ${JSON.stringify(patternsIndexUrl)};
import { z } from ${JSON.stringify(zodUrl)};
const wf = defineWorkflow({
	id: "beta.check",
	name: "Beta",
	input: z.object({ a: z.number() }).strict(),
	result: z.object({ a: z.number() }).strict(),
	inferences: {},
	build(_d, { chain }) {
		return chain.andThen({ id: "s", execute: ({ data }) => data });
	},
});
export const probe = defineProbe({
	version: 1,
	description: "Added live",
	workflow: wf,
	prepareInput: async () => ({ a: 1 }),
});
`,
		);
		touchFuture(betaFile, 15_000);
		await new Promise((r) => setTimeout(r, 2650));

		const overview3 = await (await fetch(`${baseUrl}/api/overview`)).json();
		assert.deepEqual(
			overview3.probes.map((p: { id: string }) => p.id),
			["alpha.check", "beta.check"],
			"/api/overview (Probes & Overview screens) must include newly added 0-run probes without server restart",
		);
		const betaOverview = overview3.probes.find(
			(p: { id: string }) => p.id === "beta.check",
		);
		assert.equal(betaOverview?.description, "Added live");

		const pulse3 = await (await fetch(`${baseUrl}/api/pulse`)).json();
		assert.notEqual(
			pulse3.stamps.definitions,
			pulse2.stamps.definitions,
			"definitions watermark must advance when a new probe folder is added",
		);

		const health3 = await (await fetch(`${baseUrl}/api/health`)).json();
		assert.deepEqual(health3.probes, ["alpha.check", "beta.check"]);

		// 4. Simulate an external CLI run writing to SQLite — pulse updates live without restart
		await writer.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash123', 'probe', 'alpha.check', '1', '{}')",
			args: [],
		});
		await writer.execute({
			sql: `INSERT INTO runs (run_id, probe_id, probe_hash, dataset_ref, input_hash, kind, status, resolved_policy_json, started_at, finished_at)
			      VALUES ('run-cli-live-1', 'alpha.check', 'hash123', 'datasets/a.json', 'inhash123', 'smoke', 'done', '{}', '2026-12-22T10:00:00.000Z', '2026-12-22T10:00:02.000Z')`,
			args: [],
		});
		const pulse4 = await (await fetch(`${baseUrl}/api/pulse`)).json();
		assert.notEqual(
			pulse4.stamps.runs,
			pulse2.stamps.runs,
			"CLI SQLite writes must surface immediately on /api/pulse",
		);
	} finally {
		server.close();
		writer.close();
		rmSync(root, { recursive: true, force: true });
	}
});
