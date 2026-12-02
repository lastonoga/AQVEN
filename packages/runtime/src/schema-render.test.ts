import assert from "node:assert/strict";
import { test } from "node:test";
import { ALLOWED_FIELD_META_KEY, allowedField } from "@aqven/patterns";
import { z } from "zod";
import { renderSchema } from "./schema-render";

function fieldNames(html: string): string[] {
	return [
		...html.matchAll(/<tr class="schema-field" data-schema-field="([^"]+)">/g),
	].map((match) => match[1] ?? "");
}

function fieldRow(html: string, name: string): string {
	const marker = `<tr class="schema-field" data-schema-field="${name}">`;
	const start = html.indexOf(marker);
	assert.notEqual(start, -1, `missing field row ${name}`);
	const end = html.indexOf("</tr>", start);
	assert.notEqual(end, -1, `unterminated field row ${name}`);
	return html.slice(start, end);
}

const fixture = z.object({
	state: z
		.enum(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"])
		.describe("Lifecycle <state>"),
	nickname: z
		.string()
		.min(2)
		.max(12)
		.regex(/^[a-z-]+$/)
		.optional(),
	score: z.number().int().min(0).max(100).nullable(),
	tags: z.array(z.string().min(1)).min(1).max(4),
	choice: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("text"), text: z.string() }),
		z.object({ kind: z.literal("count"), count: z.number() }),
	]),
	zoneId: allowedField("zoneId"),
	profile: z.object({ enabled: z.boolean().default(true) }),
});

test("structural snapshot: fields, nesting, types and constraint badges", () => {
	const html = renderSchema(fixture, {
		allowedSets: {
			zoneId: ["z0", "z1", "z2", "z3", "z4", "z5", "z6", "z7", "z8"],
		},
	});

	assert.deepEqual(fieldNames(html), [
		"state",
		"nickname",
		"score",
		"tags",
		"choice",
		"kind",
		"text",
		"kind",
		"count",
		"zoneId",
		"profile",
		"enabled",
	]);
	assert.match(fieldRow(html, "state"), />required</);
	assert.match(fieldRow(html, "state"), /enum · 10/);
	assert.match(fieldRow(html, "state"), /Lifecycle &lt;state&gt;/);
	assert.doesNotMatch(fieldRow(html, "state"), /Lifecycle <state>/);
	assert.match(fieldRow(html, "state"), /\+2 more/);
	assert.match(fieldRow(html, "state"), />s0</);
	assert.match(fieldRow(html, "state"), />s9</);

	assert.match(fieldRow(html, "nickname"), />optional</);
	assert.match(fieldRow(html, "nickname"), /min length 2/);
	assert.match(fieldRow(html, "nickname"), /max length 12/);
	assert.match(fieldRow(html, "nickname"), /regex: \^\[a-z-\]\+\$/);
	assert.match(fieldRow(html, "score"), />nullable</);
	assert.match(fieldRow(html, "score"), />integer</);
	assert.match(fieldRow(html, "score"), /min 0/);
	assert.match(fieldRow(html, "score"), /max 100/);
	assert.match(fieldRow(html, "tags"), /array&lt;string&gt;/);
	assert.match(fieldRow(html, "tags"), /min items 1/);
	assert.match(fieldRow(html, "tags"), /max items 4/);
	assert.match(html, /Array items/);
	assert.match(html, /min length 1/);

	assert.match(fieldRow(html, "choice"), /oneOf · 2/);
	assert.match(fieldRow(html, "choice"), /discriminated: kind/);
	assert.match(fieldRow(html, "choice"), />one of</);
	assert.match(fieldRow(html, "zoneId"), /allowed set: zoneId/);
	assert.match(fieldRow(html, "zoneId"), /Allowed set · zoneId/);
	assert.match(fieldRow(html, "zoneId"), /\+1 more/);
	assert.match(fieldRow(html, "zoneId"), />z8</);
	assert.match(fieldRow(html, "enabled"), /default true/);
	assert.match(fieldRow(html, "profile"), /no extra fields/);
});

test("allowedField metadata key is derived from the real Zod JSON Schema", () => {
	const json = z.toJSONSchema(
		z.object({ zoneId: allowedField("runtimeZone") }),
	) as unknown as {
		properties: { zoneId: Record<string, unknown> };
	};
	const extension = Object.keys(json.properties.zoneId).find((key) =>
		key.startsWith("x-"),
	);
	assert.equal(extension, ALLOWED_FIELD_META_KEY);
	assert.equal(json.properties.zoneId[ALLOWED_FIELD_META_KEY], "runtimeZone");
	assert.match(renderSchema(json), /allowed set: runtimeZone/);
});

test("persisted JSON Schema resolves local references and terminates recursion", () => {
	const html = renderSchema({
		$defs: {
			Node: {
				type: "object",
				properties: {
					value: { type: "string" },
					next: { $ref: "#/$defs/Node" },
				},
				required: ["value", "next"],
				additionalProperties: false,
			},
		},
		$ref: "#/$defs/Node",
	});
	assert.deepEqual(fieldNames(html), ["value", "next"]);
	assert.match(fieldRow(html, "next"), />reference</);
	assert.doesNotMatch(html, /nesting limit/);
});

test("long enums are compact by default and fully available on disclosure", () => {
	const html = renderSchema({
		type: "string",
		enum: Array.from({ length: 11 }, (_, index) => `value-${index}`),
	});
	assert.equal((html.match(/class="schema-value"/g) ?? []).length, 11);
	assert.match(html, /<summary>\+3 more<\/summary>/);
	assert.match(html, /value-10/);
});

test("malformed persisted values fail visibly instead of throwing", () => {
	const html = renderSchema("not a schema");
	assert.match(html, /structure unavailable/);
	assert.match(html, /See raw schema/);
});
