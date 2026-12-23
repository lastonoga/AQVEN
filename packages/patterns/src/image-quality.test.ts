import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
	DEFERRED_LOCAL_FILE_URLS_SYMBOL,
	PatternConfigError,
	agentSupportsDeferredLocalFileUrls,
	assessImageQuality,
	assessImageQualityFromGrayscale,
	buildInterleavedMediaMessages,
	classifyImageOrientation,
	computeVisibleAspectDimensions,
	hydrateDeferredLocalFileUrlsInPrompt,
	readImageHeaderDimensions,
	resolveLocalMediaPartsInMessages,
} from "./index";

describe("image-quality NR-IQA & deferred local media loading", () => {
	test("readImageHeaderDimensions parses PNG, GIF, and JPEG headers without external dependencies", () => {
		// Minimal PNG header (1280 x 800)
		const png = Buffer.alloc(24);
		png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
		png.writeUInt32BE(1280, 16);
		png.writeUInt32BE(800, 20);
		assert.deepEqual(readImageHeaderDimensions(png), {
			width: 1280,
			height: 800,
		});

		// Minimal GIF header (640 x 480)
		const gif = Buffer.alloc(10);
		gif.write("GIF89a", 0, "ascii");
		gif.writeUInt16LE(640, 6);
		gif.writeUInt16LE(480, 8);
		assert.deepEqual(readImageHeaderDimensions(gif), {
			width: 640,
			height: 480,
		});

		// Minimal JPEG SOF0 header (1920 x 1080)
		const jpeg = Buffer.from([
			0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x04, 0x38, 0x07, 0x80, 0x01,
		]);
		assert.deepEqual(readImageHeaderDimensions(jpeg), {
			width: 1920,
			height: 1080,
		});
	});

	test("computeVisibleAspectDimensions and classifyImageOrientation handle 16:10 crops accurately", () => {
		assert.deepEqual(computeVisibleAspectDimensions(1600, 1200, 1.6), {
			width: 1600,
			height: 1000,
		});
		assert.deepEqual(computeVisibleAspectDimensions(1877, 838, 1.6), {
			width: 1341,
			height: 838,
		});
		assert.equal(classifyImageOrientation(1600, 1000), "landscape");
		assert.equal(classifyImageOrientation(1000, 1000), "square");
		assert.equal(classifyImageOrientation(800, 1200), "portrait");
		assert.throws(
			() => computeVisibleAspectDimensions(800, 600, 0),
			PatternConfigError,
		);
	});

	test("assessImageQualityFromGrayscale separates sharp full_bleed edges from upscaled blur and 8x8 DCT blockiness", () => {
		const w = 160;
		const h = 100;

		// 1. Crisp native step edges on smooth interior walls -> high acutance, full_bleed
		const crisp = new Uint8Array(w * h).fill(210);
		for (let y = 12; y < 88; y += 1) {
			for (let x = 20; x < 140; x += 1) {
				if ((Math.floor(x / 11) + Math.floor(y / 11)) % 2 === 0) {
					crisp[y * w + x] = 40;
				}
			}
		}
		const crispReport = assessImageQualityFromGrayscale(
			crisp,
			w,
			h,
			{ width: 1280, height: 800 },
			{ isNativeScale: true },
		);
		assert.equal(crispReport.technicalGrade, "full_bleed");
		assert(crispReport.acutance >= 0.9);
		assert(crispReport.patchSharpnessP95 >= 200);
		assert(crispReport.technicalScore >= 75);

		// 2. Smooth 6-pass box-blurred ramp simulating upscaled low-res thumbnail -> low acutance -> thumb_only
		let soft = Float64Array.from(crisp);
		for (let pass = 0; pass < 6; pass += 1) {
			const next = Float64Array.from(soft);
			for (let y = 1; y < h - 1; y += 1) {
				for (let x = 1; x < w - 1; x += 1) {
					next[y * w + x] =
						((soft[y * w + x] ?? 0) * 4 +
							(soft[y * w + x - 1] ?? 0) +
							(soft[y * w + x + 1] ?? 0) +
							(soft[(y - 1) * w + x] ?? 0) +
							(soft[(y + 1) * w + x] ?? 0)) /
						8;
				}
			}
			soft = next;
		}
		const softBytes = Uint8Array.from(soft, (v) => Math.round(v));
		const softReport = assessImageQualityFromGrayscale(
			softBytes,
			w,
			h,
			{ width: 1280, height: 800 },
			{ isNativeScale: true },
		);
		assert(softReport.acutance < crispReport.acutance);
		assert.notEqual(softReport.technicalGrade, "full_bleed");

		// 3. Severe 8x8 flat quantized macroblocks -> degraded due to high blockiness
		const blocky = new Uint8Array(w * h);
		for (let y = 0; y < h; y += 1) {
			for (let x = 0; x < w; x += 1) {
				const bx = Math.floor(x / 8);
				const by = Math.floor(y / 8);
				const base = ((bx * 37 + by * 73) % 180) + 30;
				blocky[y * w + x] = base + ((x + y) % 2);
			}
		}
		const blockyReport = assessImageQualityFromGrayscale(
			blocky,
			w,
			h,
			{ width: 1280, height: 800 },
			{ isNativeScale: true },
		);
		assert(blockyReport.blockiness > 2.0);
		assert.equal(blockyReport.technicalGrade, "degraded");
	});

	test("deferFileReads keeps local media as lightweight file:// URLs until hydrateDeferredLocalFileUrlsInPrompt", async () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aqven-media-defer-"));
		try {
			const imgPath = path.join(tmpDir, "sample.png");
			const png = Buffer.alloc(32);
			png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
			png.writeUInt32BE(800, 16);
			png.writeUInt32BE(600, 20);
			writeFileSync(imgPath, png);

			const fallbackReport = await assessImageQuality(png, {
				sharpSearchRoots: [tmpDir],
			});
			assert.equal(fallbackReport.width, 800);
			assert.equal(fallbackReport.height, 600);

			const fakeAgent = { [DEFERRED_LOCAL_FILE_URLS_SYMBOL]: true };
			assert.equal(agentSupportsDeferredLocalFileUrls(fakeAgent), true);

			const rawMessages = buildInterleavedMediaMessages(
				"Inspect asset",
				[{ path: imgPath }],
				{
					src: (item) => item.path,
					mediaType: () => "image/png",
				},
			);
			const deferred = await resolveLocalMediaPartsInMessages(rawMessages, {
				deferFileReads: true,
			});
			assert(deferred);
			const userContent = (
				deferred[0] as { content: Array<Record<string, unknown>> }
			).content;
			const imagePart = userContent.find((p) => p.type === "image");
			assert(imagePart);
			assert(imagePart.image instanceof URL);
			assert.equal((imagePart.image as URL).protocol, "file:");

			// Now simulate LlmQueue slot hydration on a cloned AI SDK prompt
			const lmPrompt = [
				{
					role: "user",
					content: [
						{
							type: "file",
							data: imagePart.image,
							mediaType: "image/png",
						},
					],
				},
			];
			const hydrated = (await hydrateDeferredLocalFileUrlsInPrompt(
				lmPrompt,
			)) as Array<{ content: Array<{ data: unknown }> }>;
			const hydratedBytes = hydrated[0]?.content[0]?.data;
			assert(hydratedBytes instanceof Uint8Array);
			assert.equal(hydratedBytes.byteLength, png.byteLength);
			// Original prompt still holds the lightweight URL handle, not the byte buffer
			assert(lmPrompt[0]?.content[0]?.data instanceof URL);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
