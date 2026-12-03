import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import type { ApiContext } from "./context";
import { createApiApp } from "./routes";
import { startApiServer } from "./server";

async function createMediaFixture() {
	const workspace = mkdtempSync(path.join(tmpdir(), "aqven-media-ws-"));
	const outside = mkdtempSync(path.join(tmpdir(), "aqven-media-outside-"));
	const dbFile = path.join(workspace, ".aqven", "platform.db");
	mkdirSync(path.dirname(dbFile), { recursive: true });
	const writer = await createPlatformDb(`file:${dbFile}`);
	writer.close();
	const client = await createPlatformReadDb(`file:${dbFile}`);

	// Content-addressed blob fixture
	const pngBytes = Buffer.from([
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04,
	]);
	const sha = createHash("sha256").update(pngBytes).digest("hex");
	const blobDir = path.join(workspace, ".aqven", "blobs", sha.slice(0, 2));
	mkdirSync(blobDir, { recursive: true });
	const blobName = `${sha}.png`;
	writeFileSync(path.join(blobDir, blobName), pngBytes);

	// Workspace media & dataset files
	const datasetDir = path.join(workspace, "datasets", "batch-1");
	mkdirSync(datasetDir, { recursive: true });
	const mp4Bytes = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
	writeFileSync(path.join(datasetDir, "clip.mp4"), mp4Bytes);
	writeFileSync(
		path.join(datasetDir, "dataset.json"),
		JSON.stringify({ items: [{ video: "clip.mp4" }] }),
	);
	writeFileSync(path.join(workspace, "notes.txt"), "hello world");

	// Denylisted / sensitive files inside workspace
	writeFileSync(path.join(workspace, ".env"), "SECRET=123");
	writeFileSync(path.join(workspace, ".env.local"), "SECRET=456");
	mkdirSync(path.join(workspace, ".git"), { recursive: true });
	writeFileSync(path.join(workspace, ".git", "config"), "[core]");
	mkdirSync(path.join(workspace, "node_modules", "pkg"), { recursive: true });
	writeFileSync(path.join(workspace, "node_modules", "pkg", "data.json"), "{}");
	writeFileSync(path.join(workspace, "private.pem"), "PEM");
	writeFileSync(path.join(workspace, "tls.key"), "KEY");
	writeFileSync(path.join(workspace, "code.ts"), "export const x = 1;");

	// Outside file + symlinks
	const outsideSecret = path.join(outside, "outside.png");
	writeFileSync(outsideSecret, pngBytes);
	symlinkSync(outsideSecret, path.join(datasetDir, "escape.png"));
	symlinkSync(
		path.join(workspace, ".env"),
		path.join(datasetDir, "env-alias.txt"),
	);

	const ctx: ApiContext = {
		client,
		dbUrl: `file:${dbFile}`,
		cwd: workspace,
		probes: new Map(),
		probeErrors: [],
		config: undefined,
		probeDir: workspace,
	};
	const app = createApiApp(ctx);
	return { workspace, outside, client, app, blobName, sha, pngBytes, mp4Bytes };
}

test("/api/media/blob/:blobName serves content-addressed blobs with ETag, 304, and security headers", async (t) => {
	const fx = await createMediaFixture();
	t.after(() => fx.client.close());

	const res = await fx.app.request(`/api/media/blob/${fx.blobName}`);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("content-type"), "image/png");
	assert.equal(res.headers.get("etag"), `"${fx.sha}"`);
	assert.equal(
		res.headers.get("cache-control"),
		"public, max-age=31536000, immutable",
	);
	assert.equal(res.headers.get("x-content-type-options"), "nosniff");
	assert.match(
		res.headers.get("content-security-policy") ?? "",
		/default-src 'none'/,
	);
	assert.deepEqual(Buffer.from(await res.arrayBuffer()), fx.pngBytes);

	const notModified = await fx.app.request(`/api/media/blob/${fx.blobName}`, {
		headers: { "If-None-Match": `"${fx.sha}"` },
	});
	assert.equal(notModified.status, 304);

	const badName = await fx.app.request("/api/media/blob/not-a-sha256.png");
	assert.equal(badName.status, 400);

	const missing = await fx.app.request(`/api/media/blob/${"f".repeat(64)}.png`);
	assert.equal(missing.status, 404);
});

