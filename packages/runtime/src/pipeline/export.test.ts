import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { defineWorkflow, mediaPath } from "@aqven/patterns";
import type { PipelineExportManifest } from "@aqven/shared";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { createApiApp } from "../api/routes";
import { defineProbe } from "../builder";
import { createPlatformMcpServer } from "../mcp/server";
import { createProbeRuntime } from "../runtime";
import {
	definePipeline,
	exportPipelineRunToDirectory,
	runPipeline,
} from "./index";

function createTestMediaPipeline(workspaceDir: string) {
	const assetsDir = path.join(workspaceDir, "datasets", "sample-bundle");
	mkdirSync(path.join(assetsDir, "images"), { recursive: true });
	const imgAlpha = path.join(assetsDir, "images", "photo-01.jpg");
	const imgBeta = path.join(assetsDir, "images", "photo-02.png");
	const dotEnvSecret = path.join(workspaceDir, ".env");
	writeFileSync(imgAlpha, Buffer.from("ffd8ffe000104a4649460001", "hex"));
	writeFileSync(imgBeta, Buffer.from("89504e470d0a1a0a0000000d", "hex"));
	writeFileSync(dotEnvSecret, "SECRET_TOKEN=do_not_export\n", "utf8");

	const collectInputSchema = z
		.object({
			entityKey: z.string(),
			shouldFailCheck: z.boolean(),
		})
		.strict();

	const assetRecordSchema = z
		.object({
			assetId: z.string(),
			path: mediaPath("image/*"),
			mediaType: z.string(),
			bytes: z.number().int().nonnegative(),
		})
		.strict();

	const collectResultSchema = z
		.object({
			entityKey: z.string(),
			shouldFailCheck: z.boolean(),
			preparedAssets: z.array(assetRecordSchema),
		})
		.strict();

	const collectProbe = defineProbe({
		id: "asset.collect",
		version: 1,
		workflow: defineWorkflow({
			id: "asset.collect",
			name: "Asset Collect",
			input: collectInputSchema,
			result: collectResultSchema,
			inferences: {},
			build: (_deps, { chain }) =>
				chain.andThen({
					id: "collect-step",
					execute: async ({ data }) => ({
						entityKey: data.entityKey,
						shouldFailCheck: data.shouldFailCheck,
						preparedAssets: [
							{
								assetId: "asset:photo-01",
								path: imgAlpha,
								mediaType: "image/jpeg",
								bytes: 12,
							},
							{
								assetId: "asset:photo-02",
								path: "datasets/sample-bundle/images/photo-02.png",
								mediaType: "image/png",
								bytes: 12,
							},
							// Sensitive / out-of-policy paths that MUST be rejected by sandbox containment:
							{
								assetId: "asset:secret-env",
								path: dotEnvSecret,
								mediaType: "image/jpeg",
								bytes: 12,
							},
							{
								assetId: "asset:escape",
								path: "../../../../etc/passwd",
								mediaType: "image/jpeg",
								bytes: 12,
							},
						],
					}),
				}),
		}),
		evaluate: ({ check: c }) => ({
			checks: [
				c.everyItem({
					name: "quality-gate",
					items: ({ result }) => [result],
					key: (r) => r.entityKey,
					where: (r) => !r.shouldFailCheck,
				}),
			],
		}),
	});

	const finalResultSchema = z
		.object({
			entityKey: z.string(),
			selectedAssets: z.array(
				z
					.object({
						assetId: z.string(),
						tag: z.string(),
					})
					.strict(),
			),
		})
		.strict();

	const pipeline = definePipeline({
		id: "catalog.export-test",
		version: 1,
		input: collectInputSchema,
		result: finalResultSchema,
		prepareItems: async () => [
			{
				key: "region-north/alpha-item",
				label: "Alpha Item",
				input: { entityKey: "region-north/alpha-item", shouldFailCheck: false },
			},
			{
				key: "region-south/beta-item",
				label: "Beta Item",
				input: { entityKey: "region-south/beta-item", shouldFailCheck: false },
			},
			{
				key: "region-west/blocked-item",
				label: "Blocked Item",
				input: {
					entityKey: "region-west/blocked-item",
					shouldFailCheck: true,
				},
			},
		],
		execution: {
			mode: "settle",
			onCheckFail: "block",
		},
		build: ({ chain }) =>
			chain.andProbe(collectProbe, { id: "asset.collect" }).andThen({
				id: "assemble",
				execute: async ({ data }) => ({
					entityKey: data.entityKey,
					selectedAssets: data.preparedAssets
						.slice(0, 2)
						.map((a) => ({ assetId: a.assetId, tag: "primary" })),
				}),
			}),
	});

	return { pipeline, collectProbe };
}

