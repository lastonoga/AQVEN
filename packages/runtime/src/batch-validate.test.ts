import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	contentText,
	defineAgent,
	defineInference,
	defineWorkflow,
	mediaBase64,
	mediaPath,
	mediaUrl,
	withContent,
} from "@aqven/patterns";
import { z } from "zod";
import {
	FULL_MOCK_BATCH_CAPABILITIES,
	createSelftestMockBatchTransport,
	selfTestPipelineBatch,
} from "./batch-selftest";
import type { BatchTransport, BatchTransportCapabilities } from "./batch-types";
import {
	evaluateMediaFieldOnTransport,
	inspectZodMediaFields,
	validatePipelineBatchReadiness,
} from "./batch-validate";
import { defineProbe } from "./builder";
import { defineAqvenConfig } from "./config";
import { definePipeline, validatePipelineDefinition } from "./pipeline";
import { validateProbeDefinition } from "./probe-validate";

function makeDummyTransport(
	id: string,
	overrides: Partial<BatchTransportCapabilities> = {},
	extra?: Pick<BatchTransport, "supportsModel" | "resolveBatchModelId">,
): BatchTransport {
	return createSelftestMockBatchTransport({
		id,
		capabilities: {
			...FULL_MOCK_BATCH_CAPABILITIES,
			...overrides,
		},
		...extra,
	}).transport;
}

const OPENROUTER_LIKE_CAPABILITIES: BatchTransportCapabilities = {
	inlineBase64Images: false,
	imageUrls: true,
	inlineBase64Files: false,
	fileUrls: true,
	videoUrls: true,
	inlineVideo: false,
	audioUrls: false,
	inlineAudio: false,
	structuredOutputs: true,
	embeddings: true,
	maxRequestsPerBatch: 50_000,
	maxBytesPerBatch: 200 * 1024 * 1024,
	maxMediaItemsPerBatch: 300,
};

function buildSingleInferenceProbe(options: {
	id: string;
	model?: string;
	inputSchema: z.ZodType;
	tools?: readonly unknown[] | (() => readonly unknown[]);
	agentTools?: readonly unknown[];
	customMessages?: boolean;
}) {
	const agent = defineAgent({
		name: `${options.id}-agent`,
		model: options.model ?? "provider-a/model-fast",
		instructions: "Return structured output.",
		...(options.agentTools ? { tools: options.agentTools as never } : {}),
	});

	const outputSchema = z
		.object({
			summary: z.string().min(1),
		})
		.strict();

	const infer = defineInference({
		agent,
		input: options.inputSchema,
		prompt: (input) => JSON.stringify(input),
		...(options.customMessages
			? {
					messages: (_input, renderedPrompt) => [
						{ role: "user", content: [{ type: "text", text: renderedPrompt }] },
					],
				}
			: {}),
		...(options.tools ? { tools: options.tools as never } : {}),
		output: outputSchema,
	});

	const workflow = defineWorkflow({
		id: options.id,
		name: options.id,
		input: options.inputSchema,
		result: outputSchema,
		inferences: { infer },
		build: (deps, { chain }) =>
			chain.andAgent({
				id: "call",
				inference: deps.infer,
				input: ({ data }) => data,
			}),
	});

	return defineProbe({
		id: options.id,
		version: 1,
		description: `Test probe ${options.id}`,
		workflow,
		evaluate: ({ check, metric }) => ({
			checks: [
				check.attempts({
					maxFailed: 0,
					maxRunaway: 0,
					desc: "Zero failed or truncated LLM attempts.",
				}),
			],
			metrics: [
				metric.scalar({
					name: "summary-chars",
					primary: true,
					unit: "count",
					value: ({ result }) => result.summary.length,
				}),
			],
		}),
	});
}

