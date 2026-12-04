import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { contentHash, stableStringify } from "./hash";

function referenceCanonicalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(referenceCanonicalize);
	if (value instanceof URL) return value.toString();
	if (value instanceof Date) return value.toISOString();
	if (value instanceof ArrayBuffer) {
		const bytes = new Uint8Array(value);
		return {
			__binary: {
				byteLength: bytes.byteLength,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			},
		};
	}
	if (ArrayBuffer.isView(value)) {
		const bytes = new Uint8Array(
			value.buffer,
			value.byteOffset,
			value.byteLength,
		);
		return {
			__binary: {
				byteLength: bytes.byteLength,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			},
		};
	}
	if (value && typeof value === "object") {
		const source = value as Record<string, unknown>;
		const entries: Array<readonly [string, unknown]> = [];
		for (const key of Object.keys(source).sort()) {
			const item = source[key];
			if (item !== undefined) entries.push([key, referenceCanonicalize(item)]);
		}
		return Object.fromEntries(entries);
	}
	return value;
}

function referenceStableStringify(value: unknown): string {
	return JSON.stringify(referenceCanonicalize(value));
}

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

	test("preserves byte-for-byte parity with reference JSON.stringify(canonicalize(v)) across JS edge cases", () => {
		// biome-ignore lint/suspicious/noSparseArray: intentional sparse array parity check
		const sparse = [1, , "three", , undefined];
		const sym = Symbol("local");
		const fn = () => 42;
		const backing = new Uint8Array([10, 20, 30, 40, 50, 60]);
		const dataView = new DataView(backing.buffer, 1, 4);

		const cases: unknown[] = [
			null,
			true,
			false,
			0,
			-0,
			42,
			-Math.PI,
			1e-9,
			1e25,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			"",
			'escaped "quotes" \\ \n \r \t \u0000 \uD83D\uDE80',
			undefined,
			fn,
			sym,
			[],
			sparse,
			[undefined, fn, sym, -0, Number.NaN, Number.POSITIVE_INFINITY, null],
			{},
			{ onlyUndefined: undefined, onlyFn: fn, onlySym: sym },
			{
				z: [1, { b: "two", a: undefined, m: fn, s: sym }],
				"key\"with'quotes\n": -0,
				nanVal: Number.NaN,
				infVal: Number.NEGATIVE_INFINITY,
				date: new Date("2026-12-04T11:45:00.123Z"),
				url: new URL("https://example.org/a/b?x=1&y=2#frag"),
				bytes: backing.subarray(2, 5),
				buf: backing.slice(0, 3).buffer,
				view: dataView,
			},
		];

		for (const sample of cases) {
			assert.equal(stableStringify(sample), referenceStableStringify(sample));
		}
	});

	test("handles large nested arrays with exact reference parity", () => {
		const large = Array.from({ length: 2000 }, (_, i) => ({
			zIndex: i,
			active: i % 2 === 0,
			optional: i % 3 === 0 ? undefined : `label-${i}`,
			score: i === 0 ? -0 : i / 7,
			tags: [i % 5 === 0 ? undefined : `t-${i}`, i],
		}));
		const actual = stableStringify(large);
		const expected = referenceStableStringify(large);
		assert.equal(actual, expected);
		assert.equal(
			contentHash(large),
			createHash("sha256").update(expected).digest("hex"),
		);
	});
});
