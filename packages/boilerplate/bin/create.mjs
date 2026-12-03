#!/usr/bin/env node
/**
 * @aqven/create — `npm create @aqven@latest <project-dir>` / `npx @aqven/create@latest <project-dir>`
 *
 * Scaffolds a standalone AQVEN project with:
 *   - aqven.config.ts, agents/, schemas/, utils/, probes/, datasets/
 *   - AGENTS.md & CLAUDE.md
 *   - .mcp.json (Claude Code / Cursor), opencode.json (OpenCode / OpenChamber), .codex/config.toml (Codex)
 *   - Synced 6-skill suite in `.agents/skills/` and `.claude/skills/`
 */
import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rawArgs = process.argv.slice(2);
const flags = new Set(rawArgs.filter((a) => a.startsWith("-")));
const positionals = rawArgs.filter((a) => !a.startsWith("-"));

if (flags.has("--help") || flags.has("-h") || positionals.length === 0) {
	console.log(`Usage:
  npm create @aqven@latest <project-dir> [-- --install]
  npx @aqven/create@latest <project-dir> [--install]

Options:
  --install   Run \`npm install\` automatically after scaffolding
  -h, --help  Show this help message`);
	process.exit(
		positionals.length === 0 && !flags.has("--help") && !flags.has("-h")
			? 1
			: 0,
	);
}

const target = positionals[0];
const resolvedTarget = path.resolve(target);
const pkgRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const templateDir = path.join(pkgRoot, "template");
const selfPkg = JSON.parse(
	readFileSync(path.join(pkgRoot, "package.json"), "utf8"),
);
const aqvenVersion = selfPkg.version ?? "0.1.1";

if (
	existsSync(resolvedTarget) &&
	existsSync(path.join(resolvedTarget, "probes"))
) {
	console.error(
		`Target ${resolvedTarget} already contains probes/ — refusing to overwrite.`,
	);
	process.exit(1);
}

mkdirSync(resolvedTarget, { recursive: true });
cpSync(templateDir, resolvedTarget, { recursive: true });

// Rename npm-pack-safe underscore dotfiles (_gitignore -> .gitignore, _env.example -> .env.example)
for (const [srcName, dstName] of [
	["_gitignore", ".gitignore"],
	["_env.example", ".env.example"],
]) {
	const srcFile = path.join(resolvedTarget, srcName);
	const dstFile = path.join(resolvedTarget, dstName);
	if (existsSync(srcFile)) {
		renameSync(srcFile, dstFile);
	}
}

// Stamp project name & matching @aqven/* semver range in package.json
const pkgPath = path.join(resolvedTarget, "package.json");
if (existsSync(pkgPath)) {
	const rawName = path
		.basename(resolvedTarget)
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
	pkg.name = rawName || "aqven-project";
	for (const section of ["dependencies", "devDependencies"]) {
		if (!pkg[section]) continue;
		for (const dep of Object.keys(pkg[section])) {
			if (dep.startsWith("@aqven/")) {
				pkg[section][dep] = `^${aqvenVersion}`;
			}
		}
	}
	writeFileSync(pkgPath, `${JSON.stringify(pkg, null, "\t")}\n`, "utf8");
}

// Copy the 6 AQVEN skills from bundled ./skills (published npm package) or ../../harness/skills (monorepo dev)
const bundledSkillsDir = path.join(pkgRoot, "skills");
const monorepoSkillsDir = path.resolve(pkgRoot, "../harness/skills");
const skillsSourceDir = existsSync(bundledSkillsDir)
	? bundledSkillsDir
	: monorepoSkillsDir;

const syncedSkills = [];
if (existsSync(skillsSourceDir)) {
	const skillNames = readdirSync(skillsSourceDir, { withFileTypes: true })
		.filter((e) => e.isDirectory() && e.name.startsWith("aqven-"))
		.map((e) => e.name)
		.sort();

	for (const relDest of [".agents/skills", ".claude/skills"]) {
		const destRoot = path.join(resolvedTarget, relDest);
		mkdirSync(destRoot, { recursive: true });
		for (const skillName of skillNames) {
			const dst = path.join(destRoot, skillName);
			rmSync(dst, { recursive: true, force: true });
			cpSync(path.join(skillsSourceDir, skillName), dst, { recursive: true });
		}
	}
	syncedSkills.push(...skillNames);
}

console.log(`\nCreated AQVEN project in ${resolvedTarget}`);
if (syncedSkills.length > 0) {
	console.log(
		`Synced ${syncedSkills.length} coding-agent skills (${syncedSkills.join(", ")}) -> .agents/skills/ & .claude/skills/`,
	);
}
console.log(
	"Configured MCP servers: .mcp.json, opencode.json, .codex/config.toml",
);

if (flags.has("--install")) {
	console.log("\nInstalling dependencies...");
	const res = spawnSync("npm", ["install"], {
		cwd: resolvedTarget,
		stdio: "inherit",
		shell: process.platform === "win32",
	});
	if (res.status !== 0) {
		process.exit(res.status ?? 1);
	}
}

console.log("\nNext steps:");
console.log(`  cd ${target}`);
if (!flags.has("--install")) {
	console.log("  npm install");
}
console.log("  cp .env.example .env   # add your provider API key");
console.log("  npm run validate       # $0 static & dry-build validation");
console.log("  npm run test:probe     # $0 mock selftest");
console.log("  npm run studio         # launch local AQVEN Studio UI");