describe("inspectZodMediaFields", () => {
	test("extracts image, video, audio, PDF, and withContent object media fields", () => {
		assert.deepEqual(inspectZodMediaFields(mediaBase64("image/jpeg")), [
			{ path: "$", mediaType: "image/jpeg", source: "base64" },
		]);
		assert.deepEqual(inspectZodMediaFields(mediaUrl("image/png")), [
			{ path: "$", mediaType: "image/png", source: "uri" },
		]);
		assert.deepEqual(inspectZodMediaFields(mediaPath("image/webp")), [
			{ path: "$", mediaType: "image/webp", source: "path" },
		]);

		assert.deepEqual(
			inspectZodMediaFields(mediaPath("video/mp4", { timeRange: true })),
			[{ path: "$", mediaType: "video/mp4", source: "path" }],
		);
		assert.deepEqual(inspectZodMediaFields(mediaBase64("video/mp4")), [
			{ path: "$", mediaType: "video/mp4", source: "base64" },
		]);
		assert.deepEqual(inspectZodMediaFields(mediaUrl("video/mp4")), [
			{ path: "$", mediaType: "video/mp4", source: "uri" },
		]);

		assert.deepEqual(inspectZodMediaFields(mediaBase64("audio/mpeg")), [
			{ path: "$", mediaType: "audio/mpeg", source: "base64" },
		]);
		assert.deepEqual(inspectZodMediaFields(mediaPath("application/pdf")), [
			{ path: "$", mediaType: "application/pdf", source: "path" },
		]);

		const contentObj = withContent(z.object({ src: z.string() }).strict(), {
			mediaType: "image/png",
			fields: { src: "src" },
		});
		assert.deepEqual(inspectZodMediaFields(contentObj), [
			{ path: "$", mediaType: "image/png", source: "object" },
		]);
	});

	test("ignores formatted text annotations (markdown, code, plain)", () => {
		const textOnlySchema = z
			.object({
				md: contentText("markdown"),
				snippet: contentText("code", { language: "typescript" }),
				notes: contentText("plain", { allowEmpty: true }),
				regular: z.string(),
			})
			.strict();

		assert.deepEqual(inspectZodMediaFields(textOnlySchema), []);
	});

	test("walks deeply nested arrays, unions, optionals, tuples, reused $defs, and guards $ref cycles", () => {
		const sharedAttachment = z
			.object({
				thumb: mediaUrl("image/png"),
				raw: mediaBase64("image/jpeg").optional(),
			})
			.strict();

		const complexSchema = z
			.object({
				markdownIntro: contentText("markdown"),
				batches: z.array(
					z
						.object({
							primary: sharedAttachment,
							backup: sharedAttachment.nullable(),
							clipOrDoc: z.union([
								z.object({
									kind: z.literal("video"),
									video: mediaPath("video/mp4", { timeRange: true }),
								}),
								z.object({
									kind: z.literal("pdf"),
									doc: mediaPath("application/pdf"),
								}),
							]),
							pair: z.tuple([mediaUrl("video/mp4"), mediaBase64("audio/mpeg")]),
						})
						.strict(),
				),
			})
			.strict();

		const extracted = inspectZodMediaFields(complexSchema);
		assert.deepEqual(extracted, [
			{
				path: "batches[].primary.thumb",
				mediaType: "image/png",
				source: "uri",
			},
			{
				path: "batches[].primary.raw",
				mediaType: "image/jpeg",
				source: "base64",
			},
			{
				path: "batches[].backup.thumb",
				mediaType: "image/png",
				source: "uri",
			},
			{
				path: "batches[].backup.raw",
				mediaType: "image/jpeg",
				source: "base64",
			},
			{
				path: "batches[].clipOrDoc.video",
				mediaType: "video/mp4",
				source: "path",
			},
			{
				path: "batches[].clipOrDoc.doc",
				mediaType: "application/pdf",
				source: "path",
			},
			{
				path: "batches[].pair[0]",
				mediaType: "video/mp4",
				source: "uri",
			},
			{
				path: "batches[].pair[1]",
				mediaType: "audio/mpeg",
				source: "base64",
			},
		]);

		// Recursive JSON Schema $ref cycle guard
		const cyclicJsonSchema = {
			type: "object",
			properties: {
				rootNode: { $ref: "#/$defs/TreeNode" },
			},
			$defs: {
				TreeNode: {
					type: "object",
					properties: {
						icon: {
							type: "string",
							contentMediaType: "image/webp",
							format: "uri-reference",
						},
						children: {
							type: "array",
							items: { $ref: "#/$defs/TreeNode" },
						},
					},
				},
			},
		};
		assert.deepEqual(inspectZodMediaFields(cyclicJsonSchema), [
			{
				path: "rootNode.icon",
				mediaType: "image/webp",
				source: "path",
			},
		]);
	});
});

