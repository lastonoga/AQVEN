/**
 * Extract REAL journal/report data for the studio mock layer (Phase A,
 * owner decision §8.1: base snapshot = 100% real data).
 *
 * READ-ONLY: sqlite3 CLI with `file:.aqven/platform.db?mode=ro` — no runs,
 * no stabilize, no recompute, no writes to the DB. Output:
 *   packages/studio/src/mocks/real-data.json   (structured real data)
 *   packages/studio/src/mocks/real-blobs.json  (large texts, deduped by sha1)
 *
 * Run from the repo root: node packages/studio/scripts/extract-real-data.mjs
 * Re-run whenever the journal changes; fixtures.ts consumes the JSON as-is.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deriveExtractedHeadline } from "./extract-headline.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DB = `file:${resolve(ROOT, ".aqven/platform.db")}?mode=ro`;
const OUT = resolve(ROOT, "packages/studio/src/mocks");

const sql = (q) =>
	JSON.parse(
		execFileSync("sqlite3", ["-json", DB, q], {
			maxBuffer: 256 * 1024 * 1024,
		}).toString() || "[]",
	);
const sql1 = (q) => sql(q)[0] ?? null;
const j = (s) => (s == null ? null : JSON.parse(s));

/* ---------- blob store (dedup large texts by content hash) ---------- */
const blobs = {};
const blob = (text) => {
	if (text == null) return null;
	const h = createHash("sha1").update(text).digest("hex").slice(0, 16);
	if (!(h in blobs)) blobs[h] = text;
	return h;
};

const RUN_A = "a1a74ab5-0a79-4e09-9534-d6ec922f888e";
const RUN_B = "61751aa0-c5c4-403a-a870-eb80fd745928";
const RUN_C = "90c620f2-a8f1-4c0b-acec-df7f6007325f";
const MX10 = "stab-zone.clean-dedup-2026-11-231835";
const MX3 = "stab-zone.clean-dedup-2026-11-232109";
const PROBE = "zone.clean-dedup";

/* ---------- runs (ALL probes) + per-run aggregates ---------- */
const runsRaw = sql("SELECT * FROM runs ORDER BY started_at DESC");
const metricsRaw = sql("SELECT run_id, name, value_json FROM metrics");
const checksRaw = sql("SELECT run_id, name, status, details_json FROM checks");
const attAgg = sql(`
	SELECT run_id,
		count(*) AS total,
		sum(status='ok') AS ok,
		sum(status='retried') AS retried,
		sum(status='error') AS error,
		coalesce(sum(json_extract(usage_json,'$.raw.cost')),0) AS cost,
		coalesce(sum(json_extract(usage_json,'$.inputTokens')),0) AS tin,
		coalesce(sum(json_extract(usage_json,'$.outputTokens')),0) AS tout
	FROM attempts GROUP BY run_id`);
const aggBy = Object.fromEntries(attAgg.map((a) => [a.run_id, a]));
const metricsBy = Object.create(null);
for (const m of metricsRaw) {
	if (!metricsBy[m.run_id]) metricsBy[m.run_id] = Object.create(null);
	metricsBy[m.run_id][m.name] = j(m.value_json);
}
const checksBy = {};
for (const c of checksRaw) {
	if (!checksBy[c.run_id]) checksBy[c.run_id] = [];
	checksBy[c.run_id].push({
		name: c.name,
		status: c.status,
		details: j(c.details_json),
	});
}

/* run_golden coverage: only persisted reports are truth (65/68, not live). */
const rgRows = sql(
	"SELECT scope_id, probe_id, computed_at, fingerprint, report_json FROM stability_reports WHERE report_kind='run_golden'",
);
const runGolden = {};
for (const r of rgRows)
	runGolden[r.scope_id] = {
		probeId: r.probe_id,
		computedAt: r.computed_at,
		fingerprint: r.fingerprint,
		report: j(r.report_json),
	};

const PROBE_IDS = [
	...new Set([
		...runsRaw.map((r) => r.probe_id),
		...sql(
			"SELECT DISTINCT id AS probe_id FROM definitions WHERE kind='probe'",
		).map((r) => r.probe_id),
	]),
].sort();

