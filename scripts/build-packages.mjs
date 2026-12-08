#!/usr/bin/env node
/**
 * Builds all publishable @aqven/* packages in topological order, compiles
 * @aqven/studio + SSR ui.css into @aqven/runtime, bundles skills into
 * @aqven/create, copies LICENSE into every publishable workspace, and verifies
 * every expected artifact before packing or publishing.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

const PUBLISHABLE_DIRS = [
	"core",
	"docs",
	"harness",
	"db",
	"matching",
	"shared",
	"patterns",
	"journal",
	"runtime",
	"boilerplate",
];

const TSDOWN_PACKAGES = [
	"core",
	"db",
	"matching",
	"shared",
	"patterns",
	"journal",
	"runtime",
];

function run(cmd, args, cwd = repoRoot) {
	console.log(
		`\n> (${path.relative(repoRoot, cwd) || "."}) ${cmd} ${args.join(" ")}`,
	);
	execFileSync(cmd, args, {
		cwd,
		stdio: "inherit",
		shell: process.platform === "win32",
	});
}

// 1. Build core TypeScript libraries up to journal/patterns (so @aqven/studio can use dist types too)
for (const dir of TSDOWN_PACKAGES.filter((d) => d !== "runtime")) {
	run("npm", ["run", "build"], path.join(repoRoot, "packages", dir));
}

// 2. Build SSR ui.css & @aqven/studio SPA, then copy Studio into @aqven/runtime/studio-dist
run("npm", ["run", "ui:css"], repoRoot);
run("npm", ["run", "build"], path.join(repoRoot, "packages", "studio"));

const studioSrcDist = path.join(repoRoot, "packages", "studio", "dist");
const runtimeStudioDist = path.join(
	repoRoot,
	"packages",
	"runtime",
	"studio-dist",
);
if (!existsSync(path.join(studioSrcDist, "index.html"))) {
	throw new Error(`Studio build did not produce ${studioSrcDist}/index.html`);
}
rmSync(runtimeStudioDist, { recursive: true, force: true });
mkdirSync(runtimeStudioDist, { recursive: true });
cpSync(studioSrcDist, runtimeStudioDist, { recursive: true });

// 3. Build @aqven/runtime and @aqven/create (packages/boilerplate)
run("npm", ["run", "build"], path.join(repoRoot, "packages", "runtime"));
run("npm", ["run", "build"], path.join(repoRoot, "packages", "boilerplate"));

// 4. Copy root LICENSE into every publishable package directory
const licenseSrc = path.join(repoRoot, "LICENSE");
if (!existsSync(licenseSrc)) {
	throw new Error("Root LICENSE file is missing.");
}
for (const dir of PUBLISHABLE_DIRS) {
	cpSync(licenseSrc, path.join(repoRoot, "packages", dir, "LICENSE"));
}

// 5. Sanity-verify artifacts
const requiredArtifacts = [
	"packages/core/dist/index.js",
	"packages/core/dist/index.d.ts",
	"packages/db/dist/index.js",
	"packages/db/dist/enums.js",
	"packages/matching/dist/index.js",
	"packages/shared/dist/index.js",
	"packages/patterns/dist/index.js",
	"packages/journal/dist/index.js",
	"packages/runtime/dist/index.js",
	"packages/runtime/dist/cli.js",
	"packages/runtime/dist/recompute-worker.js",
	"packages/runtime/dist/controller/daemon.js",
	"packages/runtime/dist/worker/entry.js",
	"packages/runtime/ui-dist/ui.css",
	"packages/runtime/studio-dist/index.html",
	"packages/boilerplate/skills/aqven-loop/SKILL.md",
];
for (const rel of requiredArtifacts) {
	if (!existsSync(path.join(repoRoot, rel))) {
		throw new Error(`Missing required build artifact: ${rel}`);
	}
}

console.log("\nAll 10 publishable @aqven/* packages built and verified.");