describe("evaluateMediaFieldOnTransport", () => {
	test("evaluates image, video, audio, and PDF delivery sources against transport capabilities & stager", () => {
		const openrouterLike = makeDummyTransport(
			"openrouter",
			OPENROUTER_LIKE_CAPABILITIES,
		);

		// image/jpeg base64 without stager -> unsupported, requires stager
		const imgBase64NoStager = evaluateMediaFieldOnTransport(
			{ path: "img", mediaType: "image/jpeg", source: "base64" },
			openrouterLike,
			false,
		);
		assert.equal(imgBase64NoStager.supportedInBatch, false);
		assert.equal(imgBase64NoStager.requiresMediaStager, true);
		assert.match(imgBase64NoStager.reason ?? "", /batch\.stageMedia/);

		// image/jpeg base64 with stager -> supported via stager
		const imgBase64WithStager = evaluateMediaFieldOnTransport(
			{ path: "img", mediaType: "image/jpeg", source: "base64" },
			openrouterLike,
			true,
		);
		assert.equal(imgBase64WithStager.supportedInBatch, true);
		assert.equal(imgBase64WithStager.requiresMediaStager, true);
		assert.equal(imgBase64WithStager.reason, undefined);

		// image/jpeg uri without stager -> natively supported
		const imgUri = evaluateMediaFieldOnTransport(
			{ path: "imgUrl", mediaType: "image/jpeg", source: "uri" },
			openrouterLike,
			false,
		);
		assert.equal(imgUri.supportedInBatch, true);
		assert.equal(imgUri.requiresMediaStager, false);

		// audio/mpeg when audioUrls=false & inlineAudio=false -> unsupported even with stager
		const audioUnsupported = evaluateMediaFieldOnTransport(
			{ path: "clip", mediaType: "audio/mpeg", source: "base64" },
			openrouterLike,
			true,
		);
		assert.equal(audioUnsupported.supportedInBatch, false);
		assert.equal(audioUnsupported.requiresMediaStager, false);

		// application/pdf path with fileUrls=true + stager -> supported
		const pdfStaged = evaluateMediaFieldOnTransport(
			{ path: "doc", mediaType: "application/pdf", source: "path" },
			openrouterLike,
			true,
		);
		assert.equal(pdfStaged.supportedInBatch, true);
		assert.equal(pdfStaged.requiresMediaStager, true);
	});
});