const runs = runsRaw.map((r) => {
	const metrics = metricsBy[r.run_id] ?? {};
	const checks = checksBy[r.run_id] ?? [];
	const agg = aggBy[r.run_id];
	const rg = runGolden[r.run_id];
	return {
		id: r.run_id,
		probeId: r.probe_id,
		probeHash: r.probe_hash,
		kind: r.kind,
		status: r.status,
		datasetRef: r.dataset_ref,
		matrixId: r.matrix_id,
		variant: j(r.variant_json),
		modelRequested: r.model_requested,
		policy: j(r.resolved_policy_json),
		stats: j(r.stats_json),
		error: r.error,
		startedAt: r.started_at,
		finishedAt: r.finished_at,
		inputHash: r.input_hash,
		gitSha: r.git_sha,
		attempts: agg
			? { ok: agg.ok, total: agg.total, retried: agg.retried, error: agg.error }
			: { ok: 0, total: 0, retried: 0, error: 0 },
		/* cost from attempts — stats_json.usage.cost is 0 (known writer defect). */
		costUsd: agg ? agg.cost : 0,
		tokensIn: agg ? agg.tin : 0,
		tokensOut: agg ? agg.tout : 0,
		metrics,
		checks,
		headline: deriveExtractedHeadline(metrics),
		coverage: rg
			? { matched: rg.report.totals.matched, total: rg.report.totals.golden }
			: null,
	};
});

/* ---------- full detail for the two showcase runs ---------- */
const runDetails = {};
for (const id of [RUN_A, RUN_B]) {
	const steps = sql(
		`SELECT * FROM steps WHERE run_id='${id}' ORDER BY started_at`,
	).map((s) => ({
		id: s.step_id,
		type: s.step_type,
		name: s.name,
		status: s.status,
		startedAt: s.started_at,
		finishedAt: s.finished_at,
		error: s.error,
		inputBlob: blob(s.input_json),
		outputBlob: blob(s.output_json),
	}));
	const attempts = sql(
		`SELECT * FROM attempts WHERE run_id='${id}' ORDER BY attempt_seq`,
	).map((a) => ({
		id: a.attempt_id,
		seq: a.attempt_seq,
		stage: a.stage,
		itemKey: a.item_key,
		stepRowId: a.step_row_id,
		agent: a.agent_name,
		modelRequested: a.model_requested,
		modelObserved: a.model_observed,
		provider: a.provider_observed,
		status: a.status,
		finishReason: a.finish_reason,
		durationMs: a.duration_ms,
		startedAt: a.started_at,
		usage: j(a.usage_json),
		error: a.error,
		errorDetails: j(a.error_details_json),
		promptBlob: blob(a.prompt),
		rawBlob: blob(a.raw_output),
		parsedBlob: blob(a.parsed_output),
	}));
	const events = sql(
		`SELECT type, payload_json, created_at FROM run_events WHERE run_id='${id}' ORDER BY event_id`,
	).map((e) => ({
		at: e.created_at,
		type: e.type,
		payload: j(e.payload_json),
	}));
	const notes = sql(
		`SELECT kind, text, created_at FROM run_notes WHERE run_id='${id}' ORDER BY created_at`,
	).map((n) => ({ kind: n.kind, text: n.text, at: n.created_at }));
	const artifacts = sql(
		`SELECT name, json FROM artifacts WHERE run_id='${id}'`,
	);
	const input = sql1(`SELECT input_json FROM run_inputs WHERE run_id='${id}'`);
	runDetails[id] = {
		steps,
		attempts,
		events,
		notes,
		files: artifacts.map((a) => a.name),
		resultBlob: blob(artifacts.find((a) => a.name === "result")?.json ?? null),
		inputBlob: blob(input?.input_json ?? null),
	};
}

/* ---------- matrices (full persisted payload) ---------- */
const matrices = {};
for (const id of [MX10, MX3]) {
	const r = sql1(
		`SELECT computed_at, fingerprint, report_json FROM stability_reports WHERE scope_id='${id}'`,
	);
	matrices[id] = {
		computedAt: r.computed_at,
		fingerprint: r.fingerprint,
		payload: j(r.report_json),
	};
}

/* ---------- definitions: real hashes of every probe (zone: 25) ---------- */
const otherProbeDefs = {};
const definitionsByProbe = {};
for (const pid of PROBE_IDS) {
	const ds = sql(
		`SELECT hash, version, created_at, content_json FROM definitions WHERE id='${pid}' AND kind='probe' ORDER BY created_at ASC`,
	);
	definitionsByProbe[pid] = ds.map((d, i) => {
		const content = j(d.content_json);
		let changes = "initial import";
		if (i > 0) {
			const prev = j(ds[i - 1].content_json);
			const keys = [
				...new Set([...Object.keys(prev), ...Object.keys(content)]),
			];
			const changed = keys.filter(
				(k) => JSON.stringify(prev[k]) !== JSON.stringify(content[k]),
			);
			changes =
				changed.length > 0
					? `changed: ${changed.join(", ")}`
					: "content identical (re-hash)";
		}
		return {
			hash: d.hash,
			version: d.version,
			createdAt: d.created_at,
			changes,
			content,
		};
	});
	const d = ds[ds.length - 1];
	if (d)
		otherProbeDefs[pid] = {
			hash: d.hash,
			version: d.version,
			createdAt: d.created_at,
			content: j(d.content_json),
		};
}

