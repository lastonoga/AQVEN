#!/usr/bin/env node
// Synchronizes or verifies lockstep semver across root package.json, all
// workspace package.json files, internal @aqven/* dependency ranges,
// packages/boilerplate/template/package.json, and root MCP Registry server.json.
//
// Usage:
//   node scripts/set-version.mjs 0.1.1           # set all versions to 0.1.1
//   node scripts/set-version.mjs --check         # verify all versions match root
//   node scripts/set-version.mjs --check 0.1.1   # verify all versions equal 0.1.1 (used on v* git tags)
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const args = process.argv.slice(2);
const checkMode = args[0] === "--check";
const targetArg = checkMode ? args[1] : args[0];

const rootPkgPath = path.join(repoRoot, "package.json");
const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
const expectedVersion = targetArg ?? rootPkg.version;

if (
	!expectedVersion ||
	!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(expectedVersion)
) {
	console.error(`Invalid or missing semver version: "${expectedVersion}"`);
	process.exit(1);
}

const packageDirs = readdirSync(path.join(repoRoot, "packages"), {
	withFileTypes: true,
})
	.filter((e) => e.isDirectory())
	.map((e) => path.join(repoRoot, "packages", e.name, "package.json"))
	.filter((p) => existsSync(p));

const templatePkgPath = path.join(
	repoRoot,
	"packages",
	"boilerplate",
	"template",
	"package.json",
);

const templateMarkerFiles = [
	path.join(repoRoot, "packages", "boilerplate", "template", "AGENTS.md"),
	path.join(repoRoot, "packages", "boilerplate", "template", "CLAUDE.md"),
];

const mcpServerJsonPath = path.join(repoRoot, "server.json");

const allPkgFiles = [rootPkgPath, ...packageDirs];
const mismatches = [];

for (const file of allPkgFiles) {
	const rel = path.relative(repoRoot, file);
	const raw = readFileSync(file, "utf8");
	const indent = raw.includes("\n\t") ? "\t" : "  ";
	const pkg = JSON.parse(raw);

	if (pkg.version !== expectedVersion) {
		if (checkMode) {
			mismatches.push(
				`${rel}: version is "${pkg.version}", expected "${expectedVersion}"`,
			);
		} else {
			pkg.version = expectedVersion;
		}
	}

	const isRoot = file === rootPkgPath;
	for (const section of [
		"dependencies",
		"devDependencies",
		"peerDependencies",
	]) {
		if (!pkg[section]) continue;
		for (const dep of Object.keys(pkg[section])) {
			if (!dep.startsWith("@aqven/")) continue;
			const cur = pkg[section][dep];
			if (isRoot && cur === "*") continue;
			const want = `^${expectedVersion}`;
			if (cur !== want) {
				if (checkMode) {
					mismatches.push(
						`${rel} -> ${section}.${dep}: "${cur}", expected "${want}"`,
					);
				} else {
					pkg[section][dep] = want;
				}
			}
		}
	}

	if (!checkMode) {
		writeFileSync(file, `${JSON.stringify(pkg, null, indent)}\n`, "utf8");
	}
}

if (existsSync(templatePkgPath)) {
	const rel = path.relative(repoRoot, templatePkgPath);
	const pkg = JSON.parse(readFileSync(templatePkgPath, "utf8"));
	const want = `^${expectedVersion}`;
	for (const section of ["dependencies", "devDependencies"]) {
		if (!pkg[section]) continue;
		for (const dep of Object.keys(pkg[section])) {
			if (!dep.startsWith("@aqven/")) continue;
			if (pkg[section][dep] !== want) {
				if (checkMode) {
					mismatches.push(
						`${rel} -> ${section}.${dep}: "${pkg[section][dep]}", expected "${want}"`,
					);
				} else {
					pkg[section][dep] = want;
				}
			}
		}
	}
	if (!checkMode) {
		writeFileSync(
			templatePkgPath,
			`${JSON.stringify(pkg, null, "\t")}\n`,
			"utf8",
		);
	}
}

const AQVEN_BEGIN_RE = /<!--\s*aqven:begin\s+([^\s>]+)\s*-->/;
for (const markerFile of templateMarkerFiles) {
	if (!existsSync(markerFile)) continue;
	const rel = path.relative(repoRoot, markerFile);
	const raw = readFileSync(markerFile, "utf8");
	const match = AQVEN_BEGIN_RE.exec(raw);
	if (!match) continue;
	const currentMarkerVersion = match[1];
	if (currentMarkerVersion !== expectedVersion) {
		if (checkMode) {
			mismatches.push(
				`${rel}: aqven:begin marker is "${currentMarkerVersion}", expected "${expectedVersion}"`,
			);
		} else {
			const updated = raw.replace(
				AQVEN_BEGIN_RE,
				`<!-- aqven:begin ${expectedVersion} -->`,
			);
			writeFileSync(markerFile, updated, "utf8");
		}
	}
}

if (existsSync(mcpServerJsonPath)) {
	const rel = path.relative(repoRoot, mcpServerJsonPath);
	const raw = readFileSync(mcpServerJsonPath, "utf8");
	const indent = raw.includes("\n\t") ? "\t" : "  ";
	const serverJson = JSON.parse(raw);

	if (serverJson.version !== expectedVersion) {
		if (checkMode) {
			mismatches.push(
				`${rel}: version is "${serverJson.version}", expected "${expectedVersion}"`,
			);
		} else {
			serverJson.version = expectedVersion;
		}
	}

	if (Array.isArray(serverJson.packages)) {
		for (const [idx, pkgEntry] of serverJson.packages.entries()) {
			if (
				pkgEntry?.registryType === "npm" &&
				typeof pkgEntry.identifier === "string" &&
				pkgEntry.identifier.startsWith("@aqven/") &&
				pkgEntry.version !== expectedVersion
			) {
				if (checkMode) {
					mismatches.push(
						`${rel} -> packages[${idx}].version (${pkgEntry.identifier}): "${pkgEntry.version}", expected "${expectedVersion}"`,
					);
				} else {
					pkgEntry.version = expectedVersion;
				}
			}
		}
	}

	if (!checkMode) {
		writeFileSync(
			mcpServerJsonPath,
			`${JSON.stringify(serverJson, null, indent)}\n`,
			"utf8",
		);
	}
}

if (checkMode) {
	if (mismatches.length > 0) {
		console.error(
			`Version check failed:\n${mismatches.map((m) => `  - ${m}`).join("\n")}`,
		);
		process.exit(1);
	}
	console.log(
		`Version check passed: all packages locked at v${expectedVersion}`,
	);
} else {
	console.log(
		`Updated all workspace & template versions to v${expectedVersion}`,
	);
}