describe("validatePipelineBatchReadiness", () => {
	test("OpenRouter-like transport: handles base64 vs mediaUrl, stageMedia, video, and onUnsupportedMedia modes", () => {
		const openrouterTransport = makeDummyTransport(
			"openrouter",
			OPENROUTER_LIKE_CAPABILITIES,
		);

		// 1a. mediaBase64("image/jpeg") WITHOUT stageMedia -> sync_unsupported_media + warning (fallback_sync default)
		const base64ImageProbe = buildSingleInferenceProbe({
			id: "img.base64",
			inputSchema: z.object({ photo: mediaBase64("image/jpeg") }).strict(),
		});
		const base64Pipeline = definePipeline({
			id: "pipe.img-base64",
			version: 1,
			build: ({ chain }) => chain.andProbe(base64ImageProbe),
		});

		const fallbackReport = validatePipelineBatchReadiness(
			base64Pipeline,
			defineAqvenConfig({
				batch: {
					transports: { openrouter: openrouterTransport },
				},
			}),
		);
		assert.equal(fallbackReport.batchConfigured, true);
		assert.equal(fallbackReport.ready, true);
		assert.equal(fallbackReport.stages[0]?.mode, "sync_unsupported_media");
		assert.equal(
			fallbackReport.stages[0]?.mediaFields[0]?.supportedInBatch,
			false,
		);
		assert.equal(
			fallbackReport.stages[0]?.mediaFields[0]?.requiresMediaStager,
			true,
		);
		assert.equal(fallbackReport.stages[0]?.issues[0]?.severity, "warning");
		assert.equal(
			fallbackReport.stages[0]?.issues[0]?.code,
			"batch-media-sync-fallback",
		);

		// 1b. Same pipeline with onUnsupportedMedia: "error" -> severity: "error", ready: false
		const strictErrorReport = validatePipelineBatchReadiness(
			base64Pipeline,
			defineAqvenConfig({
				batch: {
					transports: { openrouter: openrouterTransport },
					onUnsupportedMedia: "error",
				},
			}),
		);
		assert.equal(strictErrorReport.ready, false);
		assert.equal(strictErrorReport.stages[0]?.issues[0]?.severity, "error");
		assert.equal(
			strictErrorReport.stages[0]?.issues[0]?.code,
			"batch-unsupported-media",
		);

		// 1c. mediaBase64("image/jpeg") WITH stageMedia configured -> mode: "batch", requiresMediaStager: true, ready: true
		const stagedReport = validatePipelineBatchReadiness(
			base64Pipeline,
			defineAqvenConfig({
				batch: {
					transports: { openrouter: openrouterTransport },
					stageMedia: async (m) => `https://cdn.example.test/${m.sha256}`,
					onUnsupportedMedia: "error",
				},
			}),
		);
		assert.equal(stagedReport.ready, true);
		assert.equal(stagedReport.stages[0]?.mode, "batch");
		assert.equal(
			stagedReport.stages[0]?.mediaFields[0]?.supportedInBatch,
			true,
		);
		assert.equal(
			stagedReport.stages[0]?.mediaFields[0]?.requiresMediaStager,
			true,
		);
		assert.equal(stagedReport.issues.length, 0);

		// 1d. mediaUrl("image/jpeg") WITHOUT stageMedia -> mode: "batch", requiresMediaStager: false, ready: true
		const urlImageProbe = buildSingleInferenceProbe({
			id: "img.url",
			inputSchema: z.object({ photoUrl: mediaUrl("image/jpeg") }).strict(),
		});
		const urlPipeline = definePipeline({
			id: "pipe.img-url",
			version: 1,
			build: ({ chain }) => chain.andProbe(urlImageProbe),
		});
		const urlReport = validatePipelineBatchReadiness(
			urlPipeline,
			defineAqvenConfig({
				batch: {
					transports: { openrouter: openrouterTransport },
					onUnsupportedMedia: "error",
				},
			}),
		);
		assert.equal(urlReport.ready, true);
		assert.equal(urlReport.stages[0]?.mode, "batch");
		assert.equal(
			urlReport.stages[0]?.mediaFields[0]?.requiresMediaStager,
			false,
		);

		// 1e. mediaBase64("video/mp4") WITHOUT videoUrls or stageMedia -> flagged accurately
		const noVideoTransport = makeDummyTransport("no-video", {
			...OPENROUTER_LIKE_CAPABILITIES,
			videoUrls: false,
			inlineVideo: false,
		});
		const videoProbe = buildSingleInferenceProbe({
			id: "vid.base64",
			inputSchema: z.object({ clip: mediaBase64("video/mp4") }).strict(),
		});
		const videoPipeline = definePipeline({
			id: "pipe.vid-base64",
			version: 1,
			build: ({ chain }) => chain.andProbe(videoProbe),
		});

		const videoNoSupportReport = validatePipelineBatchReadiness(
			videoPipeline,
			defineAqvenConfig({
				batch: {
					transports: { "no-video": noVideoTransport },
					onUnsupportedMedia: "error",
				},
			}),
		);
		assert.equal(videoNoSupportReport.ready, false);
		assert.equal(
			videoNoSupportReport.stages[0]?.mode,
			"sync_unsupported_media",
		);
		assert.equal(
			videoNoSupportReport.stages[0]?.mediaFields[0]?.supportedInBatch,
			false,
		);
		assert.equal(
			videoNoSupportReport.stages[0]?.mediaFields[0]?.requiresMediaStager,
			false,
		);

		const videoNeedsStagerReport = validatePipelineBatchReadiness(
			videoPipeline,
			defineAqvenConfig({
				batch: {
					transports: { openrouter: openrouterTransport },
				},
			}),
		);
		assert.equal(
			videoNeedsStagerReport.stages[0]?.mode,
			"sync_unsupported_media",
		);
		assert.equal(
			videoNeedsStagerReport.stages[0]?.mediaFields[0]?.requiresMediaStager,
			true,
		);
	});

	test("Direct provider capabilities (inlineBase64Images: true): mediaBase64 runs in batch without stager", () => {
		const directTransport = makeDummyTransport("direct-vlm", {
			...OPENROUTER_LIKE_CAPABILITIES,
			inlineBase64Images: true,
		});
		const probe = buildSingleInferenceProbe({
			id: "direct.vision",
			inputSchema: z.object({ image: mediaBase64("image/jpeg") }).strict(),
		});
		const pipeline = definePipeline({
			id: "pipe.direct-vision",
			version: 1,
			build: ({ chain }) => chain.andProbe(probe),
		});

		const report = validatePipelineBatchReadiness(
			pipeline,
			defineAqvenConfig({
				batch: {
					transports: { "direct-vlm": directTransport },
					onUnsupportedMedia: "error",
				},
			}),
		);
		assert.equal(report.ready, true);
		assert.equal(report.stages[0]?.mode, "batch");
		assert.equal(report.stages[0]?.mediaFields[0]?.supportedInBatch, true);
		assert.equal(report.stages[0]?.mediaFields[0]?.requiresMediaStager, false);
		assert.equal(report.issues.length, 0);
	});

	test("classifies tool-bearing stages, non-LLM steps, sync_disabled, structuredOutputs=false, and missing config", () => {
		const transport = makeDummyTransport(
			"openrouter",
			OPENROUTER_LIKE_CAPABILITIES,
		);
		const toolProbe = buildSingleInferenceProbe({
			id: "stage.with-tools",
			inputSchema: z.object({ url: z.string() }).strict(),
			tools: () => [{ name: "fetch_page" }],
		});
		const textProbe = buildSingleInferenceProbe({
			id: "stage.batch-text",
			inputSchema: z.object({ text: z.string() }).strict(),
		});

		const pipeline = definePipeline({
			id: "pipe.mixed",
			version: 1,
			build: ({ chain }) =>
				chain
					.andProbe(toolProbe)
					.andProbe(textProbe, {
						adapt: () => ({ text: "adapted" }),
					})
					.andThen({
						id: "final-reduce",
						execute: ({ data }) => data,
					}),
		});

		const readyReport = validatePipelineBatchReadiness(
			pipeline,
			defineAqvenConfig({
				batch: { transports: { openrouter: transport } },
			}),
		);
		assert.equal(readyReport.ready, true);
		assert.equal(readyReport.stages[0]?.stageId, "stage.with-tools");
		assert.equal(readyReport.stages[0]?.mode, "sync_tools");
		assert.equal(readyReport.stages[0]?.hasTools, true);
		assert.equal(readyReport.stages[0]?.issues.length, 0);

		assert.equal(readyReport.stages[1]?.stageId, "stage.batch-text");
		assert.equal(readyReport.stages[1]?.mode, "batch");

		assert.equal(readyReport.stages[2]?.stageId, "final-reduce");
		assert.equal(readyReport.stages[2]?.mode, "non_llm_step");

		// Missing batch config -> batchConfigured: false, ready: false
		const unconfigured = validatePipelineBatchReadiness(pipeline, {});
		assert.equal(unconfigured.batchConfigured, false);
		assert.equal(unconfigured.ready, false);
		assert.equal(unconfigured.stages[0]?.mode, "sync_tools");
		assert.equal(unconfigured.stages[1]?.mode, "sync_no_transport");
		assert.ok(
			unconfigured.issues.some((i) => i.code === "batch-not-configured"),
		);

		// structuredOutputs: false -> batch-structured-outputs-unsupported
		const noStructured = makeDummyTransport("plain-batch", {
			...OPENROUTER_LIKE_CAPABILITIES,
			structuredOutputs: false,
		});
		const noStructuredReport = validatePipelineBatchReadiness(
			pipeline,
			defineAqvenConfig({
				batch: { transports: { "plain-batch": noStructured } },
			}),
		);
		assert.equal(noStructuredReport.ready, false);
		assert.ok(
			noStructuredReport.issues.some(
				(i) => i.code === "batch-structured-outputs-unsupported",
			),
		);
	});

	test("multi-stage hybrid pipeline classification with tools, text stages, multimodal base64+path VLM stage, and non-LLM assembly with and without stageMedia", () => {
		const seedSchema = z.object({ seedUrl: z.string().url() }).strict();
		const summarySchema = z.object({ summary: z.string().min(1) }).strict();
		const imagesInputSchema = z
			.object({
				summary: z.string().min(1),
				inlinePreview: mediaBase64("image/jpeg"),
				localAsset: mediaPath("image/png"),
			})
			.strict();

		const collectProbe = buildSingleInferenceProbe({
			id: "site.collect",
			model: "openrouter/model-search",
			inputSchema: seedSchema,
			tools: [{ type: "provider", id: "openrouter.web_search" }],
		});
		const sectionExtractProbe = buildSingleInferenceProbe({
			id: "section.extract",
			model: "openrouter/model-fast",
			inputSchema: summarySchema,
		});
		const sectionPrepareProbe = buildSingleInferenceProbe({
			id: "section.prepare",
			model: "openrouter/model-fast",
			inputSchema: summarySchema,
		});
		const sectionImagesProbe = buildSingleInferenceProbe({
			id: "section.images",
			model: "openrouter/model-vision",
			inputSchema: imagesInputSchema,
		});
		const offerExtractProbe = buildSingleInferenceProbe({
			id: "offer.extract",
			model: "openrouter/model-fast",
			inputSchema: summarySchema,
		});

		const hybridPipeline = definePipeline({
			id: "catalog.profile",
			version: 1,
			input: seedSchema,
			prepareItems: async () => [],
			build: ({ chain }) =>
				chain
					.andProbe(collectProbe)
					.andProbe(sectionExtractProbe)
					.andProbe(sectionPrepareProbe)
					.andProbe(sectionImagesProbe, {
						adapt: (ctx) => ({
							summary: ctx.data.summary,
							inlinePreview: "aGVsbG8=",
							localAsset: "/tmp/asset.png",
						}),
					})
					.andProbe(offerExtractProbe)
					.andThen({
						id: "assemble-profile",
						execute: ({ data }) => ({ profileSummary: data.summary }),
					}),
		});

		const openrouterTransport = makeDummyTransport(
			"openrouter",
			OPENROUTER_LIKE_CAPABILITIES,
		);

		// 1. Without stageMedia
		const reportWithoutStager = validatePipelineBatchReadiness(
			hybridPipeline,
			defineAqvenConfig({
				batch: {
					transports: { openrouter: openrouterTransport },
				},
			}),
		);

		assert.equal(reportWithoutStager.ready, true);
		const modesWithoutStager = Object.fromEntries(
			reportWithoutStager.stages.map((s) => [s.stageId, s.mode]),
		);
		assert.deepEqual(modesWithoutStager, {
			"site.collect": "sync_tools",
			"section.extract": "batch",
			"section.prepare": "batch",
			"section.images": "sync_unsupported_media",
			"offer.extract": "batch",
			"assemble-profile": "non_llm_step",
		});

		const imagesWithoutStager = reportWithoutStager.stages.find(
			(s) => s.stageId === "section.images",
		);
		assert.ok(imagesWithoutStager);
		assert.ok(imagesWithoutStager.mediaFields.length >= 2);
		assert.ok(
			imagesWithoutStager.mediaFields.some((f) => f.source === "base64"),
		);
		assert.ok(imagesWithoutStager.mediaFields.some((f) => f.source === "path"));
		assert.ok(
			imagesWithoutStager.issues.some(
				(i) => i.code === "batch-media-sync-fallback",
			),
		);

		// 2. With stageMedia configured
		const reportWithStager = validatePipelineBatchReadiness(
			hybridPipeline,
			defineAqvenConfig({
				batch: {
					transports: { openrouter: openrouterTransport },
					stageMedia: async (media) =>
						`https://staged.example.test/${media.sha256}`,
					onUnsupportedMedia: "error",
				},
			}),
		);

		assert.equal(reportWithStager.ready, true);
		assert.equal(reportWithStager.issues.length, 0);
		const modesWithStager = Object.fromEntries(
			reportWithStager.stages.map((s) => [s.stageId, s.mode]),
		);
		assert.deepEqual(modesWithStager, {
			"site.collect": "sync_tools",
			"section.extract": "batch",
			"section.prepare": "batch",
			"section.images": "batch",
			"offer.extract": "batch",
			"assemble-profile": "non_llm_step",
		});

		const imagesWithStager = reportWithStager.stages.find(
			(s) => s.stageId === "section.images",
		);
		assert.ok(imagesWithStager);
		assert.ok(
			imagesWithStager.mediaFields.every(
				(f) => f.supportedInBatch && f.requiresMediaStager,
			),
		);
	});
});

