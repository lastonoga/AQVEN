#!/usr/bin/env node
/**
 * Bumps AQVEN monorepo semver in lockstep across all workspace packages,
 * boilerplate templates, managed `<!-- aqven:begin X.Y.Z -->` instruction blocks,
 * bundled coding-agent skills, and `package-lock.json`.
 *
 * Usage:
 *   npm run version:bump                         # patch bump (e.g. 0.1.5 -> 0.1.6)
 *   npm run version:bump -- minor                # minor bump (e.g. 0.1.5 -> 0.2.0)
 *   npm run version:bump -- major                # major bump (e.g. 0.1.5 -> 1.0.0)
 *   npm run version:bump -- 0.2.0-rc.1           # explicit semver target
 *   npm run version:bump -- patch --dry-run      # preview without modifying files
 *   npm run version:bump -- patch --no-lockfile  # skip package-lock.json refresh
 *   npm run version:bump -- patch --commit --tag # create release commit & v* tag
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const MANAGED_BLOCK_RE =
	/<!--\s*aqven:begin\s+[^\s>]+\s*-->[\s\S]*?<!--\s*aqven:end\s*-->/;

export function parseSemver(version) {
	const match = SEMVER_RE.exec(String(version ?? "").trim());
	if (!match) {
		throw new Error(`Invalid semver version: "${version}"`);
	}
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
		prerelease: match[4] ?? null,
	};
}

export function compareSemver(left, right) {
	const a = parseSemver(left);
	const b = parseSemver(right);
	if (a.major !== b.major) return a.major - b.major;
	if (a.minor !== b.minor) return a.minor - b.minor;
	if (a.patch !== b.patch) return a.patch - b.patch;
	if (a.prerelease === b.prerelease) return 0;
	if (a.prerelease === null) return 1;
	if (b.prerelease === null) return -1;
	return a.prerelease.localeCompare(b.prerelease);
}

export function computeNextVersion(currentVersion, spec = "patch") {
	const cur = parseSemver(currentVersion);
	const normalized = String(spec || "patch").trim();

	if (normalized === "major") {
		return `${cur.major + 1}.0.0`;
	}
	if (normalized === "minor") {
		return `${cur.major}.${cur.minor + 1}.0`;
	}
	if (normalized === "patch") {
		if (cur.prerelease !== null) {
			return `${cur.major}.${cur.minor}.${cur.patch}`;
		}
		return `${cur.major}.${cur.minor}.${cur.patch + 1}`;
	}

	const cleaned = normalized.startsWith("v") ? normalized.slice(1) : normalized;
	parseSemver(cleaned);
	return cleaned;
}

export function extractManagedAqvenBlock(content) {
	const match = MANAGED_BLOCK_RE.exec(content);
	return match ? match[0] : null;
}

export function syncManagedAqvenBlock(targetContent, canonicalBlock) {
	if (!extractManagedAqvenBlock(canonicalBlock)) {
		throw new Error(
			"Canonical block must contain <!-- aqven:begin <version> --> ... <!-- aqven:end -->",
		);
	}
	if (!MANAGED_BLOCK_RE.test(targetContent)) {
		return null;
	}
	return targetContent.replace(MANAGED_BLOCK_RE, () => canonicalBlock);
}

export function bumpWorkspaceVersion(options = {}) {
	const repoRoot = path.resolve(
		options.repoRoot ??
			path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
	);
	const spec = options.spec ?? "patch";
	const dryRun = Boolean(options.dryRun);
	const skipLockfile = Boolean(options.skipLockfile);
	const allowSameOrDowngrade = Boolean(options.allowSameOrDowngrade);
	const commit = Boolean(options.commit);
	const tag = Boolean(options.tag);

	const rootPkgPath = path.join(repoRoot, "package.json");
	const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
	const currentVersion = rootPkg.version;
	const nextVersion = computeNextVersion(currentVersion, spec);

	if (
		!allowSameOrDowngrade &&
		compareSemver(nextVersion, currentVersion) <= 0
	) {
		throw new Error(
			`Target version v${nextVersion} must be greater than current v${currentVersion} (pass --allow-same to override)`,
		);
	}

	const actions = [
		`set-version ${currentVersion} -> ${nextVersion}`,
		"sync managed <!-- aqven:begin --> blocks in AGENTS.md / CLAUDE.md",
		"sync canonical AQVEN skills (.agents/skills, .claude/skills, packages/boilerplate/skills)",
		...(skipLockfile ? [] : ["refresh package-lock.json"]),
		`verify lockstep (set-version --check ${nextVersion})`,
		...(commit ? [`git commit "chore(release): v${nextVersion}"`] : []),
		...(tag ? [`git tag -a v${nextVersion}`] : []),
	];

	if (dryRun) {
		return { currentVersion, nextVersion, dryRun: true, actions };
	}

	const runNode = (scriptRelPath, scriptArgs = []) => {
		execFileSync(
			process.execPath,
			[path.join(repoRoot, scriptRelPath), ...scriptArgs],
			{ cwd: repoRoot, stdio: "inherit" },
		);
	};

	// 1. Update all package.json versions, internal @aqven/* ranges, and template markers
	runNode("scripts/set-version.mjs", [nextVersion]);

	// 2. Sync managed <!-- aqven:begin ... -->...<!-- aqven:end --> block into root AGENTS.md & CLAUDE.md
	for (const docName of ["AGENTS.md", "CLAUDE.md"]) {
		const templateDocPath = path.join(
			repoRoot,
			"packages",
			"boilerplate",
			"template",
			docName,
		);
		const rootDocPath = path.join(repoRoot, docName);
		if (!existsSync(templateDocPath) || !existsSync(rootDocPath)) continue;
		const canonicalBlock = extractManagedAqvenBlock(
			readFileSync(templateDocPath, "utf8"),
		);
		if (!canonicalBlock) continue;
		const rootRaw = readFileSync(rootDocPath, "utf8");
		const updatedRoot = syncManagedAqvenBlock(rootRaw, canonicalBlock);
		if (updatedRoot !== null && updatedRoot !== rootRaw) {
			writeFileSync(rootDocPath, updatedRoot, "utf8");
		}
	}

	// 3. Sync canonical skills from @aqven/harness to existing agent skill dirs + bundle boilerplate skills
	if (existsSync(path.join(repoRoot, "packages/harness/bin/sync-skills.mjs"))) {
		if (
			existsSync(path.join(repoRoot, ".agents/skills")) ||
			existsSync(path.join(repoRoot, ".claude/skills"))
		) {
			runNode("packages/harness/bin/sync-skills.mjs", [repoRoot]);
		}
		const exampleDir = path.join(repoRoot, "example");
		if (
			existsSync(exampleDir) &&
			(existsSync(path.join(exampleDir, ".agents/skills")) ||
				existsSync(path.join(exampleDir, ".claude/skills")))
		) {
			runNode("packages/harness/bin/sync-skills.mjs", [exampleDir]);
		}
	}
	if (
		existsSync(
			path.join(repoRoot, "packages/boilerplate/scripts/bundle-skills.mjs"),
		)
	) {
		runNode("packages/boilerplate/scripts/bundle-skills.mjs");
	}

	// 4. Refresh package-lock.json workspace entries
	if (!skipLockfile && existsSync(path.join(repoRoot, "package-lock.json"))) {
		execFileSync(
			"npm",
			["install", "--package-lock-only", "--ignore-scripts"],
			{
				cwd: repoRoot,
				stdio: "inherit",
				shell: process.platform === "win32",
			},
		);
	}

	// 5. Verify lockstep consistency
	runNode("scripts/set-version.mjs", ["--check", nextVersion]);

	// 6. Optional git commit & annotated tag
	if (commit) {
		execFileSync("git", ["add", "-A"], { cwd: repoRoot, stdio: "inherit" });
		execFileSync("git", ["commit", "-m", `chore(release): v${nextVersion}`], {
			cwd: repoRoot,
			stdio: "inherit",
		});
	}
	if (tag) {
		execFileSync(
			"git",
			["tag", "-a", `v${nextVersion}`, "-m", `Release v${nextVersion}`],
			{ cwd: repoRoot, stdio: "inherit" },
		);
	}

	return { currentVersion, nextVersion, dryRun: false, actions };
}

const isMain = (() => {
	if (!process.argv[1]) return false;
	try {
		return (
			realpathSync(process.argv[1]) ===
			realpathSync(fileURLToPath(import.meta.url))
		);
	} catch {
		return false;
	}
})();

if (isMain) {
	const rawArgs = process.argv.slice(2);
	if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
		console.log(`Usage:
  npm run version:bump [-- <patch|minor|major|X.Y.Z>] [--dry-run] [--no-lockfile] [--allow-same] [--commit] [--tag]`);
		process.exit(0);
	}
	const flags = new Set(rawArgs.filter((arg) => arg.startsWith("-")));
	const positionals = rawArgs.filter((arg) => !arg.startsWith("-"));
	const spec = positionals[0] ?? "patch";

	const result = bumpWorkspaceVersion({
		spec,
		dryRun: flags.has("--dry-run"),
		skipLockfile: flags.has("--no-lockfile"),
		allowSameOrDowngrade: flags.has("--allow-same"),
		commit: flags.has("--commit"),
		tag: flags.has("--tag"),
	});

	if (result.dryRun) {
		console.log(
			`[dry-run] Would bump v${result.currentVersion} -> v${result.nextVersion}:`,
		);
		for (const action of result.actions) {
			console.log(`  - ${action}`);
		}
	} else {
		console.log(
			`Bumped AQVEN workspace v${result.currentVersion} -> v${result.nextVersion}`,
		);
	}
}
