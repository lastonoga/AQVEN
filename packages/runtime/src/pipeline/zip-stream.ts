/**
 * Zero-dependency streaming PKWARE ZIP / ZIP64 writer backed by `node:zlib`
 * (`crc32`, `deflateRawSync`) and bounded async backpressure so multi-hundred-MB
 * pipeline exports stream directly to HTTP responses with `< 10 MB` RAM.
 */
import { createReadStream } from "node:fs";
import { crc32, deflateRawSync } from "node:zlib";
import { RuntimeStateError, RuntimeValidationError } from "../errors";

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const DATA_DESCRIPTOR_SIG = 0x08074b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP64_EOCD_RECORD_SIG = 0x06064b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const EOCD_RECORD_SIG = 0x06054b50;

const VERSION_STANDARD = 20; // 2.0 (deflate + data descriptor)
const VERSION_ZIP64 = 45; // 4.5 (ZIP64)

const FLAG_UTF8 = 0x0800;
const FLAG_DATA_DESCRIPTOR = 0x0008;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;

interface CentralDirectoryEntry {
	readonly nameBytes: Buffer;
	readonly flags: number;
	readonly method: number;
	readonly dosTime: number;
	readonly dosDate: number;
	readonly crc: number;
	readonly compressedSize: bigint;
	readonly uncompressedSize: bigint;
	readonly localHeaderOffset: bigint;
	readonly zip64Local: boolean;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
	const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
	const month = date.getUTCMonth() + 1;
	const day = date.getUTCDate();
	const hours = date.getUTCHours();
	const minutes = date.getUTCMinutes();
	const seconds = Math.floor(date.getUTCSeconds() / 2);
	const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | seconds;
	const dosDate =
		(((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
	return { dosTime, dosDate };
}

function sanitizeZipEntryPath(entryPath: string): string {
	const normalized = entryPath.replace(/\\/g, "/").replace(/^\/+/, "");
	const segments = normalized.split("/").filter(Boolean);
	if (
		segments.length === 0 ||
		segments.some((s) => s === "." || s === ".." || s.includes("\0"))
	) {
		throw new RuntimeValidationError(
			`Invalid ZIP archive entry path "${entryPath}"`,
		);
	}
	return segments.join("/");
}

function buildZip64ExtraField(fields: readonly bigint[]): Buffer {
	const buf = Buffer.allocUnsafe(4 + fields.length * 8);
	buf.writeUInt16LE(0x0001, 0);
	buf.writeUInt16LE(fields.length * 8, 2);
	for (const [idx, val] of fields.entries()) {
		buf.writeBigUInt64LE(val, 4 + idx * 8);
	}
	return buf;
}

export interface StreamingZipSink {
	write(chunk: Uint8Array): Promise<void>;
}

export class StreamingZipWriter {
	private readonly entries: CentralDirectoryEntry[] = [];
	private offset = 0n;
	private finished = false;

	constructor(private readonly sink: StreamingZipSink) {}

	get bytesWritten(): bigint {
		return this.offset;
	}

	get entryCount(): number {
		return this.entries.length;
	}

	private async emit(chunk: Buffer): Promise<void> {
		if (chunk.length === 0) return;
		await this.sink.write(chunk);
		this.offset += BigInt(chunk.length);
	}

	async writeBufferEntry(
		entryPath: string,
		data: Buffer,
		options?: { compress?: boolean; mtime?: Date },
	): Promise<void> {
		if (this.finished) {
			throw new RuntimeStateError("Cannot write to a finalized ZIP stream");
		}
		const cleanPath = sanitizeZipEntryPath(entryPath);
		const nameBytes = Buffer.from(cleanPath, "utf8");
		const { dosTime, dosDate } = toDosDateTime(options?.mtime ?? new Date());
		const crc = crc32(data) >>> 0;

		let payload = data;
		let method = METHOD_STORE;
		if (options?.compress !== false && data.length >= 64) {
			const deflated = deflateRawSync(data);
			if (deflated.length < data.length) {
				payload = deflated;
				method = METHOD_DEFLATE;
			}
		}

		const uncompressedSize = BigInt(data.length);
		const compressedSize = BigInt(payload.length);
		const localHeaderOffset = this.offset;
		const needsZip64Sizes =
			uncompressedSize >= BigInt(MAX_UINT32) ||
			compressedSize >= BigInt(MAX_UINT32);
		const extra = needsZip64Sizes
			? buildZip64ExtraField([uncompressedSize, compressedSize])
			: Buffer.alloc(0);
		const versionNeeded =
			needsZip64Sizes || localHeaderOffset >= BigInt(MAX_UINT32)
				? VERSION_ZIP64
				: VERSION_STANDARD;

		const header = Buffer.allocUnsafe(30);
		header.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
		header.writeUInt16LE(versionNeeded, 4);
		header.writeUInt16LE(FLAG_UTF8, 6);
		header.writeUInt16LE(method, 8);
		header.writeUInt16LE(dosTime, 10);
		header.writeUInt16LE(dosDate, 12);
		header.writeUInt32LE(crc, 14);
		header.writeUInt32LE(
			needsZip64Sizes ? MAX_UINT32 : Number(compressedSize),
			18,
		);
		header.writeUInt32LE(
			needsZip64Sizes ? MAX_UINT32 : Number(uncompressedSize),
			22,
		);
		header.writeUInt16LE(nameBytes.length, 26);
		header.writeUInt16LE(extra.length, 28);

		await this.emit(header);
		await this.emit(nameBytes);
		if (extra.length > 0) {
			await this.emit(extra);
		}
		await this.emit(payload);

		this.entries.push({
			nameBytes,
			flags: FLAG_UTF8,
			method,
			dosTime,
			dosDate,
			crc,
			compressedSize,
			uncompressedSize,
			localHeaderOffset,
			zip64Local: needsZip64Sizes,
		});
	}

	async writeFileEntry(
		entryPath: string,
		absoluteRealPath: string,
		options?: { expectedSize?: number; mtime?: Date },
	): Promise<number> {
		if (this.finished) {
			throw new RuntimeStateError("Cannot write to a finalized ZIP stream");
		}
		const cleanPath = sanitizeZipEntryPath(entryPath);
		const nameBytes = Buffer.from(cleanPath, "utf8");
		const { dosTime, dosDate } = toDosDateTime(options?.mtime ?? new Date());
		const localHeaderOffset = this.offset;
		const useZip64Descriptor =
			(options?.expectedSize ?? 0) >= MAX_UINT32 ||
			localHeaderOffset >= BigInt(MAX_UINT32);
		const extra = useZip64Descriptor
			? buildZip64ExtraField([0n, 0n])
			: Buffer.alloc(0);
		const flags = FLAG_UTF8 | FLAG_DATA_DESCRIPTOR;

		const header = Buffer.allocUnsafe(30);
		header.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
		header.writeUInt16LE(
			useZip64Descriptor ? VERSION_ZIP64 : VERSION_STANDARD,
			4,
		);
		header.writeUInt16LE(flags, 6);
		header.writeUInt16LE(METHOD_STORE, 8);
		header.writeUInt16LE(dosTime, 10);
		header.writeUInt16LE(dosDate, 12);
		header.writeUInt32LE(0, 14);
		header.writeUInt32LE(useZip64Descriptor ? MAX_UINT32 : 0, 18);
		header.writeUInt32LE(useZip64Descriptor ? MAX_UINT32 : 0, 22);
		header.writeUInt16LE(nameBytes.length, 26);
		header.writeUInt16LE(extra.length, 28);

		await this.emit(header);
		await this.emit(nameBytes);
		if (extra.length > 0) {
			await this.emit(extra);
		}

		let runningCrc = 0;
		let byteCount = 0;
		const readStream = createReadStream(absoluteRealPath, {
			highWaterMark: 64 * 1024,
		});
		for await (const rawChunk of readStream) {
			const buf = Buffer.isBuffer(rawChunk)
				? rawChunk
				: Buffer.from(rawChunk as Uint8Array);
			runningCrc = crc32(buf, runningCrc) >>> 0;
			byteCount += buf.length;
			await this.emit(buf);
		}

		const sizeBig = BigInt(byteCount);
		if (useZip64Descriptor) {
			const dd = Buffer.allocUnsafe(24);
			dd.writeUInt32LE(DATA_DESCRIPTOR_SIG, 0);
			dd.writeUInt32LE(runningCrc, 4);
			dd.writeBigUInt64LE(sizeBig, 8);
			dd.writeBigUInt64LE(sizeBig, 16);
			await this.emit(dd);
		} else {
			const dd = Buffer.allocUnsafe(16);
			dd.writeUInt32LE(DATA_DESCRIPTOR_SIG, 0);
			dd.writeUInt32LE(runningCrc, 4);
			dd.writeUInt32LE(byteCount >>> 0, 8);
			dd.writeUInt32LE(byteCount >>> 0, 12);
			await this.emit(dd);
		}

		this.entries.push({
			nameBytes,
			flags,
			method: METHOD_STORE,
			dosTime,
			dosDate,
			crc: runningCrc,
			compressedSize: sizeBig,
			uncompressedSize: sizeBig,
			localHeaderOffset,
			zip64Local: useZip64Descriptor,
		});
		return byteCount;
	}

	async finish(): Promise<void> {
		if (this.finished) return;
		this.finished = true;

		const centralDirOffset = this.offset;
		let requiresZip64Eocd =
			this.entries.length >= MAX_UINT16 ||
			centralDirOffset >= BigInt(MAX_UINT32);

		for (const entry of this.entries) {
			const zip64Fields: bigint[] = [];
			let uncomp32: number;
			if (entry.uncompressedSize >= BigInt(MAX_UINT32)) {
				zip64Fields.push(entry.uncompressedSize);
				uncomp32 = MAX_UINT32;
			} else {
				uncomp32 = Number(entry.uncompressedSize);
			}
			let comp32: number;
			if (entry.compressedSize >= BigInt(MAX_UINT32)) {
				zip64Fields.push(entry.compressedSize);
				comp32 = MAX_UINT32;
			} else {
				comp32 = Number(entry.compressedSize);
			}
			let offset32: number;
			if (entry.localHeaderOffset >= BigInt(MAX_UINT32)) {
				zip64Fields.push(entry.localHeaderOffset);
				offset32 = MAX_UINT32;
			} else {
				offset32 = Number(entry.localHeaderOffset);
			}

			const extra =
				zip64Fields.length > 0
					? buildZip64ExtraField(zip64Fields)
					: Buffer.alloc(0);
			const needs64 = entry.zip64Local || zip64Fields.length > 0;
			if (needs64) requiresZip64Eocd = true;
			const version = needs64 ? VERSION_ZIP64 : VERSION_STANDARD;

			const cdh = Buffer.allocUnsafe(46);
			cdh.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
			cdh.writeUInt16LE(version, 4);
			cdh.writeUInt16LE(version, 6);
			cdh.writeUInt16LE(entry.flags, 8);
			cdh.writeUInt16LE(entry.method, 10);
			cdh.writeUInt16LE(entry.dosTime, 12);
			cdh.writeUInt16LE(entry.dosDate, 14);
			cdh.writeUInt32LE(entry.crc, 16);
			cdh.writeUInt32LE(comp32, 20);
			cdh.writeUInt32LE(uncomp32, 24);
			cdh.writeUInt16LE(entry.nameBytes.length, 28);
			cdh.writeUInt16LE(extra.length, 30);
			cdh.writeUInt16LE(0, 32); // file comment length
			cdh.writeUInt16LE(0, 34); // disk number start
			cdh.writeUInt16LE(0, 36); // internal file attributes
			cdh.writeUInt32LE(0, 38); // external file attributes
			cdh.writeUInt32LE(offset32, 42);

			await this.emit(cdh);
			await this.emit(entry.nameBytes);
			if (extra.length > 0) {
				await this.emit(extra);
			}
		}

		const centralDirSize = this.offset - centralDirOffset;
		if (centralDirSize >= BigInt(MAX_UINT32)) {
			requiresZip64Eocd = true;
		}

		if (requiresZip64Eocd) {
			const zip64EocdOffset = this.offset;
			const eocd64 = Buffer.allocUnsafe(56);
			eocd64.writeUInt32LE(ZIP64_EOCD_RECORD_SIG, 0);
			eocd64.writeBigUInt64LE(44n, 4);
			eocd64.writeUInt16LE(VERSION_ZIP64, 12);
			eocd64.writeUInt16LE(VERSION_ZIP64, 14);
			eocd64.writeUInt32LE(0, 16);
			eocd64.writeUInt32LE(0, 20);
			eocd64.writeBigUInt64LE(BigInt(this.entries.length), 24);
			eocd64.writeBigUInt64LE(BigInt(this.entries.length), 32);
			eocd64.writeBigUInt64LE(centralDirSize, 40);
			eocd64.writeBigUInt64LE(centralDirOffset, 48);
			await this.emit(eocd64);

			const locator = Buffer.allocUnsafe(20);
			locator.writeUInt32LE(ZIP64_EOCD_LOCATOR_SIG, 0);
			locator.writeUInt32LE(0, 4);
			locator.writeBigUInt64LE(zip64EocdOffset, 8);
			locator.writeUInt32LE(1, 16);
			await this.emit(locator);
		}

		const eocd = Buffer.allocUnsafe(22);
		eocd.writeUInt32LE(EOCD_RECORD_SIG, 0);
		eocd.writeUInt16LE(0, 4);
		eocd.writeUInt16LE(0, 6);
		eocd.writeUInt16LE(
			this.entries.length >= MAX_UINT16 ? MAX_UINT16 : this.entries.length,
			8,
		);
		eocd.writeUInt16LE(
			this.entries.length >= MAX_UINT16 ? MAX_UINT16 : this.entries.length,
			10,
		);
		eocd.writeUInt32LE(
			centralDirSize >= BigInt(MAX_UINT32)
				? MAX_UINT32
				: Number(centralDirSize),
			12,
		);
		eocd.writeUInt32LE(
			centralDirOffset >= BigInt(MAX_UINT32)
				? MAX_UINT32
				: Number(centralDirOffset),
			16,
		);
		eocd.writeUInt16LE(0, 20);
		await this.emit(eocd);
	}
}

class CancelledZipStreamSignal {}

/**
 * Create a Web `ReadableStream<Uint8Array>` driven by an async `StreamingZipWriter`
 * producer with bounded chunk backpressure (`maxQueuedChunks = 8`) so large archives
 * never accumulate in memory when the HTTP receiver reads slowly.
 */
export function createStreamingZipReadableStream(
	produce: (writer: StreamingZipWriter, signal: AbortSignal) => Promise<void>,
): ReadableStream<Uint8Array> {
	const abortController = new AbortController();
	const queue: Uint8Array[] = [];
	const maxQueuedChunks = 8;
	let producerDone = false;
	let producerError: unknown = null;
	let cancelled = false;
	let wakeConsumer: (() => void) | null = null;
	let wakeProducer: (() => void) | null = null;

	const notifyConsumer = () => {
		const fn = wakeConsumer;
		wakeConsumer = null;
		fn?.();
	};

	const notifyProducer = () => {
		const fn = wakeProducer;
		wakeProducer = null;
		fn?.();
	};

	const sink: StreamingZipSink = {
		async write(chunk: Uint8Array): Promise<void> {
			if (cancelled || abortController.signal.aborted) {
				throw new CancelledZipStreamSignal();
			}
			while (queue.length >= maxQueuedChunks && !cancelled) {
				await new Promise<void>((resolve) => {
					wakeProducer = resolve;
				});
			}
			if (cancelled || abortController.signal.aborted) {
				throw new CancelledZipStreamSignal();
			}
			queue.push(chunk);
			notifyConsumer();
		},
	};

	let started = false;
	const startProducer = () => {
		if (started) return;
		started = true;
		const writer = new StreamingZipWriter(sink);
		void (async () => {
			try {
				await produce(writer, abortController.signal);
				await writer.finish();
			} catch (err) {
				if (!(err instanceof CancelledZipStreamSignal)) {
					producerError = err;
				}
			} finally {
				producerDone = true;
				notifyConsumer();
			}
		})();
	};

	return new ReadableStream<Uint8Array>({
		start() {
			startProducer();
		},
		async pull(controller) {
			startProducer();
			while (queue.length === 0 && !producerDone && !cancelled) {
				await new Promise<void>((resolve) => {
					wakeConsumer = resolve;
				});
			}
			if (producerError !== null) {
				controller.error(producerError);
				return;
			}
			const next = queue.shift();
			if (next) {
				controller.enqueue(next);
				if (queue.length < maxQueuedChunks) {
					notifyProducer();
				}
				return;
			}
			if (producerDone) {
				controller.close();
			}
		},
		cancel() {
			cancelled = true;
			abortController.abort();
			queue.length = 0;
			notifyProducer();
			notifyConsumer();
		},
	});
}
