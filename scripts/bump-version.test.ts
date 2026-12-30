import assert from "node:assert/strict";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	bumpWorkspaceVersion,
	compareSemver,
	computeNextVersion,
	syncManagedAqvenBlock,
} from "./bump-version.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));

test("computeNextVersion handles patch, minor, major, prerelease graduation, and explicit semver", () => {
	assert.equal(computeNextVersion("0.1.5", "patch"), "0.1.6");
	assert.equal(computeNextVersion("0.1.5", "minor"), "0.2.0");
	assert.equal(computeNextVersion("0.1.5", "major"), "1.0.0");
	assert.equal(computeNextVersion("0.2.0-rc.1", "patch"), "0.2.0");
	assert.equal(computeNextVersion("0.1.5", "v0.3.1"), "0.3.1");
	assert.equal(computeNextVersion("0.1.5", "0.2.0-beta.2"), "0.2.0-beta.2");
	assert.throws(
		() => computeNextVersion("0.1.5", "not-a-version"),
		/Invalid semver/,
	);
});

test("compareSemver orders stable releases above prereleases of the same version", () => {
	assert.ok(compareSemver("0.1.6", "0.1.5") > 0);
	assert.ok(compareSemver("0.2.0", "0.2.0-rc.1") > 0);
	assert.equal(compareSemver("0.1.6", "0.1.6"), 0);
});

test("syncManagedAqvenBlock replaces only managed block and preserves custom project rules", () => {
	const canonical =
		"<!-- aqven:begin 0.1.6 -->\n# Rules\nUpdated generic rules.\n<!-- aqven:end -->";
	const rootAgents =
		"<!-- aqven:begin 0.1.1 -->\n# Old Rules\n<!-- aqven:end -->\n\n# Project custom instructions\nKeep this untouched.\n";
	const updated = syncManagedAqvenBlock(rootAgents, canonical);
	assert.equal(
		updated,
		"<!-- aqven:begin 0.1.6 -->\n# Rules\nUpdated generic rules.\n<!-- aqven:end -->\n\n# Project custom instructions\nKeep this untouched.\n",
	);
});

test("bumpWorkspaceVersion updates workspace packages, template markers, and root AGENTS.md in lockstep", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "aqven-bump-test-"));
	try {
		mkdirSync(path.join(tmpRoot, "scripts"), { recursive: true });
		mkdirSync(path.join(tmpRoot, "packages", "core"), { recursive: true });
		mkdirSync(path.join(tmpRoot, "packages", "boilerplate", "template"), {
			recursive: true,
		});

		cpSync(
			path.join(scriptsDir, "set-version.mjs"),
			path.join(tmpRoot, "scripts", "set-version.mjs"),
		);

		writeFileSync(
			path.join(tmpRoot, "package.json"),
			`${JSON.stringify({ name: "aqven", version: "0.1.5", private: true }, null, "\t")}\n`,
		);
		writeFileSync(
			path.join(tmpRoot, "packages", "core", "package.json"),
			`${JSON.stringify({ name: "@aqven/core", version: "0.1.5" }, null, "\t")}\n`,
		);
		writeFileSync(
			path.join(tmpRoot, "packages", "boilerplate", "package.json"),
			`${JSON.stringify({ name: "@aqven/create", version: "0.1.5", dependencies: { "@aqven/core": "^0.1.5" } }, null, "\t")}\n`,
		);
		writeFileSync(
			path.join(tmpRoot, "packages", "boilerplate", "template", "package.json"),
			`${JSON.stringify({ name: "starter", dependencies: { "@aqven/core": "^0.1.5" } }, null, "\t")}\n`,
		);
		writeFileSync(
			path.join(tmpRoot, "packages", "boilerplate", "template", "AGENTS.md"),
			"<!-- aqven:begin 0.1.1 -->\n# Canonical Rules\n<!-- aqven:end -->\n\n## Owner's rules\n",
		);
		writeFileSync(
			path.join(tmpRoot, "AGENTS.md"),
			"<!-- aqven:begin 0.1.1 -->\n# Outdated Rules\n<!-- aqven:end -->\n\n# Custom repo rules\nStay intact.\n",
		);
		writeFileSync(
			path.join(tmpRoot, "server.json"),
			`${JSON.stringify(
				{
					name: "io.github.lastonoga/aqven",
					version: "0.1.5",
					packages: [
						{
							registryType: "npm",
							identifier: "@aqven/runtime",
							version: "0.1.5",
						},
					],
				},
				null,
				"\t",
			)}\n`,
		);

		const dry = bumpWorkspaceVersion({
			repoRoot: tmpRoot,
			spec: "patch",
			dryRun: true,
			skipLockfile: true,
		});
		assert.equal(dry.nextVersion, "0.1.6");
		assert.equal(
			JSON.parse(readFileSync(path.join(tmpRoot, "package.json"), "utf8"))
				.version,
			"0.1.5",
		);

		const applied = bumpWorkspaceVersion({
			repoRoot: tmpRoot,
			spec: "patch",
			skipLockfile: true,
		});
		assert.equal(applied.nextVersion, "0.1.6");
		assert.equal(
			JSON.parse(readFileSync(path.join(tmpRoot, "package.json"), "utf8"))
				.version,
			"0.1.6",
		);
		assert.equal(
			JSON.parse(
				readFileSync(
					path.join(tmpRoot, "packages", "boilerplate", "package.json"),
					"utf8",
				),
			).dependencies["@aqven/core"],
			"^0.1.6",
		);
		assert.match(
			readFileSync(
				path.join(tmpRoot, "packages", "boilerplate", "template", "AGENTS.md"),
				"utf8",
			),
			/<!-- aqven:begin 0\.1\.6 -->/,
		);
		const rootAgentsAfter = readFileSync(
			path.join(tmpRoot, "AGENTS.md"),
			"utf8",
		);
		assert.match(rootAgentsAfter, /<!-- aqven:begin 0\.1\.6 -->/);
		assert.match(rootAgentsAfter, /# Canonical Rules/);
		assert.match(rootAgentsAfter, /Stay intact\./);

		const serverJsonAfter = JSON.parse(
			readFileSync(path.join(tmpRoot, "server.json"), "utf8"),
		);
		assert.equal(serverJsonAfter.version, "0.1.6");
		assert.equal(serverJsonAfter.packages[0].version, "0.1.6");

		assert.throws(
			() =>
				bumpWorkspaceVersion({
					repoRoot: tmpRoot,
					spec: "0.1.5",
					skipLockfile: true,
				}),
			/must be greater than current/,
		);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});
