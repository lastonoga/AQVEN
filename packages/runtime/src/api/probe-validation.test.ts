/**
 * R75 probe DTO validation: GET /api/probes/:id carries the SAME validate
 * the CLI runs (probe-validate.ts) — additive ONLY when issues/warnings
 * exist. Golden SET bindings are checked against the live journal through
 * the API loader (the CLI prints a note instead — no DB there).
 *
 * Fault targets:
 *  - M1 «API skips the validate (DTO never carries issues)» → broken-probe
 *    assertions red;
 *  - M2 «validation leaks onto healthy probes» → byte-identity control red;
 *  - M3 «golden-set loader not wired (note instead of real alignment)» →
 *    set-alignment assertion red.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import { defineWorkflow } from "@aqven/patterns";
import type { ProbeDetail } from "@aqven/shared";
import { z } from "zod";
import { defineProbe } from "../builder";
import { pass } from "../components";
import type { ProbeDefinition } from "../runtime";
import type { ApiContext } from "./context";
import { createApiApp } from "./routes";

const HEALTHY = "probe.healthy";
const BROKEN = "probe.broken";
const SET_BOUND = "probe.set-bound";

function healthyDef(id: string): ProbeDefinition {
	return {
		id,
		version: 1,
		content: () => ({
			agents: [{ instructions: "do it", model: "model-v1" }],
			checks: [{ name: "nonempty" }],
		}),
	};
}

function brokenDef(): ProbeDefinition {
	return {
		id: BROKEN,
		version: 1,
		content: () => ({
			agents: [{ instructions: "do it", model: "" }],
			checks: [],
		}),
	};
}

function setBoundDef(): ProbeDefinition {
	return {
		id: SET_BOUND,
		version: 1,
		content: () => ({
			agents: [{ instructions: "do it", model: "m" }],
			checks: [{ name: "nonempty" }],
		}),
		stability: {
			items: () => [],
			fields: { name: "normalized", kind: "exact" },
			compare: { name: {}, kind: {} },
		},
		golden: { set: "validation-golden" },
	};
}

async function fixture() {
	const root = mkdtempSync(path.join(tmpdir(), "api-probe-validation-"));
	const dbUrl = `file:${path.join(root, "platform.db")}`;
	const writer = await createPlatformDb(dbUrl);
	// An approved golden set whose item LACKS the declared compare field
	// "kind" — the default adapter keeps name only (2026-11-21 defect shape).
	await writer.execute({
		sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('gs-1', 'validation-golden', 1, 'approved')",
	});
	await writer.execute({
		sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('gs-1', '0', ?)",
		args: [JSON.stringify({ name: "Zone A", kind: "pool" })],
	});
	writer.close();
	const client = await createPlatformReadDb(dbUrl);
	const ctx: ApiContext = {
		client,
		probes: new Map([
			[HEALTHY, { definition: healthyDef(HEALTHY), dir: "h" }],
			[BROKEN, { definition: brokenDef(), dir: "b" }],
			[SET_BOUND, { definition: setBoundDef(), dir: "s" }],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl,
	};
	return { ctx, app: createApiApp(ctx), close: () => client.close() };
}

async function probeOf(
	app: ReturnType<typeof createApiApp>,
	id: string,
): Promise<{ body: string; detail: ProbeDetail }> {
	const res = await app.request(`/api/probes/${id}`);
	assert.equal(res.status, 200);
	const body = await res.text();
	return { body, detail: JSON.parse(body) as ProbeDetail };
}

test("M2 target: healthy probe DTO carries NO validation key (byte-identical)", async () => {
	const f = await fixture();
	try {
		const { body, detail } = await probeOf(f.app, HEALTHY);
		assert.ok(!body.includes('"validation"'));
		assert.equal(detail.validation, undefined);
	} finally {
		f.close();
	}
});

test("modern defineProbe with stability.fields (no compare) surfaces golden-alignment and checks-declared in DTO", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "api-probe-modern-"));
	const dbUrl = `file:${path.join(root, "platform.db")}`;
	const writer = await createPlatformDb(dbUrl);
	await writer.execute({
		sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('gs-m', 'modern-golden', 1, 'approved')",
	});
	await writer.execute({
		sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('gs-m', '0', ?)",
		args: [JSON.stringify({ name: "Alpha" })],
	});
	writer.close();
	const client = await createPlatformReadDb(dbUrl);
	const wf = defineWorkflow({
		id: "probe.modern-fields",
		input: z.object({ datasetPath: z.string() }),
		result: z.object({ items: z.array(z.string()) }),
		inferences: {},
		build: (_deps, { chain }) => chain,
	});
	const modernMissingChecks = defineProbe({
		version: 1,
		workflow: wf,
		stability: {
			items: () => [],
			fields: { name: "normalized", category: "exact" },
		},
		golden: {
			set: "modern-golden",
			adapt: (p: { name?: string }) => ({ name: p.name ?? "" }),
		},
	});
	const modernWfHealthy = defineWorkflow({
		id: "probe.modern-healthy",
		input: z.object({ datasetPath: z.string() }),
		result: z.object({ items: z.array(z.string()) }),
		inferences: {},
		build: (_deps, { chain }) => chain,
	});
	const modernHealthy = defineProbe({
		version: 1,
		workflow: modernWfHealthy,
		prepareInput: async () => ({ datasetPath: "x" }),
		evaluate: {
			checks: [{ name: "ok", run: () => pass() }],
			metrics: [{ name: "count", primary: true, run: () => 1 }],
		},
	});
	const ctx: ApiContext = {
		client,
		probes: new Map([
			["probe.modern-fields", { definition: modernMissingChecks, dir: "mf" }],
			["probe.modern-healthy", { definition: modernHealthy, dir: "mh" }],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl,
	};
	const app = createApiApp(ctx);
	try {
		const broken = await probeOf(app, "probe.modern-fields");
		assert.ok(broken.detail.validation);
		const codes = broken.detail.validation.issues.map((i) => i.code);
		assert.ok(codes.includes("evaluate-contract"));
		assert.ok(codes.includes("golden-alignment"));

		const healthy = await probeOf(app, "probe.modern-healthy");
		assert.equal(healthy.detail.validation, undefined);
	} finally {
		client.close();
	}
});

test("M1 target: broken probe DTO carries the exact CLI issues with path/section", async () => {
	const f = await fixture();
	try {
		const { detail } = await probeOf(f.app, BROKEN);
		assert.ok(detail.validation, "broken probe must carry validation");
		assert.deepEqual(detail.validation.warnings, []);
		assert.deepEqual(
			detail.validation.issues.map((i) => `${i.code}: ${i.message}`),
			[
				"content-hash-coverage: agent[0] has no model",
				"evaluate-contract: probe declares no checks — the run can pass vacuously",
			],
		);
		assert.equal(detail.validation.issues[0].path, "content.agents[0].model");
		assert.equal(detail.validation.issues[0].section, "pipeline");
		assert.equal(detail.validation.issues[1].section, "checks");
	} finally {
		f.close();
	}
});

test("modern defineProbe with stability.fields (no compare) surfaces golden-alignment and checks-declared in DTO", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "api-probe-modern-"));
	const dbUrl = `file:${path.join(root, "platform.db")}`;
	const writer = await createPlatformDb(dbUrl);
	await writer.execute({
		sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('gs-m', 'modern-golden', 1, 'approved')",
	});
	await writer.execute({
		sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('gs-m', '0', ?)",
		args: [JSON.stringify({ name: "Alpha" })],
	});
	writer.close();
	const client = await createPlatformReadDb(dbUrl);
	const wf = defineWorkflow({
		id: "probe.modern-fields",
		input: z.object({ datasetPath: z.string() }),
		result: z.object({ items: z.array(z.string()) }),
		inferences: {},
		build: (_deps, { chain }) => chain,
	});
	const modernMissingChecks = defineProbe({
		version: 1,
		workflow: wf,
		stability: {
			items: () => [],
			fields: { name: "normalized", category: "exact" },
		},
		golden: {
			set: "modern-golden",
			adapt: (p: { name?: string }) => ({ name: p.name ?? "" }),
		},
	});
	const modernWfHealthy = defineWorkflow({
		id: "probe.modern-healthy",
		input: z.object({ datasetPath: z.string() }),
		result: z.object({ items: z.array(z.string()) }),
		inferences: {},
		build: (_deps, { chain }) => chain,
	});
	const modernHealthy = defineProbe({
		version: 1,
		workflow: modernWfHealthy,
		prepareInput: async () => ({ datasetPath: "x" }),
		evaluate: {
			checks: [{ name: "ok", run: () => pass() }],
			metrics: [{ name: "count", primary: true, run: () => 1 }],
		},
	});
	const ctx: ApiContext = {
		client,
		probes: new Map([
			["probe.modern-fields", { definition: modernMissingChecks, dir: "mf" }],
			["probe.modern-healthy", { definition: modernHealthy, dir: "mh" }],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl,
	};
	const app = createApiApp(ctx);
	try {
		const broken = await probeOf(app, "probe.modern-fields");
		assert.ok(broken.detail.validation);
		const codes = broken.detail.validation.issues.map((i) => i.code);
		assert.ok(codes.includes("evaluate-contract"));
		assert.ok(codes.includes("golden-alignment"));

		const healthy = await probeOf(app, "probe.modern-healthy");
		assert.equal(healthy.detail.validation, undefined);
	} finally {
		client.close();
	}
});

test("M3 target: golden SET alignment is checked against the live journal (not a note)", async () => {
	const f = await fixture();
	try {
		const { detail } = await probeOf(f.app, SET_BOUND);
		assert.ok(detail.validation, "set-bound probe must carry alignment issues");
		const alignment = detail.validation.issues.filter(
			(i) => i.code === "golden-alignment",
		);
		assert.equal(alignment.length, 1);
		assert.ok(alignment[0].message.includes('has no compare field "kind"'));
		assert.equal(alignment[0].section, "golden");
		assert.equal(alignment[0].path, "golden.set");
	} finally {
		f.close();
	}
});

test("modern defineProbe with stability.fields (no compare) surfaces golden-alignment and checks-declared in DTO", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "api-probe-modern-"));
	const dbUrl = `file:${path.join(root, "platform.db")}`;
	const writer = await createPlatformDb(dbUrl);
	await writer.execute({
		sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('gs-m', 'modern-golden', 1, 'approved')",
	});
	await writer.execute({
		sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('gs-m', '0', ?)",
		args: [JSON.stringify({ name: "Alpha" })],
	});
	writer.close();
	const client = await createPlatformReadDb(dbUrl);
	const wf = defineWorkflow({
		id: "probe.modern-fields",
		input: z.object({ datasetPath: z.string() }),
		result: z.object({ items: z.array(z.string()) }),
		inferences: {},
		build: (_deps, { chain }) => chain,
	});
	const modernMissingChecks = defineProbe({
		version: 1,
		workflow: wf,
		stability: {
			items: () => [],
			fields: { name: "normalized", category: "exact" },
		},
		golden: {
			set: "modern-golden",
			adapt: (p: { name?: string }) => ({ name: p.name ?? "" }),
		},
	});
	const modernWfHealthy = defineWorkflow({
		id: "probe.modern-healthy",
		input: z.object({ datasetPath: z.string() }),
		result: z.object({ items: z.array(z.string()) }),
		inferences: {},
		build: (_deps, { chain }) => chain,
	});
	const modernHealthy = defineProbe({
		version: 1,
		workflow: modernWfHealthy,
		prepareInput: async () => ({ datasetPath: "x" }),
		evaluate: {
			checks: [{ name: "ok", run: () => pass() }],
			metrics: [{ name: "count", primary: true, run: () => 1 }],
		},
	});
	const ctx: ApiContext = {
		client,
		probes: new Map([
			["probe.modern-fields", { definition: modernMissingChecks, dir: "mf" }],
			["probe.modern-healthy", { definition: modernHealthy, dir: "mh" }],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl,
	};
	const app = createApiApp(ctx);
	try {
		const broken = await probeOf(app, "probe.modern-fields");
		assert.ok(broken.detail.validation);
		const codes = broken.detail.validation.issues.map((i) => i.code);
		assert.ok(codes.includes("evaluate-contract"));
		assert.ok(codes.includes("golden-alignment"));

		const healthy = await probeOf(app, "probe.modern-healthy");
		assert.equal(healthy.detail.validation, undefined);
	} finally {
		client.close();
	}
});