/* ---------- golden sets / items / verdicts (real test set) ---------- */
const goldenSet = {
	sets: sql("SELECT * FROM golden_sets"),
	items: sql("SELECT * FROM golden_items").map((i) => ({
		...i,
		payload: j(i.payload_json),
	})),
	verdicts: sql("SELECT * FROM verdicts").map((v) => ({
		...v,
		correction: j(v.correction_json),
		candidate: j(v.candidate_json),
	})),
};

/* ---------- dataset catalog: DISTINCT refs + real usage counts ---------- */
const datasets = sql(`
	SELECT dataset_ref AS ref, count(*) AS runs, count(DISTINCT probe_id) AS probes,
		max(started_at) AS lastUsed, group_concat(DISTINCT probe_id) AS probeIds
	FROM runs GROUP BY dataset_ref ORDER BY runs DESC`);

/* previews from the REAL files where they exist (loadDatasetPreview mechanic) */
const datasetPreviews = {};
for (const d of datasets) {
	const abs = resolve(ROOT, d.ref);
	if (!existsSync(abs)) {
		datasetPreviews[d.ref] = { exists: false };
		continue;
	}
	const text = readFileSync(abs, "utf8");
	let parsed = null;
	try {
		parsed = JSON.parse(text);
	} catch {
		/* non-JSON source */
	}
	const items = Array.isArray(parsed)
		? parsed.length
		: Array.isArray(parsed?.items)
			? parsed.items.length
			: Array.isArray(parsed?.zones)
				? parsed.zones.length
				: Array.isArray(parsed?.mentions)
					? parsed.mentions.length
					: Array.isArray(parsed?.preview)
						? parsed.preview.length
						: Array.isArray(parsed?.batchResults)
							? parsed.batchResults.reduce(
									(s, b) => s + (b?.output?.mentions?.length ?? 0),
									0,
								)
							: Array.isArray(parsed?.pages)
								? parsed.pages.length
								: null;
	const fields =
		parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? Object.keys(parsed)
			: [];
	datasetPreviews[d.ref] = {
		exists: true,
		bytes: statSync(abs).size,
		structure: { items, fields, source: d.ref },
		jsonBlob: parsed != null ? blob(text) : null,
	};
}

/* ---------- probe rollups + cost of latest 12 done (from attempts) ---------- */
const probeStats = {};
for (const pid of PROBE_IDS) {
	const rs = runs.filter((r) => r.probeId === pid);
	const done = rs.filter((r) => r.status === "done");
	const latest12 = done.slice(0, 12);
	probeStats[pid] = {
		runs: rs.length,
		done: done.length,
		error: rs.filter((r) => r.status === "error").length,
		aborted: rs.filter((r) => r.status === "aborted").length,
		running: rs.filter((r) => r.status === "running").length,
		evaluating: rs.filter((r) => r.status === "evaluating").length,
		costLatest12Done: latest12.reduce((a, r) => a + r.costUsd, 0),
		versions: sql1(
			`SELECT count(*) AS n FROM definitions WHERE id='${pid}' AND kind='probe'`,
		).n,
		latestRun: rs[0]
			? { id: rs[0].id, status: rs[0].status, startedAt: rs[0].startedAt }
			: null,
	};
}

/* smoke gate: latest smoke for the CURRENT probe hash */
const definitions = definitionsByProbe[PROBE];
const currentHash = definitions[definitions.length - 1].hash;
const latestSmoke = sql1(
	`SELECT run_id, status, started_at, probe_hash FROM runs WHERE probe_hash='${currentHash}' AND kind='smoke' AND status='done' ORDER BY started_at DESC LIMIT 1`,
);

/* golden binding file (file-first, real content) */
const goldenFile = JSON.parse(
	readFileSync(
		resolve(ROOT, "example/datasets/golden/zone-clean-dedup-golden.json"),
		"utf8",
	),
);

/* ---------- journal metadata for ALL runs (steps statuses, events, notes) ---------- */
const stepsMeta = {};
for (const s of sql(
	"SELECT run_id, step_id, step_type, status, started_at, finished_at FROM steps ORDER BY started_at",
)) {
	if (!stepsMeta[s.run_id]) stepsMeta[s.run_id] = [];
	stepsMeta[s.run_id].push({
		id: s.step_id,
		type: s.step_type,
		status: s.status,
		startedAt: s.started_at,
		finishedAt: s.finished_at,
	});
}
const eventsByRun = {};
for (const e of sql(
	"SELECT run_id, type, payload_json, created_at FROM run_events ORDER BY event_id",
)) {
	const payload = j(e.payload_json);
	/* allowed_sets carries the FULL id lists (~10 MB across runs); the UI only
	   renders counts — project to counts (faithful display projection, the full
	   lists stay in the journal). */
	if (e.type === "allowed_sets" && payload?.sets) {
		payload.sets = Object.fromEntries(
			Object.entries(payload.sets).map(([k, v]) => [
				k,
				Array.isArray(v) ? v.length : v,
			]),
		);
		payload.setsProjection = "counts";
	}
	if (!eventsByRun[e.run_id]) eventsByRun[e.run_id] = [];
	eventsByRun[e.run_id].push({
		at: e.created_at,
		type: e.type,
		payload,
	});
}
const notesByRun = {};
for (const n of sql(
	"SELECT run_id, kind, text, created_at FROM run_notes ORDER BY created_at",
)) {
	if (!notesByRun[n.run_id]) notesByRun[n.run_id] = [];
	notesByRun[n.run_id].push({
		kind: n.kind,
		text: n.text,
		at: n.created_at,
	});
}

