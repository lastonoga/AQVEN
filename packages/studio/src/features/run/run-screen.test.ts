import assert from "node:assert/strict";
import { test } from "node:test";
import { NoteCard } from "@/components/core";
import {
	goldenMeasureInvert,
	metricDeltaTone,
	selectPrimaryCompareMetric,
} from "@/features/compare/compare-screen";
import { DefinitionTab } from "@/features/probe/definition-tab";
import { ChecksTable } from "@/features/shared/checks-table";
import { datasetCardOf } from "@/lib/format";
import type {
	Attempt,
	MetricValue,
	ProbeDefinition,
	Step,
} from "@aqven/shared";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	MetricStructure,
	resolveLiveAttempt,
	resolveLiveStep,
	sameStepIdentity,
} from "./run-screen";

Object.assign(globalThis, { React });

test("MetricStructure renders all 5 canonical v0.1.1 metric shapes and honest n/a for ANY 0-denominator ratio", () => {
	const metrics: MetricValue[] = [
		{
			name: "acceptedCount",
			kind: "scalar",
			unit: "count",
			polarity: "higher",
			target: { min: 50 },
			primary: true,
			value: 64,
		},
		{
			name: "customApprovalRate",
			kind: "ratio",
			polarity: "higher",
			value: { value: null, numerator: 0, denominator: 0 },
		},
		{
			name: "validShare",
			kind: "ratio",
			polarity: "higher",
			target: { min: 0.9 },
			value: { value: 0.95, numerator: 19, denominator: 20 },
		},
		{
			name: "actionBreakdown",
			kind: "distribution",
			value: { total: 10, counts: { keep: 7, merge: 2, drop: 1 } },
		},
		{
			name: "pipelineFunnel",
			kind: "funnel",
			value: {
				stages: [
					{ stage: "input", value: 100 },
					{ stage: "filtered", value: 80 },
					{ stage: "canonical", value: 60 },
				],
			},
		},
		{
			name: "latencyStats",
			kind: "stats",
			unit: "ms",
			value: {
				count: 10,
				sum: 4200,
				mean: 420,
				min: 180,
				p50: 400,
				p95: 780,
				max: 810,
				bins: [
					{ le: 500, count: 7 },
					{ le: "+Inf", count: 3 },
				],
			},
		},
	];

	const html = renderToStaticMarkup(
		createElement(MetricStructure, { metrics }),
	);
	assert.match(html, /acceptedCount/);
	assert.match(html, /primary/);
	assert.match(html, /target ≥ 50/);
	// customApprovalRate with denominator=0 renders honest n/a without checking name === "errorRate"
	assert.match(html, /0 \/ 0/);
	assert.match(html, /95\.0%/);
	assert.match(html, /\(19 \/ 20\)/);
	assert.match(html, /keep/);
	assert.match(html, /70\.0%/);
	assert.match(html, /filtered/);
	assert.match(html, /80\.0%/);
	assert.match(html, /p95/);
	assert.match(html, /780 ms/);
	assert.match(html, /≤ 500/);
});

test("CompareScreen helpers honor primary:true, polarity:lower/neutral, and goldenAB invert", () => {
	const primary = selectPrimaryCompareMetric([
		{ name: "alphaCount", a: 10, b: 10, delta: 0 },
		{ name: "f1Target", a: 0.8, b: 0.92, delta: 0.12, primary: true },
		{
			name: "infrastructure.cost",
			a: 0.02,
			b: 0.01,
			delta: -0.01,
			origin: "infrastructure",
			invert: true,
		},
	]);
	assert.equal(primary?.name, "f1Target");

	assert.equal(
		metricDeltaTone({ delta: 0.05, polarity: "lower" }),
		"error",
		"increase in lower-is-better metric is a regression",
	);
	assert.equal(
		metricDeltaTone({ delta: -0.05, polarity: "lower" }),
		"success",
		"decrease in lower-is-better metric is an improvement",
	);
	assert.equal(
		metricDeltaTone({ delta: -5, polarity: "neutral" }),
		"neutral",
		"neutral polarity metric never registers as a regression",
	);
	assert.equal(
		goldenMeasureInvert({ measure: "precision", invert: false }),
		false,
	);
	assert.equal(
		goldenMeasureInvert({ measure: "unlinked extras", invert: true }),
		true,
	);
});

test("datasetCardOf deduplicates trailing note suffix and NoteCard renders unknown kind as neutral raw badge", () => {
	assert.deepEqual(
		datasetCardOf({
			ref: "datasets/audio-eval.json",
			label: "Audio Eval v2",
			note: "120 clips",
		}),
		{
			name: "Audio Eval v2",
			source: "120 clips",
			ref: "datasets/audio-eval.json",
		},
	);
	assert.deepEqual(
		datasetCardOf({
			ref: "datasets/image-classification-full.json",
			label: "image-classification-full · source file",
			note: "source file",
		}),
		{
			name: "image-classification-full",
			source: "source file",
			ref: "datasets/image-classification-full.json",
		},
	);

	const unknownNoteHtml = renderToStaticMarkup(
		createElement(NoteCard, {
			kind: "audit_bot",
			text: "Automated audit recorded",
		}),
	);
	assert.match(unknownNoteHtml, /audit_bot/);
	assert.doesNotMatch(unknownNoteHtml, /Auto note/);
});

