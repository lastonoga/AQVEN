import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"..",
);

const GUARDED_PACKAGES = [
	"core",
	"db",
	"journal",
	"matching",
	"patterns",
	"runtime",
	"shared",
	"studio",
] as const;

const CYRILLIC_RE = /[\u0400-\u04FF]/u;
const NICHE_IDENTIFIERS_RE =
	/\b(sanatorium|sanatoriy|sanatoriums|viktoriya|victoria|putevka|essentuki|zoneId|zoneImageAgent|canonicalName|sourceIds)\b/i;
const NICHE_PROBES_RE =
	/(zone-mentions|zone\.clean-dedup|service\.clean-dedup)/i;
const STUDIO_MOCK_REF_RE =
	/(mocks\/mock-api|mocks\/fixtures|@\/mocks|real-data\.json)/;

function walkNonTestFiles(dir: string, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			walkNonTestFiles(full, out);
		} else if (
			!entry.name.endsWith(".test.ts") &&
			!entry.name.endsWith(".test.tsx")
		) {
			out.push(full);
		}
	}
	return out;
}

function stripComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
		.replace(/\/\/[^\n]*/g, "");
}

function collectGuardedNonTestFiles(): string[] {
	const studioMocksPrefix =
		path.join(REPO_ROOT, "packages", "studio", "src", "mocks") + path.sep;
	const files: string[] = [];
	for (const pkg of GUARDED_PACKAGES) {
		files.push(
			...walkNonTestFiles(path.join(REPO_ROOT, "packages", pkg, "src")),
		);
	}
	files.push(
		...walkNonTestFiles(path.join(REPO_ROOT, "packages", "runtime", "ui-src")),
	);
	return files.filter((file) => !file.startsWith(studioMocksPrefix));
}

function collectGuardedSkillAndTemplateFiles(): string[] {
	const files: string[] = [];
	const skillsRoot = path.join(REPO_ROOT, "packages", "harness", "skills");
	if (existsSync(skillsRoot)) {
		for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const skillMd = path.join(skillsRoot, entry.name, "SKILL.md");
			if (existsSync(skillMd)) files.push(skillMd);
		}
	}
	for (const rel of [
		"packages/boilerplate/template/AGENTS.md",
		"packages/boilerplate/template/CLAUDE.md",
	]) {
		const full = path.join(REPO_ROOT, rel);
		if (existsSync(full)) files.push(full);
	}
	return files;
}

test("platform agnostic guard: zero Cyrillic characters in non-test package sources", () => {
	const violations: string[] = [];
	for (const file of [
		...collectGuardedNonTestFiles(),
		...collectGuardedSkillAndTemplateFiles(),
	]) {
		const rel = path.relative(REPO_ROOT, file);
		const lines = readFileSync(file, "utf8").split("\n");
		for (let idx = 0; idx < lines.length; idx += 1) {
			const line = lines[idx] ?? "";
			if (CYRILLIC_RE.test(line)) {
				violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
			}
		}
	}
	assert.deepEqual(
		violations,
		[],
		`Found Cyrillic text in non-test platform sources:\n${violations.join("\n")}`,
	);
});

test("platform agnostic guard: zero niche/tourism/legacy identifiers in non-test package sources", () => {
	const violations: string[] = [];
	for (const file of [
		...collectGuardedNonTestFiles(),
		...collectGuardedSkillAndTemplateFiles(),
	]) {
		const rel = path.relative(REPO_ROOT, file);
		const lines = readFileSync(file, "utf8").split("\n");
		for (let idx = 0; idx < lines.length; idx += 1) {
			const line = lines[idx] ?? "";
			if (NICHE_IDENTIFIERS_RE.test(line) || NICHE_PROBES_RE.test(line)) {
				violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
			}
		}
	}
	assert.deepEqual(
		violations,
		[],
		`Found niche/legacy identifiers in non-test platform sources:\n${violations.join("\n")}`,
	);
});