test("exportPipelineRunToDirectory exports per-item JSONs, manifest.json, and sandboxed media assets", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-pipeline-export-"));
	const dbUrl = `file:${path.join(dir, ".aqven", "platform.db")}`;
	mkdirSync(path.join(dir, ".aqven"), { recursive: true });
	const { pipeline } = createTestMediaPipeline(dir);

	const runtime = await createProbeRuntime({
		dbUrl,
		blobsDir: path.join(dir, ".aqven", "blobs"),
	});
	try {
		const runSummary = await runPipeline(runtime, pipeline, {
			datasetRef: "memory:export-test",
			kind: "smoke",
		});
		assert.equal(runSummary.counts.done, 2);
		assert.equal(runSummary.counts.error, 1);

		const outDir = path.join(dir, "exported-bundle");
		const exportSummary = await exportPipelineRunToDirectory({
			client: runtime.client,
			pipelineRunId: runSummary.pipelineRunId.slice(0, 8),
			outputDir: outDir,
			pipeline,
			includeMedia: true,
			cwd: dir,
			dbUrl,
		});

		assert.equal(exportSummary.pipelineRunId, runSummary.pipelineRunId);
		assert.equal(exportSummary.counts.totalItems, 3);
		assert.equal(exportSummary.counts.exportedItems, 2);
		assert.equal(exportSummary.counts.skippedItems, 1);
		// 2 valid images per exported item (sensitive .env & ../../etc/passwd rejected!)
		assert.equal(exportSummary.counts.mediaFilesCopied, 4);

		const manifest = JSON.parse(
			readFileSync(path.join(outDir, "manifest.json"), "utf8"),
		) as PipelineExportManifest;
		assert.equal(manifest.schemaVersion, 1);
		assert.equal(manifest.items.length, 2);
		assert.equal(manifest.skippedItems.length, 1);
		assert.equal(manifest.skippedItems[0]?.itemKey, "region-west/blocked-item");
		assert.equal(manifest.skippedItems[0]?.status, "error");
		assert.equal(manifest.skippedItems[0]?.stageId, "asset.collect");

		const alphaEntry = manifest.items.find(
			(i) => i.itemKey === "region-north/alpha-item",
		);
		assert.ok(alphaEntry);
		assert.equal(alphaEntry.file, "items/region-north/alpha-item.json");
		const alphaJson = JSON.parse(
			readFileSync(path.join(outDir, alphaEntry.file), "utf8"),
		) as { entityKey: string; selectedAssets: Array<{ assetId: string }> };
		assert.equal(alphaJson.entityKey, "region-north/alpha-item");
		assert.equal(alphaEntry.mediaFiles?.length, 2);
		assert.equal(alphaEntry.mediaFiles?.[0]?.id, "asset:photo-01");
		assert.ok(
			existsSync(path.join(outDir, alphaEntry.mediaFiles?.[0]?.file ?? "")),
		);
		assert.ok(
			existsSync(path.join(outDir, alphaEntry.mediaFiles?.[1]?.file ?? "")),
		);

		// Re-exporting without overwrite must throw a typed validation error
		await assert.rejects(
			() =>
				exportPipelineRunToDirectory({
					client: runtime.client,
					pipelineRunId: runSummary.pipelineRunId,
					outputDir: outDir,
					pipeline,
					cwd: dir,
					dbUrl,
				}),
			/already contains manifest\.json/,
		);

		// Re-exporting with overwrite: true succeeds
		const overwritten = await exportPipelineRunToDirectory({
			client: runtime.client,
			pipelineRunId: runSummary.pipelineRunId,
			outputDir: outDir,
			pipeline,
			includeMedia: false,
			itemKeys: ["region-south/beta-item"],
			overwrite: true,
			cwd: dir,
			dbUrl,
		});
		assert.equal(overwritten.counts.exportedItems, 1);
		assert.equal(overwritten.counts.mediaFilesCopied, 0);
	} finally {
		await runtime.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("GET /api/pipeline-runs/:id/export streams a standards-compliant ZIP archive and MCP tools expose results & export", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-pipeline-zip-mcp-"));
	const dbUrl = `file:${path.join(dir, ".aqven", "platform.db")}`;
	mkdirSync(path.join(dir, ".aqven"), { recursive: true });
	const { pipeline, collectProbe } = createTestMediaPipeline(dir);

	const runtime = await createProbeRuntime({
		dbUrl,
		blobsDir: path.join(dir, ".aqven", "blobs"),
	});
	try {
		const runSummary = await runPipeline(runtime, pipeline, {
			datasetRef: "memory:zip-mcp-test",
			kind: "smoke",
		});

		const app = createApiApp({
			client: runtime.client,
			probes: new Map([[collectProbe.id, { definition: collectProbe, dir }]]),
			probeErrors: [],
			pipelines: new Map([[pipeline.id, { definition: pipeline, dir }]]),
			pipelineErrors: [],
			config: undefined,
			dbUrl,
			cwd: dir,
			probeDir: dir,
			controllerEnabled: false,
		});

		const res = await app.request(
			`/api/pipeline-runs/${runSummary.pipelineRunId.slice(0, 8)}/export?includeMedia=1`,
		);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("content-type"), "application/zip");
		const disposition = res.headers.get("content-disposition") ?? "";
		assert.match(disposition, /attachment; filename="catalog\.export-test-/);

		const zipBytes = Buffer.from(await res.arrayBuffer());
		const zipPath = path.join(dir, "download.zip");
		const extractDir = path.join(dir, "unzipped");
		mkdirSync(extractDir, { recursive: true });
		writeFileSync(zipPath, zipBytes);

		// Verify archive integrity with system `unzip -t` and extract it
		execFileSync("unzip", ["-t", zipPath], { stdio: "pipe" });
		execFileSync("unzip", ["-q", zipPath, "-d", extractDir], {
			stdio: "pipe",
		});

		const rootFolder = `catalog.export-test-${runSummary.pipelineRunId.slice(0, 8)}`;
		const unzippedManifest = JSON.parse(
			readFileSync(path.join(extractDir, rootFolder, "manifest.json"), "utf8"),
		) as PipelineExportManifest;
		assert.equal(unzippedManifest.counts.exportedItems, 2);
		assert.equal(unzippedManifest.counts.mediaFilesCopied, 4);
		for (const item of unzippedManifest.items) {
			assert.ok(existsSync(path.join(extractDir, rootFolder, item.file)));
			for (const mf of item.mediaFiles ?? []) {
				assert.ok(existsSync(path.join(extractDir, rootFolder, mf.file)));
			}
		}

		// Verify MCP tools `aqven_pipeline_results` and `aqven_pipeline_export`
		const mcpServer = createPlatformMcpServer({ dbUrl, cwd: dir });
		const mcpClient = new Client({
			name: "pipeline-export-mcp-test",
			version: "1.0.0",
		});
		const [clientTransport, serverTransport] =
			InMemoryTransport.createLinkedPair();
		await Promise.all([
			mcpServer.connect(serverTransport),
			mcpClient.connect(clientTransport),
		]);
		try {
			const listRes = await mcpClient.callTool({
				name: "aqven_pipeline_results",
				arguments: {
					pipelineRunId: runSummary.pipelineRunId.slice(0, 8),
					jsonPath: "$.entityKey",
				},
			});
			const listEnv = JSON.parse(
				((listRes.content as Array<{ text?: string }>)[0]?.text ??
					"{}") as string,
			);
			assert.equal(listEnv.data.totalMatchingItems, 2);
			assert.equal(listEnv.data.items[0].projected, "region-north/alpha-item");

			const itemRes = await mcpClient.callTool({
				name: "aqven_pipeline_results",
				arguments: {
					pipelineRunId: runSummary.pipelineRunId,
					itemKey: "region-south/beta-item",
					encoding: "utf8",
				},
			});
			const itemEnv = JSON.parse(
				((itemRes.content as Array<{ text?: string }>)[0]?.text ??
					"{}") as string,
			);
			const parsedChunk = JSON.parse(itemEnv.data.chunk.data as string);
			assert.equal(parsedChunk.entityKey, "region-south/beta-item");

			const mcpOutDir = path.join(dir, "mcp-exported");
			const expRes = await mcpClient.callTool({
				name: "aqven_pipeline_export",
				arguments: {
					pipelineRunId: runSummary.pipelineRunId.slice(0, 8),
					outputDir: mcpOutDir,
					includeMedia: true,
				},
			});
			const expEnv = JSON.parse(
				((expRes.content as Array<{ text?: string }>)[0]?.text ??
					"{}") as string,
			);
			assert.equal(expEnv.data.counts.exportedItems, 2);
			// Fallback untyped binary media discovery works even without pipelinesDir!
			assert.equal(expEnv.data.counts.mediaFilesCopied, 4);
			assert.ok(existsSync(path.join(mcpOutDir, "manifest.json")));
		} finally {
			await mcpClient.close();
			await mcpServer.close();
		}
	} finally {
		await runtime.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
