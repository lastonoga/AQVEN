import assert from "node:assert/strict";
import { test } from "node:test";
import { LlmMessageTrace } from "@/features/run/llm-message-trace";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	MediaValue,
	buildMediaFragmentHash,
	containsMediaBlobRef,
	extractTabularMediaPreview,
	hasSchemaMedia,
	parseMediaFragments,
	resolveMediaSource,
} from "./content-renderer";

Object.assign(globalThis, { React });

test("parseMediaFragments and buildMediaFragmentHash handle #t=start,end and #page=N", () => {
	assert.deepEqual(parseMediaFragments("clips/demo.mp4#t=12.5,24"), {
		cleanPath: "clips/demo.mp4",
		hash: "#t=12.5,24",
		startSec: 12.5,
		endSec: 24,
	});
	assert.deepEqual(parseMediaFragments("docs/manual.pdf#page=7"), {
		cleanPath: "docs/manual.pdf",
		hash: "#page=7",
		page: 7,
	});
	assert.equal(
		buildMediaFragmentHash({ startSec: 3, endSec: 9.5 }),
		"#t=3,9.5",
	);
	assert.equal(buildMediaFragmentHash({ page: 4 }), "#page=4");
});

test("resolveMediaSource resolves MediaBlobRef, workspace paths, URLs, base64, and descriptor.fields", () => {
	// 1. MediaBlobRef
	const blobResolved = resolveMediaSource({
		__media: {
			sha256: "abcdef0123456789",
			mediaType: "image/webp",
			sizeBytes: 18432,
			href: "/api/media/blob/abcdef0123456789.webp",
			filename: "room-01.webp",
		},
	});
	assert.equal(blobResolved?.kind, "image");
	assert.equal(blobResolved?.href, "/api/media/blob/abcdef0123456789.webp");
	assert.equal(blobResolved?.label, "room-01.webp");
	assert.equal(blobResolved?.sizeBytes, 18432);

	// 2. Workspace-relative path with #t=start,end preserves fragment outside query param
	const videoResolved = resolveMediaSource("clips/session-01.mp4#t=12.5,24", {
		descriptor: {
			kind: "video",
			mediaType: "video/mp4",
			source: "path",
			timeFragment: true,
		},
		baseRef: "datasets/interviews.json",
		apiBase: "",
	});
	assert.equal(videoResolved?.kind, "video");
	assert.equal(
		videoResolved?.href,
		"/api/media/file?path=clips%2Fsession-01.mp4&base=datasets%2Finterviews.json#t=12.5,24",
	);
	assert.equal(videoResolved?.startSec, 12.5);
	assert.equal(videoResolved?.endSec, 24);

	// 3. descriptor.fields object with PDF page
	const pdfObj = resolveMediaSource(
		{ docPath: "contracts/invoice.pdf", pageNum: 3, title: "Invoice #42" },
		{
			descriptor: {
				kind: "pdf",
				mediaType: "application/pdf",
				source: "object",
				fields: { src: "docPath", page: "pageNum", label: "title" },
			},
			baseRef: "datasets/invoices.json",
			apiBase: "",
		},
	);
	assert.equal(pdfObj?.kind, "pdf");
	assert.equal(pdfObj?.page, 3);
	assert.equal(pdfObj?.label, "Invoice #42");
	assert.ok(pdfObj?.href?.endsWith("#page=3"));

	// 4. Inline base64
	const b64 = resolveMediaSource(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
		{
			descriptor: { kind: "image", mediaType: "image/png", source: "base64" },
		},
	);
	assert.equal(b64?.kind, "image");
	assert.ok(b64?.href?.startsWith("data:image/png;base64,iVBORw0KGgo"));
});

