#!/usr/bin/env node
/**
 * Bundles the canonical 6-skill suite from ../harness/skills into ./skills
 * before packing/publishing `@aqven/create` so `npx @aqven/create` runs with
 * zero external npm dependencies.
 */
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const srcSkills = path.resolve(pkgRoot, "../harness/skills");
const dstSkills = path.resolve(pkgRoot, "skills");

if (!existsSync(srcSkills)) {
	console.error(`Missing harness skills source: ${srcSkills}`);
	process.exit(1);
}

rmSync(dstSkills, { recursive: true, force: true });
mkdirSync(dstSkills, { recursive: true });
cpSync(srcSkills, dstSkills, { recursive: true });
console.log(`Bundled AQVEN skills into ${dstSkills}`);
