import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { contentHash, stableStringify } from "./hash";

describe("stableStringify and contentHash", () => {
	test("sorts object keys recursively and omits undefined properties", () => {
		const left = { b: 2, a: { y: true, x: 1, z: undefined }, c: undefined };
		const right = { a: { x: 1, y: true }, b: 2 };
		assert.equal(stableStringify(left), stableStringify(right));
		assert.equal(contentHash(left), contentHash(right));
	});

	test("serializes URL instances to canonical href strings instead of empty {}", () => {
		const urlA = new URL("https://example.com/media/clip.mp4#t=10,20");
		const urlB = new URL("https://example.com/media/other.mp4");
		assert.equal(
			stableStringify({ url: urlA }),
			JSON.stringify({ url: "https://example.com/media/clip.mp4#t=10,20" }),
		);
		assert.notEqual(contentHash(urlA), contentHash(urlB));
	});

	test("serializes Uint8Array, ArrayBuffer, and sliced views to compact sha256 descriptors", () => {
		const full = new Uint8Array([0, 137, 80, 78, 71, 255]);
		const sliced = full.subarray(1, 5);
		const expectedHash = createHash("sha256")
			.update(Buffer.from([137, 80, 78, 71]))
			.digest("hex");

		assert.deepEqual(JSON.parse(stableStringify(sliced)), {
			__binary: {
				byteLength: 4,
				sha256: expectedHash,
			},
		});

		const rawBuffer = new Uint8Array([137, 80, 78, 71]).buffer;
		assert.equal(stableStringify(sliced), stableStringify(rawBuffer));
		assert.notEqual(stableStringify(full), stableStringify(sliced));
	});
});
