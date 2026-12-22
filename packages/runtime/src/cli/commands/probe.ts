import { createPlatformReadDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import { loadAqvenConfig } from "../../config";
import { withHotImportScope } from "../../hot-import";
import { discoverProbes } from "../../registry";
import { type ParsedArgs, resolveCliDbUrl, resolveProbesDir } from "../env";

export async function probesCommand(): Promise<number> {
	const { result: discovered } = await withHotImportScope((importer) =>
		discoverProbes(resolveProbesDir(), { importer }),
	);
	for (const [id, loaded] of discovered.probes) {
		console.log(`${id}  (${loaded.dir})`);
	}
	for (const error of discovered.errors) {
		console.log(`ERROR  ${error.dir}: ${error.error}`);
	}
	return discovered.errors.length > 0 ? 1 : 0;
}

export async function probeCommand(parsed: ParsedArgs): Promise<number> {
	const subcommand = parsed.positionals[0];
	const probeId = parsed.positionals[1];
	if (!subcommand || !probeId) {
		console.error(
			"probe test <id> --dataset <path> [--limit N] [--chaos N]\n" +
				"probe validate <id>",
		);
		return 1;
	}
	const probesDir = resolveProbesDir();
	const { result: discovered } = await withHotImportScope((importer) =>
		discoverProbes(probesDir, { importer }),
	);
	const loaded = discovered.probes.get(probeId);
	if (!loaded) {
		console.error(`Unknown probe "${probeId}".`);
		for (const error of discovered.errors) {
			console.error(`  ${error.dir}: failed to load — ${error.error}`);
		}
		return 1;
	}

	if (subcommand === "validate") {
		const {
			createApprovedGoldenSetLoader,
			validateProbeDefinition,
			validationItemText,
		} = await import("../../probe-validate");
		const { result: config } = await withHotImportScope((importer) =>
			loadAqvenConfig(probesDir, { importer }),
		);
		let readClient: Client | undefined;
		let loadGoldenSetRows:
			| ReturnType<typeof createApprovedGoldenSetLoader>
			| undefined;
		if (loaded.definition.golden?.set) {
			try {
				readClient = await createPlatformReadDb(resolveCliDbUrl());
				loadGoldenSetRows = createApprovedGoldenSetLoader(readClient);
			} catch {
				readClient = undefined;
				loadGoldenSetRows = undefined;
			}
		}
		const result = await (async () => {
			try {
				return await validateProbeDefinition(loaded.definition, {
					config,
					allProbes: [...discovered.probes.values()].map((e) => e.definition),
					...(loadGoldenSetRows ? { loadGoldenSetRows } : {}),
				});
			} finally {
				readClient?.close();
			}
		})();
		for (const note of result.notes) console.log(note);
		for (const warning of result.warnings) {
			console.log(`WARN ${validationItemText(warning)}`);
		}
		if (result.issues.length === 0) {
			console.log(`${probeId}: valid`);
			console.log(
				`iteration conclusions live in: aqven history ${probeId} (run chain, deltas, notes)`,
			);
			return 0;
		}
		for (const issue of result.issues) {
			console.log(`FAIL ${validationItemText(issue)}`);
		}
		return 1;
	}

	if (subcommand === "test") {
		const dataset = parsed.flags.get("--dataset");
		if (!dataset) {
			console.error("probe test requires --dataset <path>");
			return 1;
		}
		const limit = parsed.flags.get("--limit");
		const chaos = parsed.flags.get("--chaos");
		const { runProbeSelfTest } = await import("../../selftest/selftest");
		const report = await runProbeSelfTest(loaded.definition, {
			datasetRef: dataset,
			limit: limit === undefined ? 2 : Number(limit),
			chaosFirstCalls: chaos === undefined ? undefined : Number(chaos),
			keepDb: parsed.flags.has("--keep-db"),
		});
		if (report.dbDir) {
			console.log(`selftest journal kept at: ${report.dbDir}/selftest.db`);
		}
		if (report.issues.length === 0) {
			console.log(
				`${probeId}: selftest passed (run ${report.runId.slice(0, 8)}, determinism run ${report.determinismRunId?.slice(0, 8)})`,
			);
			return 0;
		}
		for (const issue of report.issues) {
			console.log(`FAIL ${issue.check}: ${issue.detail}`);
			console.log(`  why: ${issue.why}`);
		}
		return 1;
	}

	console.error(`Unknown probe subcommand: ${subcommand}`);
	return 1;
}
