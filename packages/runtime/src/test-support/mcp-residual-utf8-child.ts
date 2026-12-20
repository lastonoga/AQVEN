import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { SimulationError } from "../errors";
import { createPlatformMcpServer } from "../mcp";

const [dbUrl, selectorArg] = process.argv.slice(2);
if (!dbUrl || !selectorArg) {
	throw new SimulationError("dbUrl and selectors are required");
}
const selectors = selectorArg === "none" ? [] : selectorArg.split(",");
const server = createPlatformMcpServer({ dbUrl });
const client = new Client({ name: "residual-utf8-probe", version: "1.0.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
await client.connect(clientTransport);
try {
	const result = await client.callTool({
		name: "aqven_run_get",
		arguments: { runId: "run-mcp-0001", selectors },
	});
	console.log(JSON.stringify(result));
} finally {
	await client.close();
	await server.close();
}
