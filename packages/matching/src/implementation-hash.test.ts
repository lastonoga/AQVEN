import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { contentHash } from "@aqven/core";
import {
	MATCHING_ALGORITHM_VERSION,
	embedderIdentityKey,
	matchingImplementationHash,
} from "./index";

const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));
const modulePath = fileURLToPath(
	new URL("./implementation-hash.ts", import.meta.url),
);
const moduleUrl = pathToFileURL(modulePath).href;
const tsxPath = path.join(projectRoot, "node_modules/.bin/tsx");
const tsdownPath = path.join(projectRoot, "node_modules/.bin/tsdown");

function hashInFreshProcess(sourceModulePath: string): string {
	const url = pathToFileURL(sourceModulePath).href;
	const result = spawnSync(
		tsxPath,
		[
			"--eval",
			`import(${JSON.stringify(url)}).then((module) => console.log(module.matchingImplementationHash));`,
		],
		{ encoding: "utf8", timeout: 20_000 },
	);
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr || result.stdout);
	const hash = result.stdout.trim();
	assert.match(hash, /^[a-f0-9]{64}$/);
	return hash;
}

function hashInWorker(): Promise<string> {
	return new Promise((resolve, reject) => {
		const worker = new Worker(
			`const { parentPort, workerData } = require("node:worker_threads");
			(async () => {
				const { register } = await import("tsx/esm/api");
				register();
				const module = await import(workerData.moduleUrl);
				parentPort.postMessage(module.matchingImplementationHash);
			})().catch((error) => { throw error; });`,
			{ eval: true, workerData: { moduleUrl }, execArgv: [] },
		);
		const timeout = setTimeout(() => {
			void worker.terminate();
			reject(
				new Error("timed out reading matchingImplementationHash in a worker"),
			);
		}, 20_000);
		worker.once("message", (hash: unknown) => {
			clearTimeout(timeout);
			void worker.terminate();
			if (typeof hash !== "string") {
				reject(new Error("worker returned a non-string hash"));
				return;
			}
			resolve(hash);
		});
		worker.once("error", (error) => {
			clearTimeout(timeout);
			reject(error);
		});
	});
}

test("MATCHING_ALGORITHM_VERSION and matchingImplementationHash are pure deterministic constants", async () => {
	assert.equal(MATCHING_ALGORITHM_VERSION, "2.0.0");
	assert.equal(
		matchingImplementationHash,
		contentHash({ version: MATCHING_ALGORITHM_VERSION }),
	);
	assert.match(matchingImplementationHash, /^[a-f0-9]{64}$/);
	assert.equal(await hashInWorker(), matchingImplementationHash);
	assert.equal(hashInFreshProcess(modulePath), matchingImplementationHash);
});

test("bundled matchingImplementationHash executes without workspace source files on disk", () => {
	const root = mkdtempSync(path.join(tmpdir(), "matching-pure-hash-"));
	const isolatedDist = mkdtempSync(
		path.join(tmpdir(), "matching-isolated-dist-"),
	);
	try {
		mkdirSync(path.join(root, "packages"), { recursive: true });
		mkdirSync(path.join(root, "node_modules/@aqven"), {
			recursive: true,
		});
		cpSync(
			path.join(projectRoot, "packages/matching"),
			path.join(root, "packages/matching"),
			{ recursive: true },
		);
		cpSync(
			path.join(projectRoot, "packages/core"),
			path.join(root, "packages/core"),
			{ recursive: true },
		);
		symlinkSync(
			path.join(root, "packages/core"),
			path.join(root, "node_modules/@aqven/core"),
			"dir",
		);
		symlinkSync(
			path.join(projectRoot, "node_modules/tsdown"),
			path.join(root, "node_modules/tsdown"),
			"dir",
		);
		cpSync(
			path.join(projectRoot, "tsconfig.json"),
			path.join(root, "tsconfig.json"),
		);
		writeFileSync(
			path.join(root, "package.json"),
			JSON.stringify({ type: "module" }),
		);
		writeFileSync(
			path.join(root, "entry.ts"),
			`import { MATCHING_ALGORITHM_VERSION, matchingImplementationHash } from "./packages/matching/src/implementation-hash";
			console.log(MATCHING_ALGORITHM_VERSION);
			console.log(matchingImplementationHash);\n`,
		);
		const configPath = path.join(root, "tsdown.config.ts");
		writeFileSync(
			configPath,
			`import { defineConfig } from "tsdown";
			export default defineConfig({
				entry: [${JSON.stringify(path.join(root, "entry.ts"))}],
				outDir: ${JSON.stringify(isolatedDist)},
				sourcemap: false,
			});\n`,
		);
		const build = spawnSync(tsdownPath, ["--config", configPath], {
			cwd: root,
			encoding: "utf8",
			timeout: 20_000,
		});
		assert.equal(build.error, undefined);
		assert.equal(build.status, 0, build.stderr || build.stdout);

		// Remove the source tree completely before executing the bundle.
		rmSync(root, { recursive: true, force: true });
		const execution = spawnSync(
			process.execPath,
			[path.join(isolatedDist, "entry.js")],
			{ cwd: isolatedDist, encoding: "utf8", timeout: 20_000 },
		);
		assert.equal(execution.error, undefined);
		assert.equal(execution.status, 0, execution.stderr || execution.stdout);
		const [version, hash, ...extra] = execution.stdout.trim().split("\n");
		assert.equal(version, MATCHING_ALGORITHM_VERSION);
		assert.equal(hash, matchingImplementationHash);
		assert.deepEqual(extra, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(isolatedDist, { recursive: true, force: true });
	}
});

test("matching implementation changes never enter embedder/DB vector-cache identity", () => {
	const embedder = Object.assign(
		async (texts: string[]): Promise<number[][]> => texts.map(() => [1, 0]),
		{ model: "identity-isolation" },
	);
	assert.equal(
		embedderIdentityKey(embedder),
		contentHash(`identity-isolation\n${embedder.toString()}`),
		"identity remains exactly model label + implementation source",
	);
});
