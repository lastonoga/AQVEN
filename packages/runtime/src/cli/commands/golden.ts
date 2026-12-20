import { createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import { loadAqvenConfig, projectEmbedderOf } from "../../config";
import { RuntimeConfigError } from "../../errors";
import { createLifecycleRegistry } from "../../lifecycle";
import { discoverProbes } from "../../registry";
import {
	type ParsedArgs,
	USAGE,
	artifactItems,
	resolveCliDbUrl,
	resolveProbesDir,
	resolveRunId,
} from "../env";

export async function goldenCommand(parsed: ParsedArgs): Promise<number> {
	const subcommand = parsed.positionals[0];
	const dbUrl = resolveCliDbUrl();
	const client = await createPlatformDb(dbUrl);
	const journal = new Journal(client);
	const emitGoldenChanged = async (goldenId: string): Promise<void> => {
		const probesDir = resolveProbesDir();
		const [discovered, config] = await Promise.all([
			discoverProbes(probesDir),
			loadAqvenConfig(probesDir),
		]);
		await createLifecycleRegistry(config?.hooks).goldenChanged(goldenId, {
			client,
			probes: discovered.probes,
			config,
			recomputeWorker: { dbUrl, probeDir: probesDir },
		});
	};
	try {
		switch (subcommand) {
			case "queue": {
				const runIdArg = parsed.flags.get("--run");
				if (!runIdArg) {
					throw new RuntimeConfigError("golden queue requires --run <run-id>");
				}
				const runId = await resolveRunId(client, runIdArg);
				if (!runId) {
					throw new RuntimeConfigError(`no unique run matches "${runIdArg}"`);
				}
				const artifactName = parsed.flags.get("--artifact") ?? "result";
				const artifact = await journal.getArtifact(runId, artifactName);
				if (artifact === undefined) {
					throw new RuntimeConfigError(
						`Run ${runId} has no artifact "${artifactName}"`,
					);
				}
				for (const item of artifactItems(artifact)) {
					console.log(
						JSON.stringify({
							target_key: item.key,
							candidate: item.payload,
							verdict: "",
							correction: null,
							rationale: "",
						}),
					);
				}
				return 0;
			}
			case "ingest": {
				const file = parsed.flags.get("--file");
				if (!file) {
					throw new RuntimeConfigError("golden ingest requires --file <path>");
				}
				const { readFile } = await import("node:fs/promises");
				const lines = (await readFile(file, "utf8"))
					.split("\n")
					.filter((line) => line.trim().length > 0);
				const kind = parsed.flags.get("--kind") ?? "item";
				const runId = parsed.flags.get("--run");
				let ingested = 0;
				for (const line of lines) {
					const entry = JSON.parse(line) as {
						target_key?: string;
						verdict?: string;
						candidate?: unknown;
						correction?: unknown;
						rationale?: string;
					};
					if (
						!entry.target_key ||
						(entry.verdict !== "keep" &&
							entry.verdict !== "drop" &&
							entry.verdict !== "fix")
					) {
						continue;
					}
					await journal.golden.addVerdict({
						targetKind: kind,
						targetKey: entry.target_key,
						runId,
						verdict: entry.verdict,
						candidate: entry.candidate,
						correction: entry.correction ?? undefined,
						rationale: entry.rationale,
					});
					ingested += 1;
				}
				console.log(`ingested ${ingested} verdicts`);
				await emitGoldenChanged("*");
				return 0;
			}
			case "build": {
				const name = parsed.flags.get("--name");
				if (!name) {
					throw new RuntimeConfigError("golden build requires --name <name>");
				}
				const kind = parsed.flags.get("--kind") ?? "item";
				const verdicts = await journal.golden.listVerdicts({
					targetKind: kind,
				});
				const latestByKey = new Map<string, (typeof verdicts)[number]>();
				for (const verdict of verdicts) {
					latestByKey.set(verdict.targetKey, verdict);
				}
				const items = [...latestByKey.values()].flatMap((verdict) => {
					if (verdict.verdict === "drop") return [];
					if (verdict.verdict === "fix") {
						return [
							{
								itemKey: verdict.targetKey,
								payload: verdict.correction,
								sourceVerdictId: verdict.verdictId,
							},
						];
					}
					return [
						{
							itemKey: verdict.targetKey,
							payload: verdict.candidate,
							sourceVerdictId: verdict.verdictId,
						},
					];
				});
				if (items.length === 0) {
					throw new RuntimeConfigError(`No usable verdicts of kind "${kind}"`);
				}
				const created = await journal.golden.createGoldenSet(name);
				await journal.golden.addGoldenItems(created.goldenId, items);
				await emitGoldenChanged(created.goldenId);
				console.log(
					`draft golden set ${created.goldenId} name=${name} version=${created.version} items=${items.length} (approve with: aqven golden approve --set ${created.goldenId})`,
				);
				return 0;
			}
			case "approve": {
				const goldenId = parsed.flags.get("--set");
				if (!goldenId) {
					throw new RuntimeConfigError("golden approve requires --set <id>");
				}
				await journal.golden.approveGoldenSet(goldenId);
				console.log(`approved ${goldenId}`);
				return 0;
			}
			case "fork": {
				const goldenId = parsed.flags.get("--set");
				if (!goldenId) {
					throw new RuntimeConfigError("golden fork requires --set <id>");
				}
				const fork = await journal.golden.forkGoldenSet(goldenId);
				console.log(`forked to draft ${fork.goldenId} version=${fork.version}`);
				return 0;
			}
			case "list": {
				for (const set of await journal.golden.listGoldenSets()) {
					console.log(
						`${set.name} v${set.version} ${set.status} ${set.goldenId}`,
					);
				}
				return 0;
			}
			default:
				console.error(USAGE);
				return 1;
		}
	} finally {
		client.close();
	}
}

export async function compareCommand(parsed: ParsedArgs): Promise<number> {
	const runIdArg = parsed.flags.get("--run");
	const goldenName = parsed.flags.get("--golden");
	if (!runIdArg) {
		console.error("compare requires --run <run-id> [--golden <set-name>]");
		return 1;
	}
	const artifactName = parsed.flags.get("--artifact") ?? "result";
	const client = await createPlatformDb(resolveCliDbUrl());
	const journal = new Journal(client);
	try {
		const runId = await resolveRunId(client, runIdArg);
		if (!runId) {
			throw new RuntimeConfigError(`no unique run matches "${runIdArg}"`);
		}
		const artifact = await journal.getArtifact(runId, artifactName);
		if (artifact === undefined) {
			throw new RuntimeConfigError(
				`Run ${runId} has no artifact "${artifactName}"`,
			);
		}

		const runRow = (
			await client.execute({
				sql: "SELECT probe_id FROM runs WHERE run_id = ?",
				args: [runId],
			})
		).rows[0];
		const probeId = runRow ? String(runRow.probe_id) : undefined;
		const probesDir = resolveProbesDir();
		const discovered = await discoverProbes(probesDir);
		const loaded = probeId ? discovered.probes.get(probeId) : undefined;
		const binding = loaded?.definition.golden;
		const stability = loaded?.definition.stability;

		if (binding && stability?.items) {
			const {
				computeGoldenStability,
				loadGoldenItems,
				prepareCompareMatcher,
				resolveCompareRules,
				toStabilityItem,
			} = await import("../../stability");
			const config = await loadAqvenConfig(probesDir);
			const embedder = projectEmbedderOf(config, stability?.embedder);
			const { createDbEmbeddingCache } = await import("../../embedding-cache");
			const embeddingCache = embedder
				? createDbEmbeddingCache(client, embedder)
				: undefined;
			const goldenItems = await loadGoldenItems(
				binding,
				async (setName) => {
					const set = (
						await client.execute({
							sql: "SELECT golden_id FROM golden_sets WHERE name = ? AND status = 'approved' ORDER BY version DESC LIMIT 1",
							args: [setName],
						})
					).rows[0];
					if (!set) return [];
					const rows = await client.execute({
						sql: "SELECT item_key, payload_json FROM golden_items WHERE golden_id = ?",
						args: [set.golden_id],
					});
					return rows.rows.map((row) => ({
						item_key: String(row.item_key),
						payload_json: row.payload_json,
					}));
				},
				stability,
			);
			const compareRules = resolveCompareRules(stability);
			const runItems = stability
				.items(artifact)
				.map((fields) => toStabilityItem(fields, stability));
			const derived = compareRules
				? await prepareCompareMatcher(
						compareRules,
						embedder,
						[...runItems, ...goldenItems],
						{
							...(typeof config?.config?.embeddingThreshold === "number"
								? { embeddingThreshold: config.config.embeddingThreshold }
								: {}),
							...(embeddingCache ? { cache: embeddingCache } : {}),
						},
					)
				: undefined;
			const report = computeGoldenStability(
				[{ runId, status: "done", result: artifact }],
				goldenItems,
				{
					items: stability.items,
					...(stability.identity ? { identity: stability.identity } : {}),
					...(stability.compare ? { compare: stability.compare } : {}),
					...(stability.fields ? { fields: stability.fields } : {}),
					...(derived?.match ? { match: derived.match } : {}),
				},
			);
			const missing = report.items
				.filter((item) => item.present === 0)
				.map((item) => item.text);
			console.log(
				JSON.stringify(
					{
						golden: binding.file ?? binding.set,
						coverage: report.meanCoverage,
						found: goldenItems.length - missing.length,
						total: goldenItems.length,
						missing,
					},
					null,
					2,
				),
			);
			return 0;
		}

		if (!goldenName) {
			console.error(
				`probe "${probeId}" has no golden binding; pass --golden <set-name>`,
			);
			return 1;
		}
		const version = parsed.flags.get("--version");
		const summary = await journal.runGoldenComparison({
			runId,
			goldenRef: {
				name: goldenName,
				version: version === undefined ? undefined : Number(version),
			},
			actualItems: artifactItems(artifact),
		});
		console.log(JSON.stringify(summary, null, 2));
		return 0;
	} finally {
		client.close();
	}
}
