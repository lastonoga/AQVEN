#!/usr/bin/env node
/**
 * AQVEN CLI launcher (`aqven`).
 * Registers `tsx/esm` so user projects can author `probes/<name>/probe.ts` and
 * `aqven.config.ts` in pure TypeScript without a separate build step, and
 * auto-loads `.env` in the current working directory if present.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const compiledCli = path.resolve(here, "../dist/cli.js");
const sourceCli = path.resolve(here, "../src/cli.ts");
const useSource = !existsSync(compiledCli);
const entry = useSource ? sourceCli : compiledCli;
const condFlag = useSource ? ["--conditions=@aqven/source"] : [];

const require = createRequire(import.meta.url);
let tsxImportFlag = [];
try {
	const tsxEsm = require.resolve("tsx/esm");
	tsxImportFlag = ["--import", tsxEsm];
} catch {
	tsxImportFlag = ["--import", "tsx/esm"];
}

const envFlag = existsSync(path.resolve(process.cwd(), ".env"))
	? ["--env-file=.env"]
	: [];

const result = spawnSync(
	process.execPath,
	[...condFlag, ...envFlag, ...tsxImportFlag, entry, ...process.argv.slice(2)],
	{ stdio: "inherit" },
);

if (result.error) {
	console.error(result.error);
	process.exit(1);
}
process.exit(result.status ?? 1);
