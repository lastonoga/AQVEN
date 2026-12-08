import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "./client";

test("createPlatformDb creates controller_lease and orchestrator_jobs with strict CHECK constraints", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-orch-ddl-"));
	const client = await createPlatformDb(
		`file:${path.join(dir, "platform.db")}`,
	);
	try {
		const tables = await client.execute(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('controller_lease', 'orchestrator_jobs')",
		);
		const names = new Set(tables.rows.map((r) => String(r.name)));
		assert.equal(names.has("controller_lease"), true);
		assert.equal(names.has("orchestrator_jobs"), true);

		await client.execute({
			sql: `INSERT INTO controller_lease (lease_key, controller_id, epoch, pid, transport, endpoint, auth_token_hash, expires_at)
			      VALUES ('singleton', 'ctl_1', 1, 12345, 'unix', '/tmp/ctl.sock', 'hash', '2099-01-01T00:00:00.000Z')`,
			args: [],
		});

		await assert.rejects(
			client.execute({
				sql: `INSERT INTO controller_lease (lease_key, controller_id, epoch, pid, transport, endpoint, auth_token_hash, expires_at)
				      VALUES ('second', 'ctl_2', 1, 12346, 'unix', '/tmp/ctl2.sock', 'hash', '2099-01-01T00:00:00.000Z')`,
				args: [],
			}),
		);

		await client.execute({
			sql: `INSERT INTO orchestrator_jobs (job_id, kind, desired_state, target_id, spec_json, phase)
			      VALUES ('job_1', 'probe_run', 'running', 'my.probe', '{"kind":"probe_run"}', 'pending')`,
			args: [],
		});

		await assert.rejects(
			client.execute({
				sql: `INSERT INTO orchestrator_jobs (job_id, kind, desired_state, target_id, spec_json, phase)
				      VALUES ('job_bad', 'invalid_kind', 'running', 'my.probe', '{}', 'pending')`,
				args: [],
			}),
		);
	} finally {
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
