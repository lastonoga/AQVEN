import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { defineWorkflow } from "@aqven/patterns";
import type { PipelineRetryResult, PipelineRunDetail } from "@aqven/shared";
import { z } from "zod";
import type { ApiContext } from "./api/context";
import { createApiApp } from "./api/routes";
import { defineProbe } from "./builder";
import { definePipeline, retryPipelineRun, runPipeline } from "./pipeline";
import { createProbeRuntime } from "./runtime";

test("resumeProbe rejects probe_hash mismatch by default and succeeds with forceDanger: true while recording lineage event", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-force-danger-resume-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		let stepACalls = 0;
		let stepBCalls = 0;

		const makeProbe = (version: number, shouldFailStepB: boolean) => {
			const wf = defineWorkflow({
				id: "alpha.two-step",
				input: z.object({ seed: z.string() }),
				result: z.object({ finalValue: z.string() }),
				inferences: {},
				build: (_deps, { chain }) =>
					chain
						.andThen({
							id: "step-a",
							execute: async ({ data }) => {
								stepACalls += 1;
								return { prepared: `${data.seed.toUpperCase()}-A` };
							},
						})
						.andThen({
							id: "step-b",
							execute: async ({ data }) => {
								stepBCalls += 1;
								if (shouldFailStepB) {
									throw new Error("step-b defect in v1");
								}
								return { finalValue: `${data.prepared}-B-v${version}` };
							},
						}),
			});
			return defineProbe({
				id: "alpha.two-step",
				version,
				workflow: wf,
				prepareInput: async () => ({ seed: "hello" }),
			});
		};

		const probeV1 = makeProbe(1, true);
		const probeV2 = makeProbe(2, false);

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
		});
		try {
			const first = await runtime.runProbe(probeV1, {
				datasetRef: "mem-ds",
				kind: "smoke",
			});
			assert.equal(first.status, "error");
			assert.equal(stepACalls, 1);
			assert.equal(stepBCalls, 1);

			await assert.rejects(
				() =>
					runtime.resumeProbe(probeV2, {
						runId: first.runId,
						stepId: "step-b",
					}),
				/probe_hash mismatch.*--force-danger/,
			);
			assert.equal(stepACalls, 1);
			assert.equal(stepBCalls, 1);

			const resumed = await runtime.resumeProbe(probeV2, {
				runId: first.runId,
				stepId: "step-b",
				forceDanger: true,
			});
			assert.equal(resumed.status, "done");
			assert.notEqual(resumed.runId, first.runId);
			assert.equal(
				stepACalls,
				1,
				"upstream step-a must not re-run during forceDanger replay",
			);
			assert.equal(stepBCalls, 2);
			assert.deepEqual(resumed.result, { finalValue: "HELLO-A-B-v2" });

			const runRow = (
				await runtime.client.execute({
					sql: "SELECT probe_hash, resumed_from, replay_from_step, variant_json FROM runs WHERE run_id = ?",
					args: [resumed.runId],
				})
			).rows[0];
			assert.ok(runRow);
			assert.notEqual(resumed.probeHash, first.probeHash);
			assert.equal(String(runRow.probe_hash), resumed.probeHash);
			assert.equal(String(runRow.resumed_from), first.runId);
			assert.equal(String(runRow.replay_from_step), "step-b");
			const variant = JSON.parse(String(runRow.variant_json)) as Record<
				string,
				unknown
			>;
			assert.equal(variant.forceDanger, true);
			assert.equal(variant.sourceProbeHash, first.probeHash);

			const events = (
				await runtime.client.execute({
					sql: "SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'resume_force_danger'",
					args: [resumed.runId],
				})
			).rows;
			assert.equal(events.length, 1);
			const payload = JSON.parse(String(events[0]?.payload_json)) as Record<
				string,
				unknown
			>;
			assert.equal(payload.sourceRunId, first.runId);
			assert.equal(payload.sourceProbeHash, first.probeHash);
			assert.equal(payload.currentProbeHash, resumed.probeHash);
			assert.equal(payload.stepId, "step-b");
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("retryPipelineRun + REST API retries only failed items and failed parallel branches in place with --force-danger", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-pipeline-retry-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const counts = {
			collect: new Map<string, number>(),
			prepare: new Map<string, number>(),
			media: new Map<string, number>(),
			catalogExtract: new Map<string, number>(),
			catalogPrepare: new Map<string, number>(),
			assemble: new Map<string, number>(),
		};
		const bump = (bucket: Map<string, number>, key: string) => {
			bucket.set(key, (bucket.get(key) ?? 0) + 1);
		};

		const buildCampaignPipeline = (opts: {
			version: number;
			fixMediaDefect: boolean;
			fixCatalogPrepareDefect: boolean;
		}) => {
			const collectProbe = defineProbe({
				id: "stage.collect",
				version: 1,
				sourceHash: "hash-collect-v1",
				workflow: defineWorkflow({
					id: "stage.collect",
					input: z.object({ id: z.string(), title: z.string() }),
					result: z.object({
						id: z.string(),
						title: z.string(),
						pages: z.array(z.string()),
					}),
					inferences: {},
					build: (_d, { chain }) =>
						chain.andThen({
							id: "fetch-pages",
							execute: async ({ data }) => {
								bump(counts.collect, data.id);
								return {
									id: data.id,
									title: data.title,
									pages: [`page-1-${data.id}`, `page-2-${data.id}`],
								};
							},
						}),
				}),
				evaluate: ({ check }) => ({
					checks: [
						check.everyItem({
							name: "has_pages",
							items: ({ result }) => [result],
							key: (r) => r.id,
							where: (r) => r.pages.length > 0,
						}),
					],
				}),
			});

			const prepareProbe = defineProbe({
				id: "stage.prepare",
				version: 1,
				sourceHash: "hash-prepare-v1",
				workflow: defineWorkflow({
					id: "stage.prepare",
					input: z.object({
						id: z.string(),
						title: z.string(),
						pages: z.array(z.string()),
					}),
					result: z.object({
						id: z.string(),
						sections: z.array(z.string()),
					}),
					inferences: {},
					build: (_d, { chain }) =>
						chain.andThen({
							id: "group-sections",
							execute: async ({ data }) => {
								bump(counts.prepare, data.id);
								return {
									id: data.id,
									sections: data.pages.map((p) => `sec:${p}`),
								};
							},
						}),
				}),
				evaluate: ({ check }) => ({
					checks: [
						check.everyItem({
							name: "has_sections",
							items: ({ result }) => [result],
							key: (r) => r.id,
							where: (r) => r.sections.length === 2,
						}),
					],
				}),
			});

			const mediaProbe = defineProbe({
				id: "stage.media",
				version: opts.version,
				sourceHash: `hash-media-v${opts.version}`,
				workflow: defineWorkflow({
					id: "stage.media",
					input: z.object({ id: z.string(), sections: z.array(z.string()) }),
					result: z.object({
						id: z.string(),
						photos: z.array(z.string()),
						validMedia: z.boolean(),
					}),
					inferences: {},
					build: (_d, { chain }) =>
						chain.andThen({
							id: "select-photos",
							execute: async ({ data }) => {
								bump(counts.media, data.id);
								const validMedia =
									data.id !== "item-both-fail" || opts.fixMediaDefect;
								return {
									id: data.id,
									photos: [`photo-${data.id}-1`],
									validMedia,
								};
							},
						}),
				}),
				evaluate: ({ check, metric }) => ({
					checks: [
						check.everyItem({
							name: "media_grounded",
							items: ({ result }) => [result],
							key: (r) => r.id,
							where: (r) => r.validMedia,
						}),
					],
					metrics: [
						metric.scalar({
							name: "photo_count",
							primary: true,
							value: ({ result }) => result.photos.length,
						}),
					],
				}),
			});

			const catalogExtractProbe = defineProbe({
				id: "catalog.extract",
				version: 1,
				sourceHash: "hash-catalog-extract-v1",
				workflow: defineWorkflow({
					id: "catalog.extract",
					input: z.object({ id: z.string(), pages: z.array(z.string()) }),
					result: z.object({
						id: z.string(),
						rawOffers: z.array(z.string()),
					}),
					inferences: {},
					build: (_d, { chain }) =>
						chain.andThen({
							id: "extract-offers",
							execute: async ({ data }) => {
								bump(counts.catalogExtract, data.id);
								return {
									id: data.id,
									rawOffers: [`offer-a-${data.id}`, `offer-b-${data.id}`],
								};
							},
						}),
				}),
				evaluate: ({ check }) => ({
					checks: [
						check.everyItem({
							name: "offers_non_empty",
							items: ({ result }) => [result],
							key: (r) => r.id,
							where: (r) => r.rawOffers.length === 2,
						}),
					],
				}),
			});

			const catalogPrepareProbe = defineProbe({
				id: "catalog.prepare",
				version: opts.version,
				sourceHash: `hash-catalog-prepare-v${opts.version}`,
				workflow: defineWorkflow({
					id: "catalog.prepare",
					input: z.object({ id: z.string(), rawOffers: z.array(z.string()) }),
					result: z.object({
						id: z.string(),
						cleanOffers: z.array(z.string()),
						validCatalog: z.boolean(),
					}),
					inferences: {},
					build: (_d, { chain }) =>
						chain.andThen({
							id: "clean-offers",
							execute: async ({ data }) => {
								bump(counts.catalogPrepare, data.id);
								const validCatalog =
									data.id === "item-ok" || opts.fixCatalogPrepareDefect;
								return {
									id: data.id,
									cleanOffers: data.rawOffers.map((o) => `clean:${o}`),
									validCatalog,
								};
							},
						}),
				}),
				evaluate: ({ check, metric }) => ({
					checks: [
						check.everyItem({
							name: "catalog_clean",
							items: ({ result }) => [result],
							key: (r) => r.id,
							where: (r) => r.validCatalog,
						}),
					],
					metrics: [
						metric.scalar({
							name: "offer_count",
							primary: true,
							value: ({ result }) => result.cleanOffers.length,
						}),
					],
				}),
			});

			const def = definePipeline({
				id: "entity.profile",
				version: opts.version,
				input: z.object({ id: z.string(), title: z.string() }),
				result: z.object({
					id: z.string(),
					title: z.string(),
					sectionCount: z.number(),
					photos: z.array(z.string()),
					offers: z.array(z.string()),
				}),
				prepareItems: async () => [
					{
						key: "item-ok",
						label: "Alpha Healthy",
						input: { id: "item-ok", title: "Alpha Healthy" },
					},
					{
						key: "item-partial-fail",
						label: "Beta Partial Fail",
						input: { id: "item-partial-fail", title: "Beta Partial Fail" },
					},
					{
						key: "item-both-fail",
						label: "Gamma Both Fail",
						input: { id: "item-both-fail", title: "Gamma Both Fail" },
					},
				],
				build: ({ chain }) =>
					chain
						.andProbe(collectProbe)
						.andProbe(prepareProbe)
						.andAll({
							id: "enrich",
							branches: {
								mediaBranch: (b) => b.andProbe(mediaProbe),
								catalogBranch: (b) =>
									b
										.andProbe(catalogExtractProbe, {
											adapt: ({ steps }) => ({
												id: steps["stage.collect"].id,
												pages: steps["stage.collect"].pages,
											}),
										})
										.andProbe(catalogPrepareProbe),
							},
						})
						.andThen({
							id: "assemble",
							execute: async ({ initialInput, data, steps }) => {
								bump(counts.assemble, initialInput.id);
								return {
									id: initialInput.id,
									title: initialInput.title,
									sectionCount: steps["stage.prepare"].sections.length,
									photos: data.mediaBranch.photos,
									offers: data.catalogBranch.cleanOffers,
								};
							},
						}),
				evaluate: ({ check }) => ({
					checks: [
						check.everyItem({
							name: "complete_profile",
							items: ({ result }) => [
								result as { id: string; photos: string[]; offers: string[] },
							],
							key: (r) => r.id,
							where: (r) => r.photos.length > 0 && r.offers.length === 2,
						}),
					],
				}),
			});

			return {
				...def,
				sourceHash: `pipeline-entity-profile-v${opts.version}`,
			};
		};

		const pipelineV1 = buildCampaignPipeline({
			version: 1,
			fixMediaDefect: false,
			fixCatalogPrepareDefect: false,
		});
		const pipelineV2 = buildCampaignPipeline({
			version: 2,
			fixMediaDefect: true,
			fixCatalogPrepareDefect: true,
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
		});
		try {
			const initial = await runPipeline(runtime, pipelineV1, {
				datasetRef: "mem-campaign",
				kind: "smoke",
			});
			assert.equal(initial.status, "error");
			assert.equal(initial.counts.done, 1);
			assert.equal(initial.counts.error, 2);

			// Every item ran collect, prepare, media, and catalog.extract once in v1
			for (const itemKey of [
				"item-ok",
				"item-partial-fail",
				"item-both-fail",
			]) {
				assert.equal(counts.collect.get(itemKey), 1);
				assert.equal(counts.prepare.get(itemKey), 1);
				assert.equal(counts.media.get(itemKey), 1);
				assert.equal(counts.catalogExtract.get(itemKey), 1);
				assert.equal(counts.catalogPrepare.get(itemKey), 1);
			}
			assert.equal(counts.assemble.get("item-ok"), 1);
			assert.equal(counts.assemble.get("item-partial-fail"), undefined);
			assert.equal(counts.assemble.get("item-both-fail"), undefined);

			// 1. Direct retryPipelineRun without forceDanger must reject hash mismatch
			await assert.rejects(
				() =>
					retryPipelineRun(runtime, pipelineV2, {
						pipelineRunId: initial.pipelineRunId,
					}),
				/pipeline_hash mismatch.*--force-danger/,
			);

			// 2. REST API GET detail exposes hashMismatch=true & POST without forceDanger returns 409
			const apiCtx: ApiContext = {
				client: runtime.client,
				dbUrl,
				probeDir: dir,
				config: undefined,
				probes: new Map(),
				probeErrors: [],
				pipelines: new Map([
					[pipelineV2.id, { definition: pipelineV2, dir: "entity-profile" }],
				]),
				pipelineErrors: [],
			};
			const app = createApiApp(apiCtx);

			const detailBeforeRes = await app.request(
				`/api/pipeline-runs/${initial.pipelineRunId}`,
			);
			assert.equal(detailBeforeRes.status, 200);
			const detailBefore = (await detailBeforeRes.json()) as PipelineRunDetail;
			assert.equal(detailBefore.hashMismatch, true);
			assert.ok(detailBefore.livePipelineHash);
			assert.notEqual(detailBefore.livePipelineHash, initial.pipelineHash);

			const conflictRes = await app.request(
				`/api/pipeline-runs/${initial.pipelineRunId}/retry`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({}),
				},
			);
			assert.equal(conflictRes.status, 409);
			const conflictBody = (await conflictRes.json()) as {
				error: string;
				code?: string;
			};
			assert.equal(conflictBody.code, "PIPELINE_HASH_MISMATCH");

			// 3. Retry with forceDanger: true via retryPipelineRun
			const retried = await retryPipelineRun(runtime, pipelineV2, {
				pipelineRunId: initial.pipelineRunId,
				forceDanger: true,
			});
			assert.equal(retried.matchedCount, 2);
			assert.equal(retried.status, "done");
			assert.equal(retried.counts.done, 3);
			assert.equal(retried.counts.error, 0);

			// Healthy item was completely untouched
			assert.equal(counts.collect.get("item-ok"), 1);
			assert.equal(counts.assemble.get("item-ok"), 1);

			// Upstream stages & completed sibling andAll stage `catalog.extract` NEVER re-ran!
			for (const retriedKey of ["item-partial-fail", "item-both-fail"]) {
				assert.equal(
					counts.collect.get(retriedKey),
					1,
					`collect must stay cached for ${retriedKey}`,
				);
				assert.equal(
					counts.prepare.get(retriedKey),
					1,
					`prepare must stay cached for ${retriedKey}`,
				);
				assert.equal(
					counts.catalogExtract.get(retriedKey),
					1,
					`completed sibling catalog.extract inside andAll must stay hydrated & cached for ${retriedKey}`,
				);
				assert.equal(
					counts.catalogPrepare.get(retriedKey),
					2,
					`blocked catalog.prepare must re-run once for ${retriedKey}`,
				);
				assert.equal(
					counts.assemble.get(retriedKey),
					1,
					`downstream assemble must execute once for ${retriedKey}`,
				);
			}
			// On item-partial-fail, sibling `stage.media` already passed in v1 so it stayed cached (1 call)!
			// On item-both-fail, `stage.media` was blocked in v1 so it re-ran once (2 calls)!
			assert.equal(counts.media.get("item-partial-fail"), 1);
			assert.equal(counts.media.get("item-both-fail"), 2);

			// Verify in-place run rows: still exactly 3 item runs, all 'done', no self resumed_from, result artifacts written
			const itemRunRows = (
				await runtime.client.execute({
					sql: "SELECT run_id, item_key, status, resumed_from FROM runs WHERE pipeline_run_id = ? ORDER BY item_key",
					args: [initial.pipelineRunId],
				})
			).rows;
			assert.equal(itemRunRows.length, 3);
			for (const row of itemRunRows) {
				assert.equal(row.status, "done");
				assert.equal(row.resumed_from, null);
				const resultArtifact = await runtime.journal.getArtifact(
					String(row.run_id),
					"result",
				);
				assert.ok(resultArtifact);
			}

			// Verify API detail rollups: 0 blocked, 0 error, 3 done on every stage
			const detailAfterRes = await app.request(
				`/api/pipeline-runs/${initial.pipelineRunId}`,
			);
			assert.equal(detailAfterRes.status, 200);
			const detailAfter = (await detailAfterRes.json()) as PipelineRunDetail;
			assert.equal(detailAfter.status, "done");
			assert.equal(detailAfter.hashMismatch, false);
			assert.equal(detailAfter.counts.done, 3);
			assert.equal(detailAfter.counts.blocked, 0);
			assert.equal(detailAfter.counts.error, 0);
			for (const stage of detailAfter.stages) {
				assert.equal(
					stage.counts.done,
					3,
					`stage ${stage.stageId} rollup should have 3 done`,
				);
				assert.equal(stage.counts.blocked, 0);
				assert.equal(stage.counts.error, 0);
			}

			// 4. Explicit stageId option evicts that stage + downstream dependents while preserving upstream & independent sibling branch
			const stageRetried = await retryPipelineRun(runtime, pipelineV2, {
				pipelineRunId: initial.pipelineRunId,
				stageId: "catalog.extract",
				itemKeys: ["item-partial-fail"],
			});
			assert.equal(stageRetried.matchedCount, 1);
			assert.equal(stageRetried.status, "done");

			// Upstream stages & independent parallel branch `stage.media` stayed at 1 call!
			assert.equal(counts.collect.get("item-partial-fail"), 1);
			assert.equal(counts.prepare.get("item-partial-fail"), 1);
			assert.equal(counts.media.get("item-partial-fail"), 1);
			// Evicted `catalog.extract` (1 -> 2) and transitive downstream `catalog.prepare` (2 -> 3) + `assemble` (1 -> 2) re-ran!
			assert.equal(counts.catalogExtract.get("item-partial-fail"), 2);
			assert.equal(counts.catalogPrepare.get("item-partial-fail"), 3);
			assert.equal(counts.assemble.get("item-partial-fail"), 2);

			// Also verify POST /api/pipeline-runs/:id/retry works end-to-end:
			// item-ok still holds v1 checkpoints (never retried yet), so retrying it without forceDanger returns 409,
			// and retrying it with forceDanger: true succeeds while keeping upstream & parallel stages cached!
			const itemOkGuardRes = await app.request(
				`/api/pipeline-runs/${initial.pipelineRunId}/retry`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						stageId: "assemble",
						itemKeys: ["item-ok"],
					}),
				},
			);
			assert.equal(itemOkGuardRes.status, 409);

			const apiRetryRes = await app.request(
				`/api/pipeline-runs/${initial.pipelineRunId}/retry`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						stageId: "assemble",
						itemKeys: ["item-ok"],
						forceDanger: true,
					}),
				},
			);
			assert.equal(apiRetryRes.status, 200);
			const apiRetryBody = (await apiRetryRes.json()) as PipelineRetryResult;
			assert.equal(apiRetryBody.matchedCount, 1);
			assert.equal(apiRetryBody.status, "done");
			assert.equal(counts.collect.get("item-ok"), 1);
			assert.equal(counts.media.get("item-ok"), 1);
			assert.equal(counts.catalogPrepare.get("item-ok"), 1);
			assert.equal(counts.assemble.get("item-ok"), 2);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("retryProbeInPlace downgrades superseded error attempts to retried so top-level check.attempts passes while preserving attempt history", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-inplace-attempts-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		let shouldFail = true;
		const wf = defineWorkflow({
			id: "beta.attempts",
			input: z.object({ key: z.string() }),
			result: z.object({ ok: z.boolean() }),
			inferences: {},
			build: (_deps, { chain }) =>
				chain.andThen({
					id: "only-step",
					execute: async () => {
						if (shouldFail) {
							throw new Error("provider blocked content on attempt 1");
						}
						return { ok: true };
					},
				}),
		});
		const probe = defineProbe({
			id: "beta.attempts",
			version: 1,
			workflow: wf,
			prepareInput: async () => ({ key: "k1" }),
			evaluate: ({ check }) => ({
				checks: [check.attempts({ maxFailed: 0, maxRunaway: 0 })],
				metrics: [],
			}),
		});
		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
		});
		try {
			const first = await runtime.runProbe(probe, {
				datasetRef: "ds",
				kind: "smoke",
			});
			assert.equal(first.status, "error");
			const errAttemptId = await runtime.journal.startAttempt({
				runId: first.runId,
				stage: "only-step",
				itemKey: "k1",
				agentName: "mock-agent",
				modelRequested: "vendor/model-a",
			});
			await runtime.journal.failAttempt(
				errAttemptId,
				"error",
				"[content_blocked] blocked",
			);

			shouldFail = false;
			const retried = await runtime.retryProbeInPlace(probe, {
				runId: first.runId,
				stepId: "only-step",
			});
			assert.equal(retried.status, "done");
			const stats = await runtime.journal.runStats(first.runId);
			assert.equal(stats.attempts.error, 0);
			assert.equal(stats.attempts.retried, 1);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("POST /api/pipeline-runs/:id/retry retries settled failed items in-flight while sibling items are still running", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-inflight-retry-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		let failFastItem = true;
		let releaseSlowItem!: () => void;
		const slowItemGate = new Promise<void>((resolve) => {
			releaseSlowItem = resolve;
		});
		let fastItemSettledFirstFailure!: () => void;
		const fastItemFailedOnce = new Promise<void>((resolve) => {
			fastItemSettledFirstFailure = resolve;
		});
		let slowItemEntered!: () => void;
		const slowItemRunning = new Promise<void>((resolve) => {
			slowItemEntered = resolve;
		});

		const collectWf = defineWorkflow({
			id: "stage.collect",
			input: z.object({ key: z.string() }),
			result: z.object({ key: z.string(), collected: z.boolean() }),
			inferences: {},
			build: (_deps, { chain }) =>
				chain.andThen({
					id: "fetch",
					execute: async ({ data }) => {
						if (data.key === "item-slow") {
							slowItemEntered();
							await slowItemGate;
							return { key: data.key, collected: true };
						}
						if (failFastItem) {
							queueMicrotask(() => fastItemSettledFirstFailure());
							throw new Error("transient provider 403 on fast item");
						}
						return { key: data.key, collected: true };
					},
				}),
		});
		const collectProbe = defineProbe({
			id: "stage.collect",
			version: 1,
			workflow: collectWf,
			evaluate: ({ check }) => ({
				checks: [check.attempts({ maxFailed: 0, maxRunaway: 0 })],
				metrics: [],
			}),
		});

		const downstreamWf = defineWorkflow({
			id: "stage.after",
			input: z.object({ key: z.string(), collected: z.boolean() }),
			result: z.object({ key: z.string(), done: z.boolean() }),
			inferences: {},
			build: (_deps, { chain }) =>
				chain.andThen({
					id: "finish",
					execute: async ({ data }) => ({
						key: data.key,
						done: data.collected,
					}),
				}),
		});
		const downstreamProbe = defineProbe({
			id: "stage.after",
			version: 1,
			workflow: downstreamWf,
			evaluate: ({ check }) => ({
				checks: [check.attempts({ maxFailed: 0, maxRunaway: 0 })],
				metrics: [],
			}),
		});

		const pipeline = definePipeline({
			id: "gamma.inflight",
			version: 1,
			input: z.object({ key: z.string() }),
			result: z.object({ key: z.string(), done: z.boolean() }),
			prepareItems: async () => [
				{ key: "item-fast-fail", input: { key: "item-fast-fail" } },
				{ key: "item-slow", input: { key: "item-slow" } },
			],
			build: ({ chain }) =>
				chain
					.andProbe(collectProbe)
					.andBarrier({ id: "after-collect", mode: "auto" })
					.andProbe(downstreamProbe),
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
		});
		try {
			const campaignPromise = runPipeline(runtime, pipeline, {
				datasetRef: "ds",
				kind: "smoke",
			});

			await Promise.all([fastItemFailedOnce, slowItemRunning]);
			// Wait until `item-fast-fail` row is persisted as `error` in SQLite while `item-slow` is `running`
			let pipelineRunId = "";
			for (let i = 0; i < 60; i += 1) {
				const rows = (
					await runtime.client.execute(
						"SELECT pipeline_run_id, item_key, status FROM runs WHERE probe_id = 'gamma.inflight'",
					)
				).rows;
				const fastRow = rows.find(
					(r) => String(r.item_key) === "item-fast-fail",
				);
				const slowRow = rows.find((r) => String(r.item_key) === "item-slow");
				if (
					fastRow &&
					String(fastRow.status) === "error" &&
					slowRow &&
					String(slowRow.status) === "running"
				) {
					pipelineRunId = String(fastRow.pipeline_run_id);
					break;
				}
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.ok(
				pipelineRunId.length > 0,
				"expected item-fast-fail=error and item-slow=running concurrently",
			);

			const apiCtx: ApiContext = {
				client: runtime.client,
				dbUrl,
				probeDir: dir,
				config: undefined,
				probes: new Map(),
				probeErrors: [],
				pipelines: new Map([
					[pipeline.id, { definition: pipeline, dir, pipelineFile: dir }],
				]),
				pipelineErrors: [],
			};
			const app = createApiApp(apiCtx);

			// Targeting the actively running sibling `item-slow` must still return 409:
			const busyRes = await app.request(
				`/api/pipeline-runs/${pipelineRunId}/retry`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ itemKeys: ["item-slow"] }),
				},
			);
			assert.equal(busyRes.status, 409);

			// Retrying settled `item-fast-fail` (or campaign-wide failed retry) while `item-slow` is running MUST succeed!
			failFastItem = false;
			const retryRes = await app.request(
				`/api/pipeline-runs/${pipelineRunId}/retry`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({}),
				},
			);
			assert.equal(retryRes.status, 200);
			const retryBody = (await retryRes.json()) as PipelineRetryResult;
			assert.equal(retryBody.matchedCount, 1);

			// Now let `item-slow` finish; both items converge at `after-collect` and complete downstream!
			releaseSlowItem();
			const finalSummary = await campaignPromise;
			assert.equal(finalSummary.status, "done");
			assert.equal(finalSummary.counts.done, 2);
			assert.equal(finalSummary.counts.error, 0);
		} finally {
			releaseSlowItem();
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