describe("selfTestPipelineBatch ($0 mock batch execution)", () => {
	test("simulates 2-poll async lifecycle in createSelftestMockBatchTransport", async () => {
		const { transport, stats } = createSelftestMockBatchTransport({
			id: "mock-async",
			pollsBeforeComplete: 2,
		});

		const submitted = await transport.submitBatch({
			batchJobId: "job-1",
			pipelineRunId: "pr-1",
			stageId: "stage-1",
			endpoint: "/v1/chat/completions",
			modelId: "provider/model",
			requests: [
				{
					customId: "req-1",
					body: {
						messages: [{ role: "user", content: "hello" }],
						response_format: {
							type: "json_schema",
							json_schema: {
								name: "out",
								schema: {
									type: "object",
									properties: { label: { type: "string", enum: ["alpha"] } },
									required: ["label"],
								},
							},
						},
					},
				},
			],
		});
		assert.equal(submitted.status, "validating");

		const poll1 = await transport.getBatchStatus(submitted.externalBatchId);
		assert.equal(poll1.status, "in_progress");

		const poll2 = await transport.getBatchStatus(submitted.externalBatchId);
		assert.equal(poll2.status, "completed");

		const results = await transport.getBatchResults(submitted.externalBatchId);
		assert.equal(results.length, 1);
		assert.equal(results[0]?.ok, true);
		assert.deepEqual(JSON.parse(results[0]?.text ?? "{}"), { label: "alpha" });
		assert.equal(stats.submissions, 1);
		assert.equal(stats.polls, 2);
		assert.equal(stats.resultsFetched, 1);
	});

	test("executes multimodal pipeline end-to-end at $0 and fails fast on strict unsupported media pre-flight", async () => {
		const inputSchema = z
			.object({
				photo: mediaBase64("image/jpeg"),
			})
			.strict();

		const stageOne = buildSingleInferenceProbe({
			id: "vision.stage",
			inputSchema,
		});
		const stageTwo = buildSingleInferenceProbe({
			id: "summary.stage",
			inputSchema: z.object({ summary: z.string().min(1) }).strict(),
		});

		const multimodalPipeline = definePipeline({
			id: "test.multimodal-batch",
			version: 1,
			input: inputSchema,
			prepareItems: async () => [
				{
					key: "item-1",
					label: "Item 1",
					input: { photo: "aGVsbG8=" },
				},
			],
			build: ({ chain }) =>
				chain
					.andProbe(stageOne)
					.andProbe(stageTwo)
					.andThen({
						id: "wrap",
						execute: ({ data }) => ({ finalSummary: data.summary }),
					}),
		});

		const openrouterTransport = makeDummyTransport(
			"openrouter",
			OPENROUTER_LIKE_CAPABILITIES,
		);

		// Strict pre-flight rejection without stageMedia: 0 runtime tokens or DB runs
		const failedPreflight = await selfTestPipelineBatch(multimodalPipeline, {
			datasetRef: "memory:test",
			config: defineAqvenConfig({
				batch: {
					transports: { openrouter: openrouterTransport },
					onUnsupportedMedia: "error",
				},
			}),
		});
		assert.equal(failedPreflight.passed, false);
		assert.equal(failedPreflight.readiness.ready, false);
		assert.equal(failedPreflight.pipelineRunId, "");
		assert.ok(
			failedPreflight.issues.some((msg) =>
				msg.includes("batch-unsupported-media"),
			),
		);

		// Passing $0 end-to-end selftest with stageMedia configured
		const passedSelftest = await selfTestPipelineBatch(multimodalPipeline, {
			datasetRef: "memory:test",
			config: defineAqvenConfig({
				batch: {
					transports: { openrouter: openrouterTransport },
					stageMedia: async (m) => `https://cdn.example.test/${m.sha256}`,
					onUnsupportedMedia: "error",
				},
			}),
		});
		assert.equal(
			passedSelftest.passed,
			true,
			`Expected selftest to pass, got issues: ${passedSelftest.issues.join("; ")}`,
		);
		assert.equal(passedSelftest.status, "done");
		assert.equal(passedSelftest.readiness.ready, true);
		assert.equal(passedSelftest.items.length, 1);
		assert.equal(passedSelftest.items[0]?.status, "done");
	});

	test("deterministically forbids mediaBase64 in workflow/stage output schemas and minBatchSize < 2", async () => {
		const bloatedOutputSchema = z
			.object({
				images: z.array(
					z
						.object({
							id: z.string(),
							raw: mediaBase64("image/jpeg"),
						})
						.strict(),
				),
			})
			.strict();
		const bloatedOutputProbe = defineProbe({
			id: "test.bloated-output",
			version: 1,
			workflow: defineWorkflow({
				id: "test.bloated-output",
				input: z.object({ url: z.string().url() }).strict(),
				result: bloatedOutputSchema,
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "noop",
						execute: () => ({ images: [] }),
					}),
			}),
		});

		const probeVal = await validateProbeDefinition(bloatedOutputProbe);
		assert.ok(
			probeVal.issues.some((i) => i.code === "output-inline-media-forbidden"),
			`Expected output-inline-media-forbidden, got: ${JSON.stringify(probeVal.issues)}`,
		);

		const bloatedPipeline = definePipeline({
			id: "test.bloated-pipeline",
			version: 1,
			input: z.object({ url: z.string().url() }).strict(),
			build: ({ chain }) => chain.andProbe(bloatedOutputProbe),
		});
		const pipeVal = validatePipelineDefinition(bloatedPipeline);
		assert.equal(pipeVal.valid, false);
		assert.ok(
			pipeVal.diagnostics.some(
				(d) => d.code === "PIPELINE_STAGE_OUTPUT_INLINE_MEDIA_FORBIDDEN",
			),
		);

		const openrouterTransport = makeDummyTransport(
			"openrouter",
			OPENROUTER_LIKE_CAPABILITIES,
		);
		const invalidMinBatch = validatePipelineBatchReadiness(
			bloatedPipeline,
			defineAqvenConfig({
				batch: {
					transports: { openrouter: openrouterTransport },
					minBatchSize: 1,
				},
			}),
		);
		assert.equal(invalidMinBatch.ready, false);
		assert.ok(
			invalidMinBatch.issues.some(
				(i) => i.code === "batch-invalid-min-batch-size",
			),
		);
	});
});
