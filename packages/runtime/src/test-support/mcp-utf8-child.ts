import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { SimulationError } from "../errors";
import { type JournalCommand, executeJournalCommand } from "../journal-read";
import { createPlatformMcpServer } from "../mcp";

const dbUrl = process.argv[2];
if (!dbUrl) throw new SimulationError("dbUrl argument is required");

const server = createPlatformMcpServer({ dbUrl });
const client = new Client({ name: "utf8-probe", version: "1.0.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
await client.connect(clientTransport);

async function tool(name: string, args: Record<string, unknown>) {
	const result = await client.callTool({ name, arguments: args });
	const block = result.content?.[0];
	assert.equal(block?.type, "text");
	assert.equal(result.isError, undefined, block.text);
	return JSON.parse(block.text);
}

async function command(
	name: JournalCommand,
	positionals: string[],
	flags: Record<string, string>,
) {
	const output: string[] = [];
	const code = await executeJournalCommand(
		name,
		{ positionals, flags: new Map(Object.entries(flags)) },
		{ dbUrl, log: (line) => output.push(line) },
	);
	assert.equal(code, 0);
	assert.equal(output.length, 1);
	return JSON.parse(output[0] as string);
}

try {
	const attemptRaw = await tool("aqven_attempt_content", {
		attemptId: "attempt-mcp-0001",
		field: "raw",
		offset: 0,
		limit: 3,
	});
	const attemptParsed = await tool("aqven_attempt_content", {
		attemptId: "attempt-mcp-0001",
		field: "parsed",
		offset: 0,
		limit: 3,
	});
	const artifact = await tool("aqven_artifact_get", {
		runId: "run-mcp-0001",
		name: "result",
		offset: 0,
		limit: 3,
	});
	const runInput = await command("run", ["run-mcp-0001"], {
		"--input": "true",
		"--json": "true",
	});
	const definition = await command("definition", ["hash-mcp"], {
		"--content": "true",
		"--json": "true",
	});
	const step = await command("step", ["step-mcp"], {
		"--input": "true",
		"--json": "true",
	});
	console.log(
		JSON.stringify({
			attemptRaw,
			attemptParsed,
			artifact,
			runInput,
			definition,
			step,
		}),
	);
} finally {
	await client.close();
	await server.close();
}