test("/api/media/file enforces workspace realpath containment, denylist, and extension allowlist", async (t) => {
	const fx = await createMediaFixture();
	t.after(() => fx.client.close());

	// Relative resolution against dirname(base)
	const relRes = await fx.app.request(
		"/api/media/file?path=clip.mp4&base=datasets/batch-1/dataset.json",
	);
	assert.equal(relRes.status, 200);
	assert.equal(relRes.headers.get("content-type"), "video/mp4");
	assert.equal(relRes.headers.get("accept-ranges"), "bytes");
	assert.deepEqual(Buffer.from(await relRes.arrayBuffer()), fx.mp4Bytes);

	// Fallback resolution against workspace cwd
	const cwdRes = await fx.app.request("/api/media/file?path=notes.txt");
	assert.equal(cwdRes.status, 200);
	assert.equal(await cwdRes.text(), "hello world");

	// Forbidden paths, symlinks, Secrets, DBs, and disallowed code extensions -> 403
	for (const blockedQuery of [
		"path=../../etc/passwd",
		"path=../outside.png&base=datasets/batch-1/dataset.json",
		"path=escape.png&base=datasets/batch-1/dataset.json",
		"path=env-alias.txt&base=datasets/batch-1/dataset.json",
		"path=.env",
		"path=.env.local",
		"path=.git/config",
		"path=node_modules/pkg/data.json",
		"path=private.pem",
		"path=tls.key",
		"path=.aqven/platform.db",
		"path=code.ts",
	]) {
		const res = await fx.app.request(`/api/media/file?${blockedQuery}`);
		assert.equal(
			res.status,
			403,
			`Expected 403 for ${blockedQuery}, got ${res.status}`,
		);
	}
});

test("/api/media/file implements RFC 9110 HTTP Range (206 Partial Content and 416 Range Not Satisfiable) and streams over HTTP", async (t) => {
	const fx = await createMediaFixture();
	t.after(() => fx.client.close());

	// Explicit byte range 0..9
	const r1 = await fx.app.request(
		"/api/media/file?path=datasets/batch-1/clip.mp4",
		{ headers: { Range: "bytes=0-9" } },
	);
	assert.equal(r1.status, 206);
	assert.equal(
		r1.headers.get("content-range"),
		`bytes 0-9/${fx.mp4Bytes.length}`,
	);
	assert.equal(r1.headers.get("content-length"), "10");
	assert.equal(r1.headers.get("accept-ranges"), "bytes");
	assert.equal(await r1.text(), "0123456789");

	// Open-ended range 30-
	const r2 = await fx.app.request(
		"/api/media/file?path=datasets/batch-1/clip.mp4",
		{ headers: { Range: "bytes=30-" } },
	);
	assert.equal(r2.status, 206);
	assert.equal(
		r2.headers.get("content-range"),
		`bytes 30-35/${fx.mp4Bytes.length}`,
	);
	assert.equal(await r2.text(), "uvwxyz");

	// Suffix range -4
	const r3 = await fx.app.request(
		"/api/media/file?path=datasets/batch-1/clip.mp4",
		{ headers: { Range: "bytes=-4" } },
	);
	assert.equal(r3.status, 206);
	assert.equal(
		r3.headers.get("content-range"),
		`bytes 32-35/${fx.mp4Bytes.length}`,
	);
	assert.equal(await r3.text(), "wxyz");

	// Unsatisfiable range -> 416
	const badRange = await fx.app.request(
		"/api/media/file?path=datasets/batch-1/clip.mp4",
		{ headers: { Range: "bytes=500-600" } },
	);
	assert.equal(badRange.status, 416);
	assert.equal(
		badRange.headers.get("content-range"),
		`bytes */${fx.mp4Bytes.length}`,
	);

	// Live Node HTTP server streaming check (Readable.fromWeb pipe)
	const probeDir = path.join(fx.workspace, "probes");
	mkdirSync(path.join(probeDir, "dummy"), { recursive: true });
	writeFileSync(
		path.join(probeDir, "dummy", "probe.ts"),
		`export const probe = {
			id: "media.dummy",
			version: 1,
			build: () => ({}),
			content: () => ({ agents: [{ instructions: "ok", model: "m" }], checks: [{ name: "nonempty" }] }),
		};`,
	);
	const server = await startApiServer({
		port: 0,
		cwd: fx.workspace,
		dbUrl: `file:${path.join(fx.workspace, ".aqven", "platform.db")}`,
		probeDir,
	});
	t.after(() => server.close());

	const liveRes = await fetch(
		`http://127.0.0.1:${server.port}/api/media/file?path=datasets/batch-1/clip.mp4`,
		{ headers: { Range: "bytes=10-19" } },
	);
	assert.equal(liveRes.status, 206);
	assert.equal(
		liveRes.headers.get("content-range"),
		`bytes 10-19/${fx.mp4Bytes.length}`,
	);
	assert.equal(await liveRes.text(), "abcdefghij");
});
