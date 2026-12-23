/**
 * Transparent Zstandard (`.json.zst`) + plain UTF-8 (`.json`) external step I/O.
 *
 * Contract:
 * - Writers emit `<stepRowId>.<kind>.json.zst` via atomic temp-file + rename.
 * - Readers accept BOTH `.json` and `.json.zst` markers in `steps.input_json` /
 *   `steps.output_json` and transparently probe `<path>` and `<path>.zst` (or
 *   `<path without .zst>`), auto-detecting Zstandard magic bytes (`0xFD2FB528`
 *   little-endian: `28 b5 2f fd`) so migrating existing `.json` files to
 *   `.json.zst` requires zero database pointer rewrites and preserves the exact
 *   UTF-8 byte stream (and SHA-256 hashes for `$cp: 2` checkpoint tokens).
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	constants as zlibConstants,
	zstdCompressSync,
	zstdDecompressSync,
} from "node:zlib";

export const DEFAULT_STEP_IO_ZSTD_LEVEL = 3;

export function isZstdFrame(bytes: Uint8Array): boolean {
	return (
		bytes.byteLength >= 4 &&
		bytes[0] === 0x28 &&
		bytes[1] === 0xb5 &&
		bytes[2] === 0x2f &&
		bytes[3] === 0xfd
	);
}

export function decodeStepIoBytes(raw: Buffer): Buffer {
	return isZstdFrame(raw) ? zstdDecompressSync(raw) : raw;
}

export function compressStepIoText(
	payloadJson: string,
	level = DEFAULT_STEP_IO_ZSTD_LEVEL,
): Buffer {
	return zstdCompressSync(Buffer.from(payloadJson, "utf8"), {
		params: {
			[zlibConstants.ZSTD_c_compressionLevel]: level,
		},
	});
}

export function expandStepIoPathVariants(candidatePath: string): string[] {
	if (candidatePath.endsWith(".zst")) {
		return [candidatePath, candidatePath.slice(0, -4)];
	}
	return [candidatePath, `${candidatePath}.zst`];
}

export async function writeStepIoCompressed(
	targetZstPath: string,
	payloadJson: string,
	level = DEFAULT_STEP_IO_ZSTD_LEVEL,
): Promise<void> {
	await mkdir(path.dirname(targetZstPath), { recursive: true });
	const compressed = compressStepIoText(payloadJson, level);
	const tmp = `${targetZstPath}.${randomUUID()}.tmp`;
	await writeFile(tmp, compressed);
	try {
		await rename(tmp, targetZstPath);
	} catch (error) {
		await unlink(tmp).catch(() => {});
		throw error;
	}
}

export async function readStepIoBufferFromCandidates(
	candidates: readonly string[],
): Promise<{ buffer: Buffer; resolvedPath: string } | null> {
	for (const baseCandidate of candidates) {
		for (const variant of expandStepIoPathVariants(baseCandidate)) {
			try {
				const raw = await readFile(variant);
				return {
					buffer: decodeStepIoBytes(raw),
					resolvedPath: variant,
				};
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOENT" || code === "ENOTDIR") {
					continue;
				}
				throw error;
			}
		}
	}
	return null;
}

export async function readStepIoTextFromCandidates(
	candidates: readonly string[],
): Promise<string | null> {
	const found = await readStepIoBufferFromCandidates(candidates);
	return found ? found.buffer.toString("utf8") : null;
}