test("platform agnostic guard: studio mock references stay isolated and gated by import.meta.env.DEV", () => {
	const studioSrc = path.join(REPO_ROOT, "packages", "studio", "src");
	const studioMocksPrefix = path.join(studioSrc, "mocks") + path.sep;
	const studioApiFile = path.join(studioSrc, "lib", "api.ts");
	const violations: string[] = [];

	for (const file of walkNonTestFiles(studioSrc)) {
		if (file.startsWith(studioMocksPrefix)) continue;
		const rel = path.relative(REPO_ROOT, file);
		const raw = readFileSync(file, "utf8");

		if (file === studioApiFile) {
			const codeOnly = stripComments(raw);
			const codeLines = codeOnly.split("\n");
			for (let idx = 0; idx < codeLines.length; idx += 1) {
				const line = codeLines[idx] ?? "";
				if (!STUDIO_MOCK_REF_RE.test(line)) continue;
				const isDynamicMockApiImport =
					/import\(\s*["']\.\.\/mocks\/mock-api["']\s*\)/.test(line);
				const prevContext = codeLines
					.slice(Math.max(0, idx - 3), idx + 1)
					.join("\n");
				const isDevGuarded =
					isDynamicMockApiImport &&
					/if\s*\(\s*import\.meta\.env(?:\?\.)?\.?DEV\s*\)/.test(prevContext);
				if (!isDevGuarded) {
					violations.push(
						`${rel}:${idx + 1}: unguarded mock reference: ${line.trim()}`,
					);
				}
			}
			continue;
		}

		const lines = raw.split("\n");
		for (let idx = 0; idx < lines.length; idx += 1) {
			const line = lines[idx] ?? "";
			if (STUDIO_MOCK_REF_RE.test(line)) {
				violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
			}
		}
	}

	assert.deepEqual(
		violations,
		[],
		`Found disallowed studio mock references:\n${violations.join("\n")}`,
	);
});

const PRIVATE_EXAMPLE_REF_RE =
	/(?:["'`]\.\.\/(?:\.\.\/)*example\/|path\.(?:join|resolve)\([^)]*["'`]example["'`])/;
const TEST_PRIVATE_DOMAIN_RE =
	/\b(sanatorium|sanatoriy|sanatoriums|kislovodsk|essentuki|putevka|tourism-voltagent)\b/i;

function walkAllSourceAndTestFiles(dir: string, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (
			entry.name === "node_modules" ||
			entry.name === "dist" ||
			entry.name === "studio-dist" ||
			entry.name === ".astro"
		) {
			continue;
		}
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			walkAllSourceAndTestFiles(full, out);
		} else if (/\.(?:[cm]?[jt]sx?|md)$/i.test(entry.name)) {
			out.push(full);
		}
	}
	return out;
}

test("platform agnostic guard: zero imports/paths into private example/ workspace or private domain literals across ALL package sources and tests", () => {
	const thisFile = fileURLToPath(import.meta.url);
	const studioMocksPrefix =
		path.join(REPO_ROOT, "packages", "studio", "src", "mocks") + path.sep;
	const studioExtractScript = path.join(
		REPO_ROOT,
		"packages",
		"studio",
		"scripts",
		"extract-real-data.mjs",
	);
	const violations: string[] = [];

	for (const file of walkAllSourceAndTestFiles(
		path.join(REPO_ROOT, "packages"),
	)) {
		if (
			file === thisFile ||
			file === studioExtractScript ||
			file.startsWith(studioMocksPrefix)
		) {
			continue;
		}
		const rel = path.relative(REPO_ROOT, file);
		const lines = readFileSync(file, "utf8").split("\n");
		for (let idx = 0; idx < lines.length; idx += 1) {
			const line = lines[idx] ?? "";
			if (
				PRIVATE_EXAMPLE_REF_RE.test(line) ||
				TEST_PRIVATE_DOMAIN_RE.test(line)
			) {
				violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
			}
		}
	}

	assert.deepEqual(
		violations,
		[],
		`Found private example/ imports or domain literals in public packages (including tests):\n${violations.join("\n")}`,
	);
});

const RAW_NEW_ERROR_RE = /\bnew\s+Error\s*\(/;
const DIRECT_EXTENDS_ERROR_RE = /\bclass\s+[A-Za-z0-9_$]+\s+extends\s+Error\b/;
const ALLOWED_ROOT_ERROR_BASES = new Set([
	path.join("packages", "core", "src", "aqven-error.ts"),
	path.join("packages", "shared", "src", "errors.ts"),
]);

test("platform typed-error guard: zero raw new Error(...) and zero ad-hoc extends Error outside root base classes", () => {
	const rawErrorViolations: string[] = [];
	const extendsErrorViolations: string[] = [];

	const allGuardedSrcFiles: string[] = [];
	for (const pkg of GUARDED_PACKAGES) {
		allGuardedSrcFiles.push(
			...walkNonTestFiles(path.join(REPO_ROOT, "packages", pkg, "src")),
		);
	}
	allGuardedSrcFiles.push(
		...walkNonTestFiles(path.join(REPO_ROOT, "packages", "runtime", "ui-src")),
	);

	for (const file of allGuardedSrcFiles) {
		const rel = path.relative(REPO_ROOT, file);
		const codeLines = stripComments(readFileSync(file, "utf8")).split("\n");
		for (let idx = 0; idx < codeLines.length; idx += 1) {
			const line = codeLines[idx] ?? "";
			if (RAW_NEW_ERROR_RE.test(line)) {
				rawErrorViolations.push(`${rel}:${idx + 1}: ${line.trim()}`);
			}
			if (
				DIRECT_EXTENDS_ERROR_RE.test(line) &&
				!ALLOWED_ROOT_ERROR_BASES.has(rel)
			) {
				extendsErrorViolations.push(`${rel}:${idx + 1}: ${line.trim()}`);
			}
		}
	}

	assert.deepEqual(
		rawErrorViolations,
		[],
		`Raw "new Error(...)" is forbidden in @aqven/* package sources; throw a typed AqvenError / StudioError subclass instead:\n${rawErrorViolations.join("\n")}`,
	);
	assert.deepEqual(
		extendsErrorViolations,
		[],
		`Direct "extends Error" is forbidden outside packages/core/src/aqven-error.ts and packages/shared/src/errors.ts:\n${extendsErrorViolations.join("\n")}`,
	);
});
