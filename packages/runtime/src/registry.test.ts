import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { discoverProbes } from "./registry";

function writeProbe(dir: string, agentModel: string): void {
	mkdirSync(dir, { recursive: true });
	// Одинаковый код пробы; различается ТОЛЬКО конфиг агента в инференсе.
	writeFileSync(
		path.join(dir, "probe.ts"),
		`export const probe = {
  id: "t.hash",
  version: 1,
  build: () => ({ run: async () => ({ result: {} }) }),
  inferences: {
    llm: {
      agent: {
        name: "llm",
        instructions: "x",
        model: ${JSON.stringify(agentModel)},
      },
      prompt: () => "hi",
      output: {},
    },
  },
};
`,
	);
}

test("probe_hash includes the materialized agent config: model change rehashes, same config rehashes identically", async () => {
	const rootA = mkdtempSync(path.join(tmpdir(), "reg-a-"));
	const rootB = mkdtempSync(path.join(tmpdir(), "reg-b-"));
	const rootC = mkdtempSync(path.join(tmpdir(), "reg-c-"));
	writeProbe(path.join(rootA, "t-hash"), "model/a");
	writeProbe(path.join(rootB, "t-hash"), "model/b");
	writeProbe(path.join(rootC, "t-hash"), "model/a");

	const a = await discoverProbes(rootA);
	const b = await discoverProbes(rootB);
	const c = await discoverProbes(rootC);
	const hashA = a.probes.get("t.hash")?.definition.sourceHash;
	const hashB = b.probes.get("t.hash")?.definition.sourceHash;
	const hashC = c.probes.get("t.hash")?.definition.sourceHash;

	assert.ok(hashA && hashB && hashC);
	assert.notEqual(hashA, hashB, "agent model change must rehash the probe");
	assert.equal(hashA, hashC, "identical sources+config must hash identically");
});
