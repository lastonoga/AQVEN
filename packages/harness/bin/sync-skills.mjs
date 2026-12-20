#!/usr/bin/env node
/**
 * Syncs the canonical AQVEN 6-skill suite from @aqven/harness into a target
 * project's `.agents/skills/` (OpenCode, OpenChamber, Codex, Cursor, AGY) and
 * `.claude/skills/` (Claude Code) directories.
 *
 * Usage:
 *   aqven-skills [sync] [target-dir]
 */
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export class SkillSyncDirectoryNotFoundError extends Error {
	constructor(targetDir) {
		super(`Target directory does not exist: ${targetDir}`);
		this.name = "SkillSyncDirectoryNotFoundError";
		this.code = "skill_sync_directory_not_found";
		this.targetDir = targetDir;
	}
}

export const SKILLS_SOURCE_DIR = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../skills",
);

export function listAqvenSkills() {
	return readdirSync(SKILLS_SOURCE_DIR, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name.startsWith("aqven-"))
		.map((entry) => entry.name)
		.sort();
}

export function syncAqvenSkills(targetDir, options = {}) {
	const resolvedTarget = path.resolve(targetDir);
	if (!existsSync(resolvedTarget)) {
		throw new SkillSyncDirectoryNotFoundError(resolvedTarget);
	}

	const skillNames = listAqvenSkills();
	const destinations = options.claudeOnly
		? [".claude/skills"]
		: [".agents/skills", ".claude/skills"];

	for (const relDest of destinations) {
		const destRoot = path.join(resolvedTarget, relDest);
		mkdirSync(destRoot, { recursive: true });
		for (const skillName of skillNames) {
			const dstSkillDir = path.join(destRoot, skillName);
			rmSync(dstSkillDir, { recursive: true, force: true });
			cpSync(path.join(SKILLS_SOURCE_DIR, skillName), dstSkillDir, {
				recursive: true,
			});
		}
	}

	return { targetDir: resolvedTarget, skills: skillNames, destinations };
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
	const targetArg =
		rawArgs[0] === "sync" ? (rawArgs[1] ?? ".") : (rawArgs[0] ?? ".");
	const result = syncAqvenSkills(targetArg);
	console.log(
		`Synced ${result.skills.length} AQVEN skills (${result.skills.join(", ")}) -> ${result.destinations.join(", ")} in ${result.targetDir}`,
	);
}
