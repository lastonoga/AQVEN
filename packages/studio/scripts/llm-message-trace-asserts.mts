import assert from "node:assert/strict";
import { test } from "node:test";
import { type ComponentType, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const vite = await createServer({
	root: new URL("..", import.meta.url).pathname,
	configFile: new URL("../vite.config.ts", import.meta.url).pathname,
	server: { middlewareMode: true },
	appType: "custom",
	logLevel: "silent",
});
const StepsTab = await vite.ssrLoadModule("/src/features/run/steps-tab.tsx");
await vite.close();

const textOf = (html: string) =>
	html
		.replace(/<[^>]+>/g, "")
		.replaceAll("&quot;", '"')
		.replaceAll("&#x27;", "'")
		.replaceAll("&amp;", "&");

const render = (value: unknown) => {
	const LlmMessageTrace = (
		StepsTab as unknown as {
			LlmMessageTrace?: ComponentType<{ data: unknown }>;
		}
	).LlmMessageTrace;
	assert.ok(
		LlmMessageTrace,
		"Attempt drawer exposes a real model-message trace renderer",
	);
	return renderToStaticMarkup(
		createElement(LlmMessageTrace, { data: value }),
	).replace(/<!-- -->/g, "");
};

test("model input preserves message order and roles, including unknown roles", () => {
	const html = render([
		{ role: "system", content: "Return structured output only." },
		{
			role: "user",
			content: [{ type: "text", text: "Review the supplied evidence." }],
		},
		{ role: "future_role", content: "Keep this raw role visible." },
	]);

	for (const expected of [
		"Model input (3 messages)",
		"Message 1",
		"system",
		"Return structured output only.",
		"Message 2",
		"user",
		"Review the supplied evidence.",
		"Message 3",
		"future_role",
		"Keep this raw role visible.",
	]) {
		assert.ok(html.includes(expected), `trace renders ${expected}`);
	}
	assert.ok(
		html.indexOf("Return structured output only.") <
			html.indexOf("Review the supplied evidence.") &&
			html.indexOf("Review the supplied evidence.") <
				html.indexOf("Keep this raw role visible."),
		"messages stay in their journaled order",
	);
});

test("JSON text inside a message is shown as structured JSON, not escaped raw text", () => {
	const html = render([
		{
			role: "assistant",
			content: [
				{
					type: "text",
					text: '{"approved":false,"issues":[{"kind":"wrongMerge"}]}',
				},
			],
		},
	]);

	assert.ok(html.includes("JSON content"), "JSON payload is labelled");
	const text = textOf(html);
	assert.ok(text.includes('"approved": false'));
	assert.ok(text.includes('"wrongMerge"'));
	assert.ok(
		!html.includes("{\\&quot;approved\\&quot;") &&
			!html.includes('{\\"approved\\"'),
		"the original JSON string is not shown as one escaped line",
	);
});

test("message and content-part metadata remains accessible without fabricated content", () => {
	const html = render([
		{
			role: "tool",
			tool_call_id: "c1",
			providerOptions: { p: 1 },
			content: [{ type: "text", text: "ok", providerOptions: { q: 2 } }],
		},
	]);
	const text = textOf(html);
	for (const expected of [
		"tool_call_id",
		"c1",
		"providerOptions",
		'"p": 1',
		'"q": 2',
	]) {
		assert.ok(text.includes(expected), `message payload preserves ${expected}`);
	}

	const noContent = render([{ role: "assistant", name: "writer" }]);
	assert.ok(textOf(noContent).includes("writer"));
	assert.ok(
		!textOf(noContent).includes("Content\nnull"),
		"missing content is not fabricated as Content: null",
	);
	assert.ok(render([{ role: 7007, content: "x" }]).includes("7007"));
});

test("JSON text formatting preserves big integers and duplicate keys exactly", () => {
	const html = render([
		{
			role: "assistant",
			content: '{"id":9007199254740993,"decision":"keep","decision":"drop"}',
		},
	]);
	const text = textOf(html);
	assert.ok(text.includes("9007199254740993"), "integer literal is unchanged");
	assert.ok(text.includes('"decision": "keep"'), "first duplicate survives");
	assert.ok(text.includes('"decision": "drop"'), "second duplicate survives");
});

test("long raw roles have a wrapping path at mobile width", () => {
	const role = `future_${"x".repeat(800)}`;
	const html = render([{ role, content: "x" }]);
	assert.ok(html.includes(role), "full role text remains present");
	assert.ok(html.includes("break-all"), "continuous roles can wrap");
	assert.ok(html.includes("max-w-full"), "role badge cannot exceed its card");
});

test("repeated critic iterations receive distinct React row keys", () => {
	const rowKey = (
		StepsTab as unknown as {
			stepRowKey?: (step: { id: string }, index: number) => string;
		}
	).stepRowKey;
	assert.ok(rowKey, "StepsTable exposes its stable row-key function");
	const keys = [{ id: "critic-loop[1]" }, { id: "critic-loop[1]" }].map(rowKey);
	assert.deepEqual(keys, ["critic-loop[1]#0", "critic-loop[1]#1"]);
	assert.equal(new Set(keys).size, 2);
});

test("missing and non-array traces stay honest and lossless", () => {
	const missing = render(null);
	assert.ok(missing.includes("No model messages recorded"));
	assert.ok(missing.includes("Raw prompt and response remain available below"));

	const nonArray = render({ unexpected: "preserve me" });
	assert.ok(nonArray.includes("Model input (raw payload)"));
	assert.ok(textOf(nonArray).includes('"unexpected": "preserve me"'));
});
