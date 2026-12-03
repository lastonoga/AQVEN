import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { extractContentDescriptor } from "@aqven/shared";
import {
	Agent,
	AgentRegistry,
	InMemoryObservabilityAdapter,
	createVoltAgentObservability,
} from "@voltagent/core";
import { z } from "zod";
import {
	CONTENT_META_KEY,
	allowedField,
	buildInterleavedMediaMessages,
	contentText,
	defineInference,
	mediaBase64,
	mediaPath,
	mediaUrl,
	promptedEnum,
	sanitizeProviderJsonSchema,
	withContent,
} from "./index";

AgentRegistry.getInstance().setGlobalObservability(
	createVoltAgentObservability({
		storage: new InMemoryObservabilityAdapter({ cleanupIntervalMs: 0 }),
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never),
);

describe("multimodal Zod v4 content primitives & provider schema sanitizer", () => {
	test("mediaUrl, mediaPath, mediaBase64, contentText, and withContent emit JSON Schema 2020-12 descriptors", () => {
		const kindEnum = promptedEnum("clipKind", [
			{ value: "intro", description: "Opening clip" },
			{ value: "main", description: "Main segment" },
		]);
		const schema = z
			.object({
				thumbUrl: mediaUrl("image/webp", { description: "Thumbnail URL" }),
				videoClip: mediaPath("video/mp4", { timeRange: true }),
				inlineAudio: mediaBase64("audio/wav"),
				notes: contentText("markdown"),
				patch: contentText("code", {
					language: "typescript",
					allowEmpty: true,
				}),
				selectedImageId: withContent(allowedField("imageId"), {
					mediaType: "image/jpeg",
					source: "path",
				}),
				pdfSegment: withContent(
					z
						.object({
							file: z.string(),
							pageNo: z.number().int().min(1),
						})
						.strict(),
					{
						mediaType: "application/pdf",
						fields: { src: "file", page: "pageNo" },
					},
				),
				kind: kindEnum.schema,
			})
			.strict();

		const jsonSchema = z.toJSONSchema(schema) as {
			properties: Record<string, Record<string, unknown>>;
		};

		assert.deepEqual(extractContentDescriptor(jsonSchema.properties.thumbUrl), {
			kind: "image",
			mediaType: "image/webp",
			source: "uri",
		});
		assert.deepEqual(
			extractContentDescriptor(jsonSchema.properties.videoClip),
			{
				kind: "video",
				mediaType: "video/mp4",
				source: "path",
				timeFragment: true,
			},
		);
		assert.deepEqual(
			extractContentDescriptor(jsonSchema.properties.inlineAudio),
			{
				kind: "audio",
				mediaType: "audio/wav",
				source: "base64",
			},
		);
		assert.deepEqual(extractContentDescriptor(jsonSchema.properties.notes), {
			kind: "markdown",
			mediaType: "text/markdown",
			source: "inline",
		});
		assert.deepEqual(extractContentDescriptor(jsonSchema.properties.patch), {
			kind: "code",
			mediaType: "text/code",
			source: "inline",
			language: "typescript",
		});
		assert.deepEqual(
			extractContentDescriptor(jsonSchema.properties.selectedImageId),
			{
				kind: "image",
				mediaType: "image/jpeg",
				source: "path",
			},
		);
		assert.equal(
			jsonSchema.properties.selectedImageId?.["x-allowed-set"],
			"imageId",
		);
		assert.deepEqual(
			extractContentDescriptor(jsonSchema.properties.pdfSegment),
			{
				kind: "pdf",
				mediaType: "application/pdf",
				source: "object",
				fields: { src: "file", page: "pageNo" },
			},
		);
		assert.equal(CONTENT_META_KEY, "x-content");

		// Runtime validation: non-blank enforced by default, allowEmpty honored when set:
		assert.throws(() => mediaUrl("image/png").parse("   "));
		assert.equal(
			mediaUrl("image/png").parse("/api/media/blob/abc.png"),
			"/api/media/blob/abc.png",
		);
		assert.equal(
			contentText("code", { language: "ts", allowEmpty: true }).parse(""),
			"",
		);
	});

	test("sanitizeProviderJsonSchema strips UI annotations while preserving user-named properties and real/mock execution", async () => {
		const statusEnum = promptedEnum("status", [
			{ value: "keep", description: "Keep item" },
			{ value: "drop", description: "Drop item" },
		]);
		const outputSchema = z
			.object({
				imageId: withContent(allowedField("imageId"), {
					mediaType: "image/jpeg",
					source: "path",
				}),
				previewUrl: mediaUrl("image/png"),
				rawThumb: mediaBase64("image/webp"),
				// User-defined property literally named `format` must NOT be deleted!
				format: z.string(),
				status: statusEnum.schema,
				score: z.number().min(0),
			})
			.strict();

		const providerCalls: Array<{ responseFormat?: unknown }> = [];
		const mockLanguageModel = {
			specificationVersion: "v3" as const,
			provider: "mock",
			modelId: "mock/strict-v1",
			async doGenerate(call: {
				responseFormat?: { type?: string; schema?: unknown };
			}) {
				providerCalls.push(call);
				const text = JSON.stringify({
					imageId: "img-1",
					previewUrl: "https://example.com/1.png",
					rawThumb: "AQID",
					format: "landscape",
					status: "keep",
					score: providerCalls.length === 1 ? -5 : 0.95,
				});
				return {
					content: [{ type: "text" as const, text }],
					finishReason: { unified: "stop" as const, raw: "stop" },
					usage: {
						inputTokens: {
							total: 10,
							noCache: 10,
							cacheRead: undefined,
							cacheWrite: undefined,
						},
						outputTokens: { total: 5, text: 5, reasoning: undefined },
					},
					warnings: [],
					response: {
						id: "mock-1",
						timestamp: new Date(0),
						modelId: "mock/strict-v1",
					},
				};
			},
			async doStream(): Promise<never> {
				throw new Error("no stream");
			},
		};

		const agent = new Agent({
			name: "strict-vision",
			instructions: "Test strict schema.",
			model: mockLanguageModel as never,
		});

		const inference = defineInference({
			agent,
			prompt: () => "Inspect image",
			allowedSets: {
				imageId: () => ["img-1", "img-2"],
			},
			output: outputSchema,
			repair: { maxRounds: 1 },
		});

		const res = await inference.run({});
		assert.equal(res.score, 0.95);
		assert.equal(
			providerCalls.length,
			2,
			"first call failed score>=0 and repaired",
		);

		const sentSchemaJson = JSON.stringify(
			(providerCalls[0]?.responseFormat as { schema?: unknown })?.schema,
		);
		assert.equal(sentSchemaJson.includes("contentMediaType"), false);
		assert.equal(sentSchemaJson.includes("contentEncoding"), false);
		assert.equal(sentSchemaJson.includes("x-content"), false);
		assert.equal(sentSchemaJson.includes("x-prompted-enum"), false);
		assert.equal(sentSchemaJson.includes("x-allowed-set"), false);
		assert.equal(sentSchemaJson.includes("uri-reference"), false);
		// User property `format` inside `properties` remains intact:
		const sentSchema = (
			providerCalls[0]?.responseFormat as {
				schema?: { properties?: Record<string, unknown> };
			}
		)?.schema;
		assert.ok(sentSchema?.properties && "format" in sentSchema.properties);

		// Direct unit test of sanitizeProviderJsonSchema on standard non-UI formats:
		const withDateTime = sanitizeProviderJsonSchema({
			type: "object",
			properties: {
				createdAt: { type: "string", format: "date-time" },
				clip: {
					type: "string",
					format: "uri-reference",
					contentMediaType: "video/mp4",
					"x-content": { source: "path" },
				},
			},
		}) as { properties: Record<string, Record<string, unknown>> };
		assert.equal(withDateTime.properties.createdAt?.format, "date-time");
		assert.equal(withDateTime.properties.clip?.format, undefined);
		assert.equal(withDateTime.properties.clip?.contentMediaType, undefined);
	});

	test("buildInterleavedMediaMessages builds typed ImagePart and FilePart messages", () => {
		const messages = buildInterleavedMediaMessages(
			"Classify attachments:",
			[
				{ id: "img-1", mime: "image/jpeg", b64: "AAA" },
				{
					id: "doc-1",
					mime: "application/pdf",
					b64: "BBB",
					name: "brochure.pdf",
				},
			],
			{
				label: (item) => `Attachment ${item.id}:`,
				data: (item) => item.b64,
				mediaType: (item) => item.mime,
				filename: (item) => item.name,
				epilogue: "End of attachments.",
			},
		);

		assert.equal(messages.length, 1);
		assert.equal(messages[0]?.role, "user");
		assert.deepEqual(messages[0]?.content, [
			{ type: "text", text: "Classify attachments:" },
			{ type: "text", text: "Attachment img-1:" },
			{ type: "image", image: "AAA", mediaType: "image/jpeg" },
			{ type: "text", text: "Attachment doc-1:" },
			{
				type: "file",
				data: "BBB",
				mediaType: "application/pdf",
				filename: "brochure.pdf",
			},
			{ type: "text", text: "End of attachments." },
		]);
	});
});