test("hasSchemaMedia, containsMediaBlobRef, and extractTabularMediaPreview detect media schemas and blobs", () => {
	const jsonSchema = {
		type: "object",
		properties: {
			items: {
				type: "array",
				items: {
					type: "object",
					properties: {
						itemId: { type: "string" },
						photo: {
							type: "string",
							contentMediaType: "image/jpeg",
							format: "uri-reference",
						},
					},
				},
			},
		},
	};
	assert.equal(hasSchemaMedia(jsonSchema), true);
	const tab = extractTabularMediaPreview(
		{
			items: [
				{ itemId: "a1", photo: "imgs/a1.jpg" },
				{ itemId: "a2", photo: "imgs/a2.jpg" },
			],
		},
		jsonSchema,
	);
	assert.ok(tab);
	assert.equal(tab.collectionKey, "items");
	assert.equal(tab.columnDescriptors.get("photo")?.kind, "image");

	assert.equal(
		containsMediaBlobRef({
			nested: [
				{
					__media: {
						sha256: "123",
						mediaType: "audio/wav",
						sizeBytes: 100,
						href: "/api/media/blob/123.wav",
					},
				},
			],
		}),
		true,
	);
});

test("MediaValue renders image, video segment, pdf page badge, sanitized markdown, and code", () => {
	const imgHtml = renderToStaticMarkup(
		createElement(MediaValue, {
			value: "photos/lobby.jpg",
			descriptor: { kind: "image", mediaType: "image/jpeg", source: "path" },
			variant: "cell",
		}),
	);
	assert.match(imgHtml, /loading="lazy"/);
	assert.match(imgHtml, /\/api\/media\/file\?path=photos%2Flobby\.jpg/);

	const videoHtml = renderToStaticMarkup(
		createElement(MediaValue, {
			value: "clips/cut.mp4#t=5,12",
			descriptor: { kind: "video", mediaType: "video/mp4", source: "path" },
			variant: "card",
		}),
	);
	assert.match(videoHtml, /Replay segment/);
	assert.match(videoHtml, /5s–12s/);

	const pdfHtml = renderToStaticMarkup(
		createElement(MediaValue, {
			value: "docs/report.pdf#page=9",
			descriptor: {
				kind: "pdf",
				mediaType: "application/pdf",
				source: "path",
			},
			variant: "cell",
		}),
	);
	assert.match(pdfHtml, /\[PDF · p\.9\]/);

	const mdHtml = renderToStaticMarkup(
		createElement(MediaValue, {
			value:
				"# Summary\n\nSafe [link](https://example.com) and blocked [xss](javascript:alert(1))",
			descriptor: {
				kind: "markdown",
				mediaType: "text/markdown",
				source: "inline",
			},
			variant: "card",
		}),
	);
	assert.match(mdHtml, /Summary/);
	assert.match(mdHtml, /href="https:\/\/example\.com"/);
	assert.doesNotMatch(mdHtml, /javascript:/);

	const codeHtml = renderToStaticMarkup(
		createElement(MediaValue, {
			value: "SELECT id FROM items WHERE active = 1;",
			descriptor: {
				kind: "code",
				mediaType: "text/x-sql",
				language: "sql",
				source: "inline",
			},
			variant: "card",
		}),
	);
	assert.match(codeHtml, /sql/);
	assert.match(codeHtml, /SELECT id FROM items/);
});

test("LlmMessageTrace renders AI SDK image and file parts via MediaValue instead of raw base64 JSON", () => {
	const messages = [
		{
			role: "user",
			content: [
				{ type: "text", text: "Classify this frame and document" },
				{
					type: "image",
					image: {
						__media: {
							sha256: "99aa11bb22cc",
							mediaType: "image/png",
							sizeBytes: 40960,
							href: "/api/media/blob/99aa11bb22cc.png",
							filename: "frame-01.png",
						},
					},
				},
				{
					type: "file",
					filename: "spec.pdf",
					mediaType: "application/pdf",
					data: "https://example.com/spec.pdf#page=2",
				},
			],
		},
	];
	const html = renderToStaticMarkup(
		createElement(LlmMessageTrace, { data: messages }),
	);
	assert.match(html, /\/api\/media\/blob\/99aa11bb22cc\.png/);
	assert.match(html, /\[PDF · p\.2\]/);
	assert.doesNotMatch(html, /Content part 2/);
});
