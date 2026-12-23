import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	mkdtempSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import { readExternalStepIoText } from "./checkpoints/tokens";
import {
	createDbEmbeddingCache,
	encodeEmbeddingVectorBlob,
} from "./embedding-cache";
import { readFullStepBody } from "./journal-read/inspection";
import { readHydratedStepOutput } from "./pipeline/checkpoint-helper";
import type { ProbeRuntime } from "./runtime";
import {
	isZstdFrame,
	readStepIoBufferFromCandidates,
	readStepIoTextFromCandidates,
	writeStepIoCompressed,
} from "./step-io-file";

test("transparent zstd step-io: legacy .json DB marker resolves migrated .json.zst with byte-identical UTF-8 and SHA-256", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-step-io-zst-"));
	const client = await createPlatformDb(":memory:");
	try {
		const probeId = "catalog.extract";
		const runId = "run-zst-001";
		const stepRowId = "step-row-001";
		const relMarker = `${runId}.steps/${stepRowId}.output.json`;
		const plainPath = path.join(dir, ".aqven", "runs", probeId, relMarker);
		const zstPath = `${plainPath}.zst`;

		const payloadObj = {
			object: {
				id: "obj-1",
				name: "Acme Global Logistics — München & Tokyo Hub",
			},
			items: Array.from({ length: 400 }, (_, i) => ({
				idx: i,
				quote: `Verified shipment manifest entry #${i} — multi-stage inspection passed`,
			})),
		};
		const payloadJson = JSON.stringify(payloadObj);
		const expectedSha256 = createHash("sha256")
			.update(payloadJson)
			.digest("hex");

		await writeStepIoCompressed(zstPath, payloadJson);
		const zstSize = statSync(zstPath).size;
		assert.ok(
			zstSize < Buffer.byteLength(payloadJson, "utf8") / 4,
			`expected >4x compression on repeated UTF-8 JSON (got ${zstSize} vs ${Buffer.byteLength(payloadJson, "utf8")})`,
		);

		await client.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h1', 'pipeline', 'catalog.extract', '1', '{}')",
		);
		await client.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json)
			      VALUES (?, 'h1', ?, 'full', 'done', 'ds', 'ih', '{}')`,
			args: [runId, probeId],
		});
		const markerJson = JSON.stringify({
			truncated: true,
			sizeBytes: payloadJson.length,
			head: payloadJson.slice(0, 4096),
			file: relMarker,
		});
		await client.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, output_json)
			      VALUES (?, ?, 'site.collect', 'probe', 'success', ?)`,
			args: [stepRowId, runId, markerJson],
		});

		// 1. Direct candidate reader
		const directText = await readStepIoTextFromCandidates([plainPath]);
		assert.equal(directText, payloadJson);

		// 2. Checkpoint token reader (verifies exact SHA-256 parity for $cp:2)
		const cpText = await readExternalStepIoText(
			client,
			path.join(dir, ".aqven"),
			new Map(),
			runId,
			relMarker,
		);
		assert.equal(cpText, payloadJson);
		assert.equal(
			createHash("sha256").update(String(cpText)).digest("hex"),
			expectedSha256,
		);

		// 3. Journal-read / MCP / Studio REST reader
		const bodyBuf = await readFullStepBody(stepRowId, markerJson, probeId, dir);
		assert.ok(Buffer.isBuffer(bodyBuf));
		assert.ok(!isZstdFrame(bodyBuf), "reader must return decompressed bytes");
		assert.equal(bodyBuf.toString("utf8"), payloadJson);

		// 4. Pipeline stage hydration reader (in temporary cwd)
		const prevCwd = process.cwd();
		process.chdir(dir);
		try {
			const hydrated = await readHydratedStepOutput(
				{ client } as unknown as ProbeRuntime,
				runId,
				probeId,
				"site.collect",
			);
			assert.equal(hydrated.found, true);
			assert.deepEqual(hydrated.value, payloadObj);
		} finally {
			process.chdir(prevCwd);
		}

		// 5. Fallback in reverse: .json.zst marker resolves plain .json if uncompressed
		unlinkSync(zstPath);
		writeFileSync(plainPath, payloadJson, "utf8");
		const fallbackBuf = await readStepIoBufferFromCandidates([zstPath]);
		assert.ok(fallbackBuf);
		assert.equal(fallbackBuf.buffer.toString("utf8"), payloadJson);
	} finally {
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("embedding_cache dual-read: legacy JSON TEXT and zstd(Float64) BLOB coexist with bit-exact IEEE-754 parity", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-emb-zst-"));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	try {
		const dummyEmbedder = Object.assign(
			async (texts: string[]) => texts.map(() => [0]),
			{ model: "embed-dual-v1" },
		);
		const cache = createDbEmbeddingCache(client, dummyEmbedder);

		const vecNew = Array.from(
			{ length: 3072 },
			(_, i) => Math.sin(i * 0.137) * 0.3333333333333333,
		);
		const vecLegacy = Array.from(
			{ length: 3072 },
			(_, i) => Math.cos(i * 0.271) * -0.7777777777777778,
		);

		// Store new vector (writes zstd(Float64) BLOB)
		await cache.store([{ text: "new-entry", vector: vecNew }]);

		// Manually insert legacy JSON TEXT row in the same table
		const { embedderIdentityKey } = await import("./embedding-cache");
		const { contentHash } = await import("@aqven/core");
		await client.execute({
			sql: "INSERT INTO embedding_cache (embedder_key, text_hash, vector_json) VALUES (?, ?, ?)",
			args: [
				embedderIdentityKey(dummyEmbedder),
				contentHash("legacy-entry"),
				JSON.stringify(vecLegacy),
			],
		});

		const storageRows = await client.execute(
			"SELECT typeof(vector_json) AS st, length(CAST(vector_json AS BLOB)) AS bytes FROM embedding_cache ORDER BY st",
		);
		assert.deepEqual(
			storageRows.rows.map((r) => String(r.st)),
			["blob", "text"],
		);
		const blobBytes = Number(storageRows.rows[0]?.bytes ?? 0);
		const textBytes = Number(storageRows.rows[1]?.bytes ?? 0);
		assert.ok(
			blobBytes < textBytes / 2,
			`expected zstd Float64 BLOB (${blobBytes} B) to be <50% of JSON TEXT (${textBytes} B)`,
		);
		assert.ok(
			encodeEmbeddingVectorBlob(vecNew).byteLength === blobBytes,
			"persisted BLOB size must match encoded zstd Float64 buffer",
		);

		const loaded = await cache.load(["new-entry", "legacy-entry", "missing"]);
		assert.equal(loaded.size, 2);
		assert.deepEqual(loaded.get("new-entry"), vecNew);
		assert.deepEqual(loaded.get("legacy-entry"), vecLegacy);
	} finally {
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
