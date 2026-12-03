import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolvePolicy, withScope } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import type { AgentHooks } from "@voltagent/core";
import {
	type MediaBlobRef,
	createFsMediaBlobWriter,
	extensionForMediaType,
	isMediaBlobRef,
} from "./blobs";
import { createJournalHooks } from "./hooks";
import { Journal } from "./journal";

const PNG_HEADER = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function makePngBytes(size = 5000): Uint8Array {
	const out = new Uint8Array(size);
	out.set(PNG_HEADER, 0);
	for (let i = PNG_HEADER.length; i < size; i += 1) {
		out[i] = i & 0xff;
	}
	return out;
}

test("createFsMediaBlobWriter stores content-addressed <sha256[0..1]>/<sha256>.<ext> atomically and deduplicates", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "journal-blobs-"));
	try {
		const writer = createFsMediaBlobWriter(dir);
		const bytes = makePngBytes(1024);
		const expectedSha = createHash("sha256").update(bytes).digest("hex");

		// Concurrent writes of identical bytes must not race on tmp/rename
		const [ref1, ref2, ref3] = await Promise.all([
			writer(bytes, "image/png"),
			writer(bytes, "image/png"),
			writer(bytes, "image/png"),
		]);

		assert.deepEqual(ref1, ref2);
		assert.deepEqual(ref2, ref3);
		assert.equal(ref1.__media.sha256, expectedSha);
		assert.equal(ref1.__media.mediaType, "image/png");
		assert.equal(ref1.__media.sizeBytes, 1024);
		assert.equal(ref1.__media.href, `/api/media/blob/${expectedSha}.png`);

		const expectedPath = path.join(
			dir,
			expectedSha.slice(0, 2),
			`${expectedSha}.png`,
		);
		const onDisk = new Uint8Array(readFileSync(expectedPath));
		assert.deepEqual(onDisk, bytes);

		assert.equal(extensionForMediaType("video/mp4"), "mp4");
		assert.equal(extensionForMediaType("application/pdf"), "pdf");
		assert.equal(
			extensionForMediaType("application/octet-stream", "clip.wav"),
			"wav",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Journal offloads ImagePart, FilePart, >4KB data URIs, and Uint8Array on clones without mutating caller objects", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "journal-media-run-"));
	const blobsDir = path.join(dir, "blobs");
	const client = await createPlatformDb(`file:${path.join(dir, "journal.db")}`);
	try {
		const journal = new Journal(client, { blobsDir });
		await journal.registerDefinition({
			hash: "h-media",
			kind: "probe",
			id: "probe-media",
			version: "1",
			content: {},
		});

		const rawImageBytes = makePngBytes(600);
		const rawPdfBuf = Buffer.from(
			`%PDF-1.4\n${"a".repeat(4200)}`,
			"utf8",
		).buffer;
		const bigDataUri = `data:image/jpeg;base64,${Buffer.alloc(3600, 0x42).toString("base64")}`;
		const smallDataUri = `data:image/png;base64,${Buffer.from("tiny").toString("base64")}`;
		const rawBase64 = Buffer.from(makePngBytes(3600)).toString("base64");
		assert.ok(bigDataUri.length > 4096);
		assert.ok(smallDataUri.length <= 4096);
		assert.ok(rawBase64.length > 4096);

		// Freeze live objects to prove zero in-place mutation!
		const liveInput = Object.freeze({
			title: "Multimodal batch",
			bigInline: bigDataUri,
			smallInline: smallDataUri,
			binaryChunk: rawImageBytes,
		});

		const runId = await journal.startRun({
			probeHash: "h-media",
			probeId: "probe-media",
			kind: "smoke",
			datasetRef: "media.json",
			input: liveInput,
			resolvedPolicy: resolvePolicy({}),
		});

		// Caller's live input is untouched
		assert.equal(liveInput.bigInline, bigDataUri);
		assert.equal(liveInput.binaryChunk, rawImageBytes);

		const runInputRow = await client.execute({
			sql: "SELECT input_json FROM run_inputs WHERE run_id = ?",
			args: [runId],
		});
		const storedInput = JSON.parse(String(runInputRow.rows[0]?.input_json)) as {
			title: string;
			bigInline: MediaBlobRef;
			smallInline: string;
			binaryChunk: MediaBlobRef;
		};
		assert.equal(storedInput.title, "Multimodal batch");
		assert.equal(storedInput.smallInline, smallDataUri);
		assert.equal(isMediaBlobRef(storedInput.bigInline), true);
		assert.equal(storedInput.bigInline.__media.mediaType, "image/jpeg");
		assert.equal(isMediaBlobRef(storedInput.binaryChunk), true);
		assert.equal(storedInput.binaryChunk.__media.mediaType, "image/png");

		// Step IO offload
		const liveStepIn = Object.freeze({ frame: rawImageBytes });
		const liveStepOut = Object.freeze({ encoded: bigDataUri });
		const stepRowId = await journal.startStep({
			runId,
			stepId: "vision-step",
			stepType: "func",
			input: liveStepIn,
		});
		await journal.finishStep(stepRowId, "success", { output: liveStepOut });

		const stepRow = (
			await client.execute({
				sql: "SELECT input_json, output_json FROM steps WHERE step_row_id = ?",
				args: [stepRowId],
			})
		).rows[0];
		const parsedStepIn = JSON.parse(String(stepRow?.input_json)) as {
			frame: MediaBlobRef;
		};
		const parsedStepOut = JSON.parse(String(stepRow?.output_json)) as {
			encoded: MediaBlobRef;
		};
		assert.equal(isMediaBlobRef(parsedStepIn.frame), true);
		assert.equal(isMediaBlobRef(parsedStepOut.encoded), true);

		// ModelMessage[] offload via createJournalHooks (ImagePart + FilePart)
		const imgPart1 = Object.freeze({
			type: "image" as const,
			image: rawImageBytes,
			mediaType: "image/png",
		});
		const imgPart2 = Object.freeze({
			type: "image" as const,
			image: smallDataUri,
			mediaType: "image/png",
		});
		const imgPart3 = Object.freeze({
			type: "image" as const,
			image: rawBase64,
			mediaType: "image/png",
		});
		const filePart = Object.freeze({
			type: "file" as const,
			data: rawPdfBuf,
			mediaType: "application/pdf",
			filename: "brochure.pdf",
		});
		const liveMessages = Object.freeze([
			Object.freeze({
				role: "user",
				content: Object.freeze([
					Object.freeze({ type: "text", text: "Inspect attachments" }),
					imgPart1,
					imgPart2,
					imgPart3,
					filePart,
				]),
			}),
		]);

		const hooks = createJournalHooks(journal, {
			agentName: "vision-agent",
			modelRequested: "mock/vision",
		});
		await withScope(
			{
				runId,
				policy: resolvePolicy({}),
				journal,
				stepRowId,
				stage: "vision-step",
			},
			async () => {
				await hooks.onPrepareModelMessages?.({
					modelMessages: liveMessages,
					context: { operationId: "op-vision" },
				} as unknown as Parameters<
					NonNullable<AgentHooks["onPrepareModelMessages"]>
				>[0]);
			},
		);

		// Live modelMessages remain untouched for the provider request
		assert.equal(imgPart1.image, rawImageBytes);
		assert.equal(filePart.data, rawPdfBuf);

		const attemptRow = (
			await client.execute({
				sql: "SELECT prompt, model_messages FROM attempts WHERE run_id = ?",
				args: [runId],
			})
		).rows[0];
		assert.equal(attemptRow?.prompt, "Inspect attachments");
		const storedMessages = JSON.parse(String(attemptRow?.model_messages)) as [
			{
				role: string;
				content: [
					{ type: "text"; text: string },
					{ type: "image"; image: MediaBlobRef },
					{ type: "image"; image: MediaBlobRef },
					{ type: "image"; image: MediaBlobRef },
					{ type: "file"; data: MediaBlobRef; filename: string },
				];
			},
		];
		const parts = storedMessages[0].content;
		assert.equal(isMediaBlobRef(parts[1].image), true);
		assert.equal(parts[1].image.__media.mediaType, "image/png");
		assert.equal(isMediaBlobRef(parts[2].image), true);
		assert.equal(parts[2].image.__media.sizeBytes, 4);
		assert.equal(isMediaBlobRef(parts[3].image), true);
		assert.equal(parts[3].image.__media.sizeBytes, 3600);
		assert.equal(isMediaBlobRef(parts[4].data), true);
		assert.equal(parts[4].data.__media.mediaType, "application/pdf");
		assert.equal(parts[4].data.__media.filename, "brochure.pdf");
		assert.ok(parts[4].data.__media.href.endsWith(".pdf"));
	} finally {
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
