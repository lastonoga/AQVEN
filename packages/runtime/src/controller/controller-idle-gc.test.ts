import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createPlatformDb } from "@aqven/db";
import { PlatformMemoryAdapter } from "../checkpoint-dedup";
import { ControllerClient } from "./client";
import { startControllerDaemon } from "./daemon";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"..",
	"..",
);
const REPO_NODE_MODULES = path.join(REPO_ROOT, "node_modules");

function sha256(s: string): string {
	return createHash("sha256").update(s).digest("hex");
}

test("Controller Reconciler automatic Idle-GC: prunes settled done checkpoints + orphaned payloads when idle while protecting recent error checkpoints for retry", async () => {
	const workspaceRoot = mkdtempSync(path.join(tmpdir(), "aqven-ctl-gc-"));
	writeFileSync(
		path.join(workspaceRoot, "package.json"),
		JSON.stringify({ name: "ctl-gc-ws", private: true, type: "module" }),
		"utf8",
	);
	symlinkSync(
		REPO_NODE_MODULES,
		path.join(workspaceRoot, "node_modules"),
		"dir",
	);
	const probesDir = path.join(workspaceRoot, "probes");
	mkdirSync(path.join(probesDir, "echo"), { recursive: true });
	const dbPath = path.join(workspaceRoot, ".aqven", "platform.db");
	mkdirSync(path.dirname(dbPath), { recursive: true });
	const dbUrl = `file:${dbPath}`;

	const datasetPath = path.join(workspaceRoot, "ds.json");
	writeFileSync(datasetPath, JSON.stringify({ items: ["hello"] }));

	writeFileSync(
		path.join(probesDir, "echo", "probe.ts"),
		`import { readFileSync } from "node:fs";
import { defineWorkflow } from "@aqven/patterns";
import { defineProbe } from "@aqven/runtime";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";

const model = new MockLanguageModelV3({
  provider: "mock",
  modelId: "gc-mock",
  doGenerate: async () => ({
    content: [{ type: "text", text: JSON.stringify({ big: "payload-".repeat(2048) }) }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 2, noCache: 2 },
      outputTokens: { total: 2, text: 2 },
    },
    warnings: [],
  }),
});

const wf = defineWorkflow({
  id: "gc.echo",
  name: "GC Echo",
  input: z.object({ items: z.array(z.string()) }),
  result: z.object({ big: z.string() }).strict(),
  inferences: {
    gen: {
      agent: { name: "gen", instructions: "Return JSON.", model },
      prompt: () => "Go",
      output: z.object({ big: z.string() }).strict(),
    },
  },
  build: (inf, { chain }) =>
    chain.andAgent(() => inf.gen.prompt(), inf.gen.agent, { schema: inf.gen.output }),
});

export const probe = defineProbe({
  id: "gc.echo",
  version: 1,
  prepareInput: async ({ datasetPath }: { datasetPath: string }) =>
    JSON.parse(readFileSync(datasetPath, "utf8")),
  workflow: wf,
});
`,
		"utf8",
	);

	// Pre-seed a recent `error` run + its checkpoint payload (must survive 7-day failed retention!)
	const seedDb = await createPlatformDb(dbUrl);
	const errPayloadJson = JSON.stringify({
		errBlob: "keep-for-retry-".repeat(1024),
	});
	const errPayloadHash = sha256(errPayloadJson);
	const doneOrphanJson = JSON.stringify({
		doneBlob: "prune-me-".repeat(1024),
	});
	const doneOrphanHash = sha256(doneOrphanJson);
	try {
		const adapter = new PlatformMemoryAdapter({
			url: dbUrl,
			journalClient: seedDb,
		});
		await adapter.getExecutionStatus("init");
		await adapter.close();

		const recentIso = new Date(Date.now() - 60_000).toISOString();
		await seedDb.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h-err', 'probe', 'gc.echo', '1', '{}')",
		});
		await seedDb.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json, workflow_execution_id, started_at, finished_at)
			      VALUES
			        ('recent-failed-run', 'h-err', 'gc.echo', 'smoke', 'error', 'ds', 'ih', '{}', 'recent-failed-run', ?, ?),
			        ('settled-done-run', 'h-err', 'gc.echo', 'smoke', 'done', 'ds', 'ih', '{}', 'settled-done-run', ?, ?)`,
			args: [recentIso, recentIso, recentIso, recentIso],
		});
		await seedDb.execute({
			sql: "INSERT INTO voltagent_checkpoint_payloads (hash, payload) VALUES (?, ?), (?, ?)",
			args: [errPayloadHash, errPayloadJson, doneOrphanHash, doneOrphanJson],
		});
		const mkEvents = (h: string) =>
			JSON.stringify([
				{
					id: "e1",
					type: "step-complete",
					name: "s1",
					output: { $cp: 2, t: "s", h },
				},
			]);
		await seedDb.execute({
			sql: `INSERT INTO voltagent_memory_workflow_states (id, workflow_id, workflow_name, status, input, events, metadata, created_at, updated_at)
			      VALUES
			        ('recent-failed-run', 'gc.echo', 'GC Echo', 'failed', '{}', ?, '{"__aqven_checkpoint_format":{"v":2,"m":1}}', ?, ?),
			        ('settled-done-run::stage::s1', 'gc.echo', 'GC Echo', 'completed', '{}', ?, '{"__aqven_checkpoint_format":{"v":2,"m":1}}', ?, ?)`,
			args: [
				mkEvents(errPayloadHash),
				recentIso,
				recentIso,
				mkEvents(doneOrphanHash),
				recentIso,
				recentIso,
			],
		});
	} finally {
		seedDb.close();
	}

	const daemon = await startControllerDaemon({
		workspaceRoot,
		dbUrl,
		probesDir,
		idleTickMs: 80,
		storageGcEnabled: true,
		storageGcIntervalMs: 120,
		config: {
			retention: {
				checkpoints: {
					doneOlderThanDays: 0,
					olderThanDays: 7,
				},
			},
		},
	});
	const client = ControllerClient.fromConnectionInfo(daemon.info);

	try {
		const submitted = await client.submitJob({
			kind: "probe_run",
			probeId: "gc.echo",
			datasetRef: datasetPath,
			runKind: "smoke",
			limit: 1,
			probesDir,
		});
		const settled = await client.waitForJob(submitted.jobId);
		assert.equal(settled.phase, "succeeded", settled.error ?? "");

		// Wait briefly for an idle tick to complete all Idle-GC phases + persist telemetry
		const deadline = Date.now() + 5_000;
		let remainingWs: string[] = [];
		let remainingPayloads: string[] = [];
		let hasGcCompletedEvent = false;
		const inspectDb = await createPlatformDb(dbUrl);
		try {
			while (Date.now() < deadline) {
				const wsRows = await inspectDb.execute(
					"SELECT id FROM voltagent_memory_workflow_states ORDER BY id",
				);
				remainingWs = wsRows.rows.map((r) => String(r.id));
				const pRows = await inspectDb.execute(
					"SELECT hash FROM voltagent_checkpoint_payloads ORDER BY hash",
				);
				remainingPayloads = pRows.rows.map((r) => String(r.hash));
				if (
					remainingWs.length === 1 &&
					remainingWs[0] === "recent-failed-run" &&
					remainingPayloads.length === 1 &&
					remainingPayloads[0] === errPayloadHash
				) {
					const gcLogs = await client.getLogs({ limit: 50 });
					hasGcCompletedEvent = gcLogs.items.some(
						(e) => e.action === "storage_gc_completed",
					);
					if (hasGcCompletedEvent) {
						break;
					}
				}
				await new Promise((r) => setTimeout(r, 60));
			}

			assert.deepEqual(
				remainingWs,
				["recent-failed-run"],
				"Idle-GC must prune settled done states (including ::stage::) while keeping recent failed runs for retry",
			);
			assert.deepEqual(
				remainingPayloads,
				[errPayloadHash],
				"Idle-GC must delete orphaned done checkpoint_payloads while preserving payloads referenced by protected runs",
			);
			assert.ok(
				hasGcCompletedEvent,
				"controller_events must record storage_gc_completed telemetry",
			);
		} finally {
			inspectDb.close();
		}
	} finally {
		client.close();
		await daemon.stop("test_done");
		rmSync(workspaceRoot, { recursive: true, force: true });
	}
});