test("MetricStructure and DefinitionTab expose descriptions, progressive-disclosure formulas, and composite headlineKey", () => {
	const metrics: MetricValue[] = [
		{
			name: "zone-matched-images",
			desc: "Item counts grouped by review outcome",
			formula: "result.counts",
			primary: true,
			headlineKey: "kept",
			polarity: "higher",
			target: { min: 10 },
			value: {
				dropped: 3,
				merged: 2,
				kept: 14,
				writerIds: ["glm", "deepseek"],
			},
		},
	];
	const runMetricsHtml = renderToStaticMarkup(
		createElement(MetricStructure, { metrics }),
	);
	assert.match(runMetricsHtml, /Zone matched images/);
	assert.match(runMetricsHtml, /primary · kept/);
	assert.match(runMetricsHtml, /Item counts grouped by review outcome/);
	assert.match(runMetricsHtml, /✓ target ≥ 10/);
	assert.match(runMetricsHtml, /aria-label="formula: result\.counts"/);
	assert.match(runMetricsHtml, /glm, deepseek/);
	assert.doesNotMatch(runMetricsHtml, /\["glm","deepseek"\]/);
	assert.ok(
		runMetricsHtml.indexOf(">kept<") < runMetricsHtml.indexOf(">dropped<"),
		"headlineKey renders first in composite object metrics",
	);
	assert.match(runMetricsHtml, /14/);

	const defChecksHtml = renderToStaticMarkup(
		createElement(ChecksTable, {
			mode: "definition",
			checks: [
				{
					name: "coverage",
					info: {
						name: "coverage",
						desc: "All items succeeded",
						rule: "succeeded == total",
						threshold: "0 failed",
						details: "details_json: (none)",
					},
				},
			],
		}),
	);
	assert.doesNotMatch(defChecksHtml, />contract</);
	assert.doesNotMatch(defChecksHtml, /details_json: \(none\)/);

	const runChecksHtml = renderToStaticMarkup(
		createElement(ChecksTable, {
			mode: "run",
			checks: [
				{
					name: "idConservation",
					status: "passed",
					details: { ok: true, selected: 110, missing: 0 },
					info: {
						name: "idConservation",
						desc: "IDs conserved",
						rule: "bijection(a, b)",
						threshold: "0 missing",
						details: "details_json: (none)",
					},
				},
			],
		}),
	);
	assert.doesNotMatch(runChecksHtml, /ok:/);
	assert.match(runChecksHtml, /selected:/);

	const def: ProbeDefinition = {
		fields: [
			{
				field: "docId",
				type: "exact",
				threshold: 1,
				rule: "exact",
				method: "exact",
			},
		],
		resolvedIdentity: "docId",
		identitySource: "stability.identity(doc.docId)",
		pipeline: [],
		partition: null,
		checks: [],
		metrics: [
			{
				name: "validShare",
				kind: "ratio",
				unit: "ratio",
				polarity: "higher",
				primary: true,
				target: { min: 0.95 },
				desc: "Share of documents passing validation",
				formula: "validDocs / totalDocs",
			},
		],
		golden: { bound: false, kind: "file" },
	};
	const defHtml = renderToStaticMarkup(
		createElement(DefinitionTab, { definition: def, probeId: "doc.extract" }),
	);
	assert.match(defHtml, /stability\.identity\(doc\.docId\)/);
	assert.match(defHtml, /Declared metrics \(1\)/);
	assert.match(defHtml, /validShare/);
	assert.match(defHtml, /Share of documents passing validation/);
	assert.match(defHtml, /aria-label="formula: validDocs \/ totalDocs"/);
});

test("resolveLiveStep, sameStepIdentity, and resolveLiveAttempt track live refresh snapshots without stale object identity", () => {
	const initialRunningStep: Step = {
		id: "extract",
		pattern: "agent",
		status: "running",
		purpose: "Extract records",
		llm: true,
		durationMs: 200,
		costUsd: 0,
		attempts: [
			{
				id: "att-1",
				n: 1,
				status: "ok",
				model: "provider/model-a",
				costUsd: 0.001,
				durationMs: 180,
				tokensIn: 100,
				tokensOut: 10,
				finishReason: "stop",
				promptJson: null,
				rawJson: null,
				parsedJson: null,
				modelMessages: null,
			},
		],
		inputJson: {
			__blob: {
				href: "/api/runs/r-1/steps/extract/io?row=row-101",
				sizeBytes: 512,
				field: "inputJson",
			},
		},
		outputJson: null,
	};

	const refreshedOtherExecution: Step = {
		...initialRunningStep,
		status: "error",
		inputJson: {
			__blob: {
				href: "/api/runs/r-1/steps/extract/io?row=row-099",
				sizeBytes: 512,
				field: "inputJson",
			},
		},
	};

	const refreshedTargetStep: Step = {
		...initialRunningStep,
		status: "success",
		durationMs: 940,
		costUsd: 0.004,
		attempts: [
			{
				...(initialRunningStep.attempts[0] as Attempt),
				tokensOut: 250,
				durationMs: 910,
			},
		],
		outputJson: {
			__blob: {
				href: "/api/runs/r-1/steps/extract/io?row=row-101",
				sizeBytes: 4096,
				field: "outputJson",
			},
		},
	};

	const resolved = resolveLiveStep(
		[refreshedOtherExecution, refreshedTargetStep],
		initialRunningStep,
	);
	assert.equal(resolved, refreshedTargetStep);
	assert.equal(sameStepIdentity(initialRunningStep, refreshedTargetStep), true);
	assert.equal(
		sameStepIdentity(initialRunningStep, refreshedOtherExecution),
		false,
	);

	const liveAttempt = resolveLiveAttempt(
		resolved?.attempts ?? [],
		initialRunningStep.attempts[0] ?? null,
	);
	assert.equal(liveAttempt?.tokensOut, 250);
	assert.equal(liveAttempt?.durationMs, 910);

	// Fallback when target step is absent from steps list
	assert.equal(resolveLiveStep([], initialRunningStep), initialRunningStep);
	assert.equal(resolveLiveStep([refreshedTargetStep], null), null);
});
