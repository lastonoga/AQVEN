import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import { startUiServer } from "./ui";

function count(html: string, needle: string): number {
	return html.split(needle).length - 1;
}

function runRows(html: string): string[] {
	return (
		html.match(/<tr>\n<td><a class="mono run-id-link"[\s\S]*?<\/tr>/g) ?? []
	);
}

async function availablePort(): Promise<number> {
	const server = createNetServer();
	server.listen(0);
	await once(server, "listening");
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	const closed = once(server, "close");
	server.close();
	await closed;
	return port;
}

test("UI collections stay bounded and searchable at owner-scale volume", async () => {
	const previousCwd = process.cwd();
	const previousProbeDir = process.env.PROBE_DIR;
	const dir = mkdtempSync(path.join(tmpdir(), "ui-volume-test-"));
	const dbPath = path.join(dir, ".aqven", "platform.db");
	const client = await createPlatformDb(`file:${dbPath}`);
	let ui: { close: () => void } | undefined;
	try {
		await client.execute({
			sql: `INSERT INTO definitions
				(hash, kind, id, version, content_json, graph_json, created_at)
				VALUES (?, 'probe', ?, '1', ?, ?, ?)`,
			args: [
				"hash-volume",
				"probe-000",
				JSON.stringify({ id: "probe-000", version: "1" }),
				JSON.stringify({ nodes: [] }),
				"2026-01-01T00:00:00.000Z",
			],
		});
		let statements: Array<{ sql: string; args: unknown[] }> = [];
		const flush = async () => {
			if (statements.length === 0) return;
			await client.batch(statements as never[], "write");
			statements = [];
		};
		for (let i = 0; i < 1_000; i++) {
			const runId = `run-${String(i).padStart(4, "0")}`;
			const probeIndex = i < 100 ? 0 : 1 + ((i - 100) % 99);
			const probeId = `probe-${String(probeIndex).padStart(3, "0")}`;
			const dataset = `dataset-${String(i % 100).padStart(3, "0")}.json`;
			const startedAt = new Date(1_700_000_000_000 + i * 1_000).toISOString();
			const status = i === 0 || i % 3 !== 0 ? "done" : "error";
			statements.push({
				sql: `INSERT INTO runs
					(run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
					 model_requested, resolved_policy_json, stats_json, started_at, finished_at)
					VALUES (?, 'hash-volume', ?, ?, ?, ?, ?, 'test/model', '{}', ?, ?, ?)`,
				args: [
					runId,
					probeId,
					i % 2 === 0 ? "full" : "smoke",
					status,
					dataset,
					`input-${i}`,
					JSON.stringify({
						attempts: {
							total: i === 0 ? 240 : 0,
							ok: i === 0 ? 239 : 0,
							error: i === 0 ? 1 : 0,
						},
					}),
					startedAt,
					new Date(1_700_000_001_000 + i * 1_000).toISOString(),
				],
			});
			if (statements.length === 200) await flush();
		}
		await flush();
		statements.push({
			sql: "INSERT INTO golden_sets (golden_id, name, version, status, created_at) VALUES (?, ?, 1, 'approved', ?)",
			args: ["golden-volume", "volume-golden", "2026-01-01T00:00:00.000Z"],
		});
		for (let i = 0; i < 120; i++) {
			statements.push({
				sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES (?, ?, ?)",
				args: [
					"golden-volume",
					`item-${String(i).padStart(3, "0")}`,
					JSON.stringify({ item: i }),
				],
			});
		}
		for (let step = 0; step < 120; step++) {
			const stepRowId = `step-row-${step}`;
			statements.push({
				sql: `INSERT INTO steps
					(step_row_id, run_id, step_id, step_type, name, status, input_json, output_json, started_at, finished_at)
					VALUES (?, 'run-0000', ?, 'foreach-item', 'stage', 'success', ?, ?, ?, ?)`,
				args: [
					stepRowId,
					`stage[batch-${String(step).padStart(3, "0")}]`,
					JSON.stringify({ step, blob: "i".repeat(12_000) }),
					JSON.stringify({ step, blob: "o".repeat(12_000) }),
					"2026-01-01T00:00:00.000Z",
					"2026-01-01T00:00:01.000Z",
				],
			});
			for (let attempt = 0; attempt < 2; attempt++) {
				const failed = step === 0 && attempt === 1;
				statements.push({
					sql: `INSERT INTO attempts
						(attempt_id, run_id, step_row_id, stage, item_key, agent_name,
						 model_requested, model_observed, attempt_seq, status, input_json,
						 prompt, model_messages, raw_output, parsed_output, finish_reason,
						 error, error_details_json, usage_json, started_at, duration_ms)
						VALUES (?, 'run-0000', ?, 'stage', ?, 'agent', 'test/model', 'test/model', ?, ?, ?, ?, ?, ?, ?, 'stop', ?, ?, ?, ?, 25)`,
					args: [
						`attempt-${step}-${attempt}`,
						stepRowId,
						`batch-${String(step).padStart(3, "0")}`,
						attempt + 1,
						failed ? "error" : "ok",
						JSON.stringify({ blob: "n".repeat(20_000) }),
						`PROMPT-MARKER-${step}-${attempt}-${"p".repeat(20_000)}`,
						JSON.stringify([{ role: "user", content: "m".repeat(20_000) }]),
						`RAW-ATTEMPT-MARKER-${step}-${attempt}-${"r".repeat(30_000)}`,
						JSON.stringify({ blob: "d".repeat(20_000) }),
						failed ? "synthetic failure" : null,
						failed ? JSON.stringify({ class: "SyntheticError" }) : null,
						JSON.stringify({
							inputTokens: 10,
							outputTokens: 5,
							raw: { cost: 0.0001 },
						}),
						"2026-01-01T00:00:00.000Z",
					],
				});
			}
			if (statements.length >= 200) await flush();
		}
		await flush();
		client.close();

		const port = await availablePort();
		process.chdir(dir);
		process.env.PROBE_DIR = path.join(
			previousCwd,
			"packages/boilerplate/template/probes",
		);
		ui = await startUiServer({ port });
		const get = async (route: string): Promise<string> => {
			const response = await fetch(`http://127.0.0.1:${port}${route}`);
			const html = await response.text();
			assert.equal(response.status, 200, `${route}: ${html.slice(0, 500)}`);
			return html;
		};

		const index = await get("/");
		assert.equal(runRows(index).length, 50);
		assert.equal(count(index, 'class="probe-open"'), 100);
		assert.match(index, /latest 50 of 1,000 matching runs/);
		assert.match(index, /name="probe_q"/);
		assert.match(index, /name="probe"/);
		assert.match(index, /name="status"/);
		assert.match(index, /name="q"/);

		const allRuns = await get("/?runs=all");
		assert.equal(runRows(allRuns).length, 1_000);
		assert.match(allRuns, /Show latest 50/);

		const filtered = await get("/?probe=probe-000&status=done");
		assert.equal(runRows(filtered).length, 50);
		for (const row of runRows(filtered)) {
			assert.match(row, /href="\/probes\/probe-000"/);
			assert.match(
				row,
				/<span class="status-inline [^"]+"><span aria-hidden="true">[^<]*<\/span>done<\/span>/,
			);
		}
		const foundRun = await get("/?q=run-0000");
		assert.equal(runRows(foundRun).length, 1);
		assert.match(foundRun, /run-0000/);
		const injection = await get("/?q=%27%20OR%201%3D1--");
		assert.equal(runRows(injection).length, 0);
		assert.doesNotMatch(injection, /SQLITE_[A-Z]+|SQL error|Error:.*\n\s*at /);

		const foundProbe = await get("/?probe_q=probe-000");
		assert.equal(count(foundProbe, 'class="probe-open"'), 1);
		assert.match(foundProbe, /1\/100/);
		const datasets = await get("/datasets");
		assert.equal(count(datasets, 'class="dataset-row-link"'), 100);
		const foundDataset = await get("/datasets?q=dataset-042.json");
		assert.equal(count(foundDataset, 'class="dataset-row-link"'), 1);
		const datasetDetail = await get("/datasets?path=dataset-042.json");
		assert.equal(runRows(datasetDetail).length, 10);

		const compare = await get("/compare?a=run-0000");
		assert.equal(count(compare, 'class="cmp-pick-row"'), 50);
		assert.match(compare, /latest 50 of 99 candidates/);
		const compareAll = await get("/compare?a=run-0000&candidates=all");
		assert.equal(count(compareAll, 'class="cmp-pick-row"'), 99);
		const compareFound = await get("/compare?a=run-0000&q=run-0001");
		assert.equal(count(compareFound, 'class="cmp-pick-row"'), 1);
		assert.match(compareFound, /run-0001/);

		const golden = await get("/golden/golden-volume");
		assert.equal(count(golden, '<li class="du-list-row golden-entry">'), 100);
		assert.match(golden, /first 100 of 120 matching items/);
		const goldenAll = await get("/golden/golden-volume?items=all");
		assert.equal(
			count(goldenAll, '<li class="du-list-row golden-entry">'),
			120,
		);

		const compact = await get("/runs/run-0000");
		assert.equal(count(compact, '<div class="step" id='), 120);
		assert.equal(count(compact, '<div class="attempt '), 240);
		assert.equal(count(compact, 'class="du-tabs du-tabs-box attempt-tabs"'), 0);
		assert.ok(
			Buffer.byteLength(compact) < 5_000_000,
			`compact HTML was ${Buffer.byteLength(compact)} bytes`,
		);
		assert.doesNotMatch(compact, /RAW-ATTEMPT-MARKER/);
		assert.match(compact, /SyntheticError/);
		assert.match(
			compact,
			/data-drawer-url="\/runs\/run-0000\/attempt\/attempt-0-1\/fragment"/,
		);
		assert.doesNotMatch(compact, /href="#attempt-/);
		const attempt = await get("/runs/run-0000/attempt/attempt-0-0/fragment");
		assert.match(attempt, /RAW-ATTEMPT-MARKER-0-0/);
		assert.match(attempt, /PROMPT-MARKER-0-0/);
		assert.equal(count(attempt, 'class="du-tabs du-tabs-box attempt-tabs"'), 1);
		const full = await get("/runs/run-0000?view=full");
		assert.equal(count(full, 'class="du-tabs du-tabs-box attempt-tabs"'), 240);
	} finally {
		client.close();
		ui?.close();
		process.chdir(previousCwd);
		if (previousProbeDir === undefined) {
			Reflect.deleteProperty(process.env, "PROBE_DIR");
		} else {
			process.env.PROBE_DIR = previousProbeDir;
		}
		rmSync(dir, { recursive: true, force: true });
	}
});