/* ---------- probe-level schemas (R47): input persisted, output from real result ---------- */
const schemaOf = (v) => {
	if (v === null) return { type: "null" };
	if (Array.isArray(v))
		return { type: "array", items: v.length > 0 ? schemaOf(v[0]) : {} };
	if (typeof v === "object") {
		const es = Object.entries(v);
		return {
			type: "object",
			properties: Object.fromEntries(es.map(([k, x]) => [k, schemaOf(x)])),
			required: es.map(([k]) => k),
		};
	}
	return { type: typeof v };
};
const resultA = j(
	sql1(`SELECT json FROM artifacts WHERE run_id='${RUN_A}' AND name='result'`)
		.json,
);
const resultB = j(
	sql1(`SELECT json FROM artifacts WHERE run_id='${RUN_B}' AND name='result'`)
		.json,
);
const probeSchemas = {
	input: definitions[definitions.length - 1].content.workflow?.input ?? null,
	output: schemaOf(resultA),
};

/* full structural result-diff count (no cap — owner rule 2026-11-23) */
const diffCount = (a, b) => {
	if (a === b) return 0;
	if (a == null || b == null || typeof a !== typeof b) return 1;
	if (typeof a !== "object") return a === b ? 0 : 1;
	if (Array.isArray(a) !== Array.isArray(b)) return 1;
	if (Array.isArray(a)) {
		let n = Math.abs(a.length - b.length);
		for (let i = 0; i < Math.min(a.length, b.length); i++)
			n += diffCount(a[i], b[i]);
		return n;
	}
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	let n = 0;
	for (const k of keys) n += diffCount(a[k], b[k]);
	return n;
};
const compareDerived = { resultDiffCount: diffCount(resultA, resultB) };

/* step statuses for matrix runs (stepStatuses heatmap) + real io schemas */
const matrixSteps = {};
for (const mid of [MX10, MX3]) {
	for (const r of runsRaw.filter((x) => x.matrix_id === mid)) {
		matrixSteps[r.run_id] = sql(
			`SELECT step_id, status FROM steps WHERE run_id='${r.run_id}' ORDER BY started_at`,
		).map((s) => ({ id: s.step_id, status: s.status }));
	}
}
const stepSchemas = {};
for (const s of sql(
	`SELECT step_id, input_json, output_json FROM steps WHERE run_id='${RUN_A}' ORDER BY started_at`,
)) {
	stepSchemas[s.step_id] = {
		input: schemaOf(j(s.input_json)),
		output: schemaOf(j(s.output_json)),
	};
}

/* ---------- write ---------- */
const data = {
	asOf: new Date().toISOString(),
	probeId: PROBE,
	currentHash,
	runs,
	runDetails,
	runGolden,
	matrices,
	definitionsByProbe,
	otherProbeDefs,
	goldenSet,
	datasets,
	datasetPreviews,
	probeStats,
	probeSchemas,
	compareDerived,
	matrixSteps,
	stepSchemas,
	stepsMeta,
	eventsByRun,
	notesByRun,
	smokeGate: latestSmoke
		? {
				id: latestSmoke.run_id,
				status: latestSmoke.status,
				at: latestSmoke.started_at,
				probeHash: latestSmoke.probe_hash,
			}
		: null,
	goldenFile,
};
writeFileSync(resolve(OUT, "real-data.json"), JSON.stringify(data));
writeFileSync(resolve(OUT, "real-blobs.json"), JSON.stringify(blobs));
const mb = (n) => (n / 1024 / 1024).toFixed(2);
console.log(
	`real-data.json ${mb(statSync(resolve(OUT, "real-data.json")).size)} MB, real-blobs.json ${mb(statSync(resolve(OUT, "real-blobs.json")).size)} MB (${Object.keys(blobs).length} unique blobs)`,
);
console.log(
	`runs ${runs.length}, definitions ${definitions.length}, matrices ${Object.keys(matrices).length}, runGolden ${Object.keys(runGolden).length}`,
);
