#!/usr/bin/env node
/**
 * Publishes all 10 public @aqven/* packages in topological order.
 *
 * Features:
 * - Idempotent: checks `npm view <name>@<version> version` first and skips
 *   already-published versions cleanly so partial CI retries never fail.
 * - Supports `--dry-run` for CI verification on PRs / workflow_dispatch.
 * - Attaches `--provenance` automatically when running in GitHub Actions with OIDC.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");

// Strict topological publish order across the @aqven organization
const PUBLISH_ORDER = [
	"packages/core",
	"packages/docs",
	"packages/harness",
	"packages/db",
	"packages/matching",
	"packages/shared",
	"packages/patterns",
	"packages/journal",
	"packages/runtime",
	"packages/boilerplate", // publishes as `@aqven/create`
];

function isAlreadyPublished(name, version) {
	const res = spawnSync("npm", ["view", `${name}@${version}`, "version"], {
		encoding: "utf8",
		shell: process.platform === "win32",
	});
	return res.status === 0 && res.stdout.trim() === version;
}

const useProvenance =
	!dryRun &&
	process.env.GITHUB_ACTIONS === "true" &&
	Boolean(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);

for (const relDir of PUBLISH_ORDER) {
	const pkgDir = path.join(repoRoot, relDir);
	const pkg = JSON.parse(
		readFileSync(path.join(pkgDir, "package.json"), "utf8"),
	);
	const { name, version } = pkg;

	if (dryRun) {
		console.log(`\n[publish:dry-run] ${name}@${version} (${relDir})`);
		execFileSync("npm", ["pack", "--dry-run"], {
			cwd: pkgDir,
			stdio: "inherit",
			shell: process.platform === "win32",
		});
		continue;
	}

	if (isAlreadyPublished(name, version)) {
		console.log(`[skip] ${name}@${version} is already published on npm.`);
		continue;
	}

	const distTag = version.includes("-") ? "next" : "latest";
	const pubArgs = ["publish", "--access", "public", "--tag", distTag];
	if (useProvenance) {
		pubArgs.push("--provenance");
	}

	console.log(`\n[publish] ${name}@${version} (${relDir})`);
	execFileSync("npm", pubArgs, {
		cwd: pkgDir,
		stdio: "inherit",
		shell: process.platform === "win32",
	});
}

console.log(
	`\nCompleted ${dryRun ? "dry-run " : ""}publish for all ${PUBLISH_ORDER.length} @aqven/* packages.`,
);
