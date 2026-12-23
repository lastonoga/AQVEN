/**
 * Live UI over .aqven/platform.db (+ run files): read pages plus explicit
 * POST /ui-actions/* process controls. Server-rendered HTML, no build step.
 * `aqven ui [--port 4173]`.
 *
 * Pages:
 *   /                      runs list (filter ?probe=), compare form
 *   /runs/:id              run detail: meta, input, metrics, checks, notes,
 *                          workflow graph, steps → attempts (input→prompt→
 *                          raw/parsed), result artifact, run files
 *   /compare?a=&b=         two runs side by side + structural JSON diff
 *   /runs/:id/file/:kind   run file from disk (input|result)
 *
 * Runs in flight auto-refresh (prototype «live»).
 */
import { fileURLToPath } from "node:url";
import { contentHash } from "@aqven/core";
import {
	ATTEMPT_STATUSES,
	type AttemptStatus,
	CHECK_STATUSES,
	type CheckStatus,
	GOLDEN_SET_STATUSES,
	type GoldenSetStatus,
	type IssueKind,
	NOTE_KINDS,
	PARTITION_ERROR_CODES,
	PARTITION_REPORT_STATUSES,
	type PartitionReportStatus,
	RUN_KINDS,
	RUN_STATUSES,
	type RunStatus,
	STABILITY_REPORT_STATES,
	STEP_STATUSES,
	type StepStatus,
	VERDICTS,
	type Verdict,
	createPlatformDb,
	isOneOf,
} from "@aqven/db";
import type { MetricContract } from "@aqven/shared";
import type { Client } from "@libsql/client";
import type { Context, Next } from "hono";
import { deriveHeadline, parseContractMetrics } from "./api/journal";
import { type AqvenConfig, loadAqvenConfig, projectEmbedderOf } from "./config";
import { RuntimeValidationError } from "./errors";
import {
	type LifecycleContext,
	createLifecycleRegistry,
	readStabilityReport,
} from "./lifecycle";
import type {
	PartitionEntityReport,
	PartitionPairReport,
	PartitionReport,
} from "./partition";
import { deriveRunGoldenComparison } from "./run-golden";
import { renderSchema } from "./schema-render";
import {
	type Embedder,
	deriveFromCompare,
	itemText,
	resolveCompareRules,
	resolveFeatureExtractor,
	resolveFieldRule,
} from "./stability";
import type { FieldPresenceEntry, StabilityItem } from "./stability";
import {
	type DurableReplayState,
	RunGoldenRecomputeController,
	UiRunController,
	readDurableReplayState,
	replayDisabledReason,
} from "./ui-actions";
import {
	probeLauncherHtml,
	runControlsHtml,
	stepControlsHtml,
} from "./ui-controls";

// ---------- helpers ----------

function esc(value: unknown): string {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

// ---------- global UI prefs (cookie) ----------

interface Prefs {
	view: "compact" | "full";
	json: "raw" | "tree";
	colw?: number;
}

const DEFAULT_PREFS: Prefs = { view: "compact", json: "raw" };

/** Query parameters override cookies; cookies override defaults. */
function readPrefs(c: {
	req: {
		query: (key: string) => string | undefined;
		header: (key: string) => string | undefined;
	};
}): Prefs {
	const cookieHeader = c.req.header("cookie") ?? "";
	const cookies = new Map<string, string>(
		cookieHeader
			.split(";")
			.map((part) => part.trim())
			.filter(Boolean)
			.map((part) => {
				const eq = part.indexOf("=");
				return [part.slice(0, eq), part.slice(eq + 1)] as [string, string];
			}),
	);
	const viewQ = c.req.query("view");
	const jsonQ = c.req.query("json");
	const colwRaw = cookies.get("aqven_colw");
	const colw = colwRaw ? Number(colwRaw) : undefined;
	return {
		view:
			viewQ === "full" || viewQ === "compact"
				? viewQ
				: cookies.get("aqven_view") === "full"
					? "full"
					: "compact",
		json:
			jsonQ === "tree" || jsonQ === "raw"
				? jsonQ
				: cookies.get("aqven_json") === "tree"
					? "tree"
					: "raw",
		colw:
			colw !== undefined && Number.isFinite(colw)
				? Math.min(Math.max(Math.round(colw), 120), 800)
				: undefined,
	};
}

function json(value: unknown): string {
	return esc(JSON.stringify(value, null, 2));
}

function tryParse(text: unknown): unknown {
	if (text === null || text === undefined) return undefined;
	try {
		return JSON.parse(String(text));
	} catch {
		return String(text);
	}
}

// ---------- cost (provider-reported, OpenRouter raw.cost in usage) ----------

interface CostBreakdown {
	total: number;
	prompt: number;
	completion: number;
}

/** Call cost from journaled usage (provider-reported, not estimated). */
function costOfUsage(usageJson: unknown): CostBreakdown | undefined {
	const usage = tryParse(usageJson) as
		| {
				raw?: {
					cost?: number;
					cost_details?: {
						upstream_inference_prompt_cost?: number;
						upstream_inference_completions_cost?: number;
					};
				};
		  }
		| undefined;
	const raw = usage?.raw;
	if (typeof raw?.cost !== "number") return undefined;
	return {
		total: raw.cost,
		prompt: raw.cost_details?.upstream_inference_prompt_cost ?? 0,
		completion: raw.cost_details?.upstream_inference_completions_cost ?? 0,
	};
}

function fmtCost(cost: number): string {
	return `$${cost < 0.01 ? cost.toFixed(6) : cost.toFixed(4)}`;
}

function sumCosts(costs: Array<CostBreakdown | undefined>): CostBreakdown {
	return costs.reduce<CostBreakdown>(
		(sum, cost) => ({
			total: sum.total + (cost?.total ?? 0),
			prompt: sum.prompt + (cost?.prompt ?? 0),
			completion: sum.completion + (cost?.completion ?? 0),
		}),
		{ total: 0, prompt: 0, completion: 0 },
	);
}

function short(id: string): string {
	return id.slice(0, 8);
}

const UI_DATE_TIME = new Intl.DateTimeFormat("en-GB", {
	day: "2-digit",
	month: "short",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
	timeZone: "UTC",
});
const UI_DATE = new Intl.DateTimeFormat("en-GB", {
	day: "2-digit",
	month: "short",
	year: "numeric",
	timeZone: "UTC",
});
const UI_TIME = new Intl.DateTimeFormat("en-GB", {
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
	timeZone: "UTC",
});

function parseUiDate(value: unknown): Date | undefined {
	const date = new Date(String(value ?? ""));
	return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Journal dates are stored in UTC; compact format for lists and metadata. */
function fmtDateTime(value: unknown): string {
	const date = parseUiDate(value);
	return date ? UI_DATE_TIME.format(date) : String(value ?? "—");
}

function fmtDate(value: unknown): string {
	const date = parseUiDate(value);
	return date ? UI_DATE.format(date) : String(value ?? "—");
}

function fmtTime(value: unknown): string {
	const date = parseUiDate(value);
	return date ? UI_TIME.format(date) : String(value ?? "—");
}

type UiBadgeTone = "success" | "warning" | "error" | "info" | "neutral";

const VERDICT_TONES: Record<Verdict, UiBadgeTone> = {
	keep: "success",
	drop: "neutral",
	fix: "warning",
};
const GOLDEN_SET_TONES: Record<GoldenSetStatus, UiBadgeTone> = {
	draft: "neutral",
	approved: "success",
};
const RUN_STATUS_PRESENTATION: Record<
	RunStatus,
	{ tone: UiBadgeTone; icon: string; live: boolean }
> = {
	running: { tone: "info", icon: "●", live: true },
	evaluating: { tone: "info", icon: "●", live: true },
	done: { tone: "success", icon: "✓", live: false },
	error: { tone: "error", icon: "×", live: false },
	aborted: { tone: "error", icon: "×", live: false },
	suspended: { tone: "warning", icon: "⏸", live: false },
};
const SUCCESSFUL_RUN_STATUS_SQL = RUN_STATUSES.filter(
	(status) => RUN_STATUS_PRESENTATION[status].tone === "success",
)
	.map((status) => `'${status}'`)
	.join(",");

const STEP_STATUS_TONES: Record<StepStatus, UiBadgeTone> = {
	running: "info",
	success: "success",
	error: "error",
	skipped: "neutral",
	suspended: "warning",
};
const ATTEMPT_STATUS_TONES: Record<AttemptStatus, UiBadgeTone> = {
	running: "info",
	ok: "success",
	retried: "warning",
	error: "error",
};
const CHECK_STATUS_TONES: Record<CheckStatus, UiBadgeTone> = {
	passed: "success",
	failed: "error",
	skipped: "neutral",
};

function badgeToneClass(tone: UiBadgeTone): string {
	return `du-badge-${tone}`;
}

function badgeTone(status: string): UiBadgeTone {
	if (isOneOf(VERDICTS, status)) return VERDICT_TONES[status];
	if (isOneOf(GOLDEN_SET_STATUSES, status)) return GOLDEN_SET_TONES[status];
	if (isOneOf(RUN_STATUSES, status))
		return RUN_STATUS_PRESENTATION[status].tone;
	if (isOneOf(STEP_STATUSES, status)) return STEP_STATUS_TONES[status];
	if (isOneOf(ATTEMPT_STATUSES, status)) return ATTEMPT_STATUS_TONES[status];
	if (isOneOf(CHECK_STATUSES, status)) return CHECK_STATUS_TONES[status];
	return "neutral";
}

function domainBadgeTone(
	status: string,
	domain: readonly string[],
): UiBadgeTone {
	return isOneOf(domain, status) ? badgeTone(status) : "neutral";
}

/** daisyUI badge: enum domains and tones come from @aqven/db. */
function badge(status: string): string {
	return `<span class="du-badge du-badge-sm ${badgeToneClass(badgeTone(status))}">${esc(status)}</span>`;
}

/** Flow direction chip (input blue, output green). */
function ioChip(kind: "input" | "output"): string {
	return `<span class="io-label io-${kind === "input" ? "in" : "out"}">${kind}</span>`;
}

/**
 * detailsBlock -> daisyUI collapse (native details/summary).
 * summary is HTML (chips, badges); content is arbitrary HTML.
 */
function detailsBlock(summary: string, content: string, open = false): string {
	return `<details class="du-collapse du-collapse-arrow aq-details"${open ? " open" : ""}><summary class="du-collapse-title">${summary}</summary><div class="du-collapse-content">${content}</div></details>`;
}

function pre(value: unknown, maxLength = 200_000): string {
	let text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
	if (text === undefined) return "";
	const size = text.length;
	if (size > maxLength) text = `${text.slice(0, maxLength)}\n… [truncated]`;
	return `<pre>${esc(text)}${size > 4096 ? `<div class="size">${size.toLocaleString()} chars</div>` : ""}</pre>`;
}

/**
 * JSON block with client-side raw/tree toggle. Data is raw text; the tree
 * view is built lazily on the client, decoupled from data so template
 * renderers (media, etc.) can plug in later.
 */
function jsonBlock(
	value: unknown,
	maxLength = 200_000,
	mode: "raw" | "tree" = "raw",
	sourceLength?: number,
): string {
	let text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
	if (text === undefined) return "";
	const totalLength = sourceLength ?? text.length;
	const truncated = totalLength > text.length || text.length > maxLength;
	const shownLength = Math.min(text.length, maxLength);
	if (text.length > maxLength) text = text.slice(0, maxLength);
	return `<div class="jblock" data-mode="${mode}">
<div class="jtools">
<span class="du-join jmode" role="group" aria-label="JSON view mode">
<button type="button" data-jact="raw" aria-pressed="${mode === "raw"}" class="du-btn du-btn-xs du-join-item${mode === "raw" ? " du-btn-active" : ""}">raw</button>
<button type="button" data-jact="tree" aria-pressed="${mode === "tree"}" class="du-btn du-btn-xs du-join-item${mode === "tree" ? " du-btn-active" : ""}">tree</button>
</span>
${truncated ? `<span class="jtruncation">Showing first ${shownLength.toLocaleString()} of ${totalLength.toLocaleString()} chars</span>` : ""}
<button type="button" data-jact="expand" class="du-btn du-btn-xs du-btn-ghost jexpand" aria-expanded="false" aria-label="Expand JSON to full height" title="Expand JSON to full height" hidden>expand ↕</button>
</div>
<div class="jbody">
<pre class="jraw">${esc(text)}</pre>
<div class="jtree"></div>
</div>
</div>`;
}

function page(
	title: string,
	body: string,
	live = false,
	chrome?: { prefs: Prefs; selfUrl: string },
): string {
	const prefs = chrome?.prefs ?? DEFAULT_PREFS;
	const selfUrl = chrome?.selfUrl ?? "/";
	const prefsLink = (over: Partial<Prefs>): string =>
		`/prefs?${new URLSearchParams({
			view: over.view ?? prefs.view,
			json: over.json ?? prefs.json,
			back: selfUrl,
		})}`;
	const currentPath = selfUrl.split("?")[0];
	const navItem = (label: string, href: string, active: boolean): string =>
		`<li><a href="${href}"${active ? ' class="du-menu-active" aria-current="page"' : ""}>${label}</a></li>`;
	const prefDropdown = (
		label: string,
		items: Array<[string, string, boolean]>,
	): string => `<details class="du-dropdown du-dropdown-end aq-pref-dropdown">
<summary class="du-btn du-btn-sm du-btn-ghost">${label}: ${esc(items.find((item) => item[2])?.[0] ?? "")}</summary>
<ul class="du-dropdown-content du-menu du-menu-sm">${items
		.map(
			([text, href, active]) =>
				`<li><a href="${esc(href)}"${active ? ' class="du-menu-active" aria-current="true"' : ""}>${text}${active ? '<span aria-hidden="true">✓</span>' : ""}</a></li>`,
		)
		.join("")}</ul>
</details>`;
	const topbar = `<nav class="topbar aq-navbar du-navbar" aria-label="Primary">
<a href="/" class="aq-navbar-brand">aqven</a>
<ul class="du-menu du-menu-horizontal aq-navbar-menu">
${navItem("Overview", "/", currentPath === "/")}
${navItem("Probes", "/#probes", currentPath.startsWith("/probes/"))}
${navItem("Datasets", "/datasets", currentPath === "/datasets")}
</ul>
<div class="aq-navbar-actions">
${prefDropdown("View", [
	["compact", prefsLink({ view: "compact" }), prefs.view === "compact"],
	["full", prefsLink({ view: "full" }), prefs.view === "full"],
])}
${prefDropdown("JSON", [
	["raw", prefsLink({ json: "raw" }), prefs.json === "raw"],
	["tree", prefsLink({ json: "tree" }), prefs.json === "tree"],
])}
</div>
</nav>`;
	return `<!doctype html>
<html lang="en" data-theme="aqvendark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/ui.css">
${
	live
		? `<script>
// Live reload WITHOUT full page refresh (replaces meta refresh, 2026-11-20):
// fetch the current URL every 3s and swap #main in place — scroll, focus, and
// drawer state remain untouched. Skip ticks while the drawer is open or an
// input control is focused.
(() => {
  const main = document.getElementById("main");
  if (!main) return;
  setInterval(async () => {
    if (document.body.classList.contains("aq-drawer-open")) return;
    if (document.querySelector("dialog[data-run-confirm][open]")) return;
    const active = document.activeElement;
    if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return;
    try {
      const res = await fetch(location.href, { cache: "no-store" });
      if (!res.ok) return;
      const html = await res.text();
      const fresh = new DOMParser()
        .parseFromString(html, "text/html")
        .getElementById("main");
      if (fresh && fresh.innerHTML !== main.innerHTML) {
        main.innerHTML = fresh.innerHTML;
        document.dispatchEvent(new CustomEvent("aqven:main-replaced"));
      }
    } catch {}
  }, 3000);
})();
</script>`
		: ""
}
<title>${esc(title)} — aqven</title>
<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; background: #0f1115; color: #d7dae0;
  font: 13px/1.5 -apple-system, "Segoe UI", system-ui, sans-serif; }
a { color: #7aa2f7; text-decoration: none; transition: color .15s; }
a:hover { text-decoration: underline; }
/* a11y: visible focus ring for keyboard navigation */
a:focus-visible, button:focus-visible, summary:focus-visible,
input:focus-visible, select:focus-visible {
  outline: 2px solid #2c62c4; outline-offset: 1px; border-radius: 4px; }
h1 { font-size: 22px; margin: 0 0 16px; font-weight: 600;
  letter-spacing: -0.01em; }
h2 { font-size: 13px; margin: 24px 0 8px; color: #c9ced8; font-weight: 600;
  letter-spacing: .02em; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #23262e;
  vertical-align: top; }
th { color: #9aa0ac; font-weight: 500; font-size: 12px; }
tr:hover td { background: #15181f; }
/* mono — data voice; inline at 0.93em to blend with surrounding sans rhythm */
.mono { font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 0.93em; letter-spacing: -0.01em; }
/* smooth scroll to step anchors */
html { scroll-behavior: smooth; }
/* skip-link for keyboard users */
.skip-link { position: absolute; left: -9999px; top: 0; z-index: 30;
  background: #2c62c4; color: #fff; padding: 8px 16px; border-radius: 0 0 8px 0; }
.skip-link:focus { left: 0; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden;
  clip: rect(0 0 0 0); }
.page-section { font-size: 16px; font-weight: 600; margin: 28px 0 10px;
  letter-spacing: -0.01em; color: #d7dae0; }
pre { margin: 8px 0; padding: 10px 12px; background: #15181f;
  border: 1px solid #23262e; border-radius: 8px; overflow-x: auto;
  font: 12px/1.45 ui-monospace, "SF Mono", Menlo, monospace; white-space: pre-wrap;
  word-break: break-word; max-height: 480px; overflow-y: auto; }
pre .size { color: #6b7280; margin-top: 6px; font-style: italic; }
/* daisyUI collapse tuned for compact density */
.aq-details { background: transparent; }
.aq-details > .du-collapse-title { padding: 3px 6px; min-height: 0;
  font-size: inherit; font-weight: 500; color: #7aa2f7; }
.aq-details > .du-collapse-title:hover { color: #a3befc; }
.aq-details > .du-collapse-content { padding: 0 6px 6px; }
details { margin: 4px 0; }
details > summary { cursor: pointer; color: #7aa2f7; padding: 3px 0;
  user-select: none; border-radius: 4px; transition: color .15s; }
details > summary:hover { color: #a3befc; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 0 20px; }
.grid2 > .col { min-width: 0; }
.kv { color: #9aa0ac; }
.card { border: 1px solid #23262e; border-radius: 10px; padding: 12px 16px;
  margin: 8px 0; background: #12151b; }
.attempt { border-left: 3px solid #2a2e38; padding-left: 12px; margin: 10px 0; }
.attempt.ok { border-left-color: #226338; }
.attempt.error, .attempt.retried { border-left-color: #8a3434; }
.diff-add { background: #10331f; color: #86efac; }
.diff-del { background: #3d1414; color: #fca5a5; }
.diff-chg { background: #3a2c10; color: #fcd34d; }
.diff-path { color: #9aa0ac; font-family: ui-monospace, Menlo, monospace;
  font-size: 12px; }
form.inline { display: flex; gap: 8px; align-items: center; margin: 12px 0; }
input[type=text] { background: #15181f; border: 1px solid #2a2e38; color: #d7dae0;
  border-radius: 6px; padding: 6px 10px; font: 12.5px ui-monospace, Menlo, monospace;
  width: 320px; }
button { background: #2c62c4; border: 0; color: #fff; border-radius: 6px;
  padding: 6px 14px; cursor: pointer; font-size: 13px; }
.nav { margin-bottom: 16px; color: #6b7280; font-size: 13px; }
.note { border-left: 3px solid #2a2e38; padding: 6px 12px; margin: 6px 0; }
.note.human { border-left-color: #2c62c4; }
.note.auto { border-left-color: #2a2e38; color: #9aa0ac; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.delta-pos { color: #4ade80; } .delta-neg { color: #f87171; }
.cols { min-width: 100%; }
.cols > tbody > tr > th:first-child, .cols > tbody > tr > td:first-child {
  position: sticky; left: 0; background: #0f1115; z-index: 1; }
.cols-wrap { overflow-x: auto; border: 1px solid #23262e; border-radius: 10px; }
/* workflow step group in the iteration matrix — color-highlighted */
.steps-group th { background: #101a26 !important; color: #7aa2f7;
  font-size: 12px; letter-spacing: .04em; }
.steps-group .sg-controls-cell { background: #101a26; padding: 4px 10px; }
.steps-group .sg-controls { display: flex; align-items: center; gap: 12px; }
.step-row > th:first-child { background: #101a26 !important;
  border-left: 3px solid #2c62c4; }
.step-row > td { background: #0d1420; }
.step-row .cell-io { margin-top: 6px; }
.step-row .cell-io .kv { font-size: 11px; }
/* uniform content area height: internal scroll keeps columns aligned */
.cell-io-scroll { max-height: 480px; overflow-y: auto; }
.step-row pre { max-height: 220px; font-size: 11px; padding: 6px 8px; }
/* matrix column width — uniform, controlled by stepper (prefs cookie).
   Direct-child selectors only so nested tables stay unaffected. */
.cols-wrap { --colw: 200px; }
.cell-shared { text-align: center; color: var(--muted); font-size: 0.92em; border-left: 1px dashed var(--border); border-right: 1px dashed var(--border); }
.cols > tbody > tr > td, .cols > tbody > tr > th { width: var(--colw);
  min-width: var(--colw); max-width: var(--colw); }
.cols > tbody > tr > th:first-child, .cols > tbody > tr > td:first-child {
  width: 150px; min-width: 150px; max-width: 150px; }
/* input/output distinction: colored flow-direction chips */
.io-label { display: inline-block; padding: 1px 9px; border-radius: 5px;
  font-size: 10.5px; font-weight: 700; letter-spacing: .06em;
  text-transform: uppercase; margin: 6px 0 3px; }
.io-in { background: #1c2a4a; color: #7aa2f7; }
.io-out { background: #10331f; color: #4ade80; }
.io-sep { border-top: 1px dashed #2a2e38; margin: 10px 0 2px; }
/* flat JSON: vertical key -> value stack with separators (aligns identical
   fields horizontally across matrix columns for visual comparison) */
.flat { font: 11px/1.5 ui-monospace, "SF Mono", Menlo, monospace; }
.flat .fk { color: #6b7280; word-break: break-all; }
.flat .fv { color: #e8ebf0; word-break: break-word; }
.flat .fsep { color: #3a3f4a; font-size: 9.5px; line-height: 1.2;
  user-select: none; }
.flat-empty { color: #6b7280; }
.cell-note { font-size: 11.5px; color: #9aa0ac; }
/* JSON viewer component styles live in ui-src/input.css. */
/* Global navigation; drawer and page-local modes stay outside this layer. */
.topbar { position: sticky; top: 0; z-index: 20; margin: -24px -24px 24px;
  background: rgba(15, 17, 21, 0.94);
  backdrop-filter: blur(8px); border-bottom: 1px solid #23262e; }
/* Drawer shell styles live in ui-src/input.css. */
/* PAGE-CSS: index */
/* Dense rows (~36px), vertically centered content */
.probes th, .probes td, .datasets th, .datasets td,
.runs-table th, .runs-table td { padding: 5px 10px; vertical-align: middle; }
/* Sticky headers on long tables: pinned below the 48px topbar */
.probes thead th, .datasets thead th {
  position: sticky; top: 48px; z-index: 5; background: #0f1115;
  box-shadow: 0 1px 0 #23262e; }
.runs-table thead th {
  background: #0f1115; box-shadow: 0 1px 0 #23262e; }
/* Run filters as chips; active filter uses accent fill */
.filter-bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center;
  margin: 10px 0 12px; }
/* Compare form: labels above inputs, controls bottom-aligned */
.compare-form.inline { align-items: flex-end; flex-wrap: wrap; gap: 12px;
  margin: 4px 0 14px; padding: 12px 14px; width: fit-content;
  border: 1px solid #23262e; border-radius: 8px; background: #12151b; }
.compare-form .form-title { align-self: center; color: #c9ced8;
  font-size: 13px; font-weight: 600; margin-right: 2px; }
.compare-form .field { display: flex; flex-direction: column; gap: 4px; }
.compare-form .field-label { color: #9aa0ac; font-size: 11.5px;
  font-weight: 500; letter-spacing: .02em; }
.compare-form input[type=text] { width: 300px;
  transition: border-color .15s; }
.compare-form input[type=text]:hover { border-color: #4b5260; }
.compare-form input[type=text]:focus { border-color: #2c62c4; }
.compare-form button { font-weight: 600;
  transition: background .15s, transform .05s; }
.compare-form button:hover { background: #3b74d6; }
.compare-form button:active { transform: translateY(1px); }
/* Empty states with next-step hints */
.empty-state { border: 1px dashed #2a2e38; border-radius: 8px;
  padding: 20px 16px; margin: 8px 0; color: #9aa0ac; font-size: 13px; }
.empty-state .hint { display: block; margin-top: 4px; color: #6b7280;
  font-size: 12px; }
.runs-table td.empty-cell { padding: 22px 12px; text-align: center;
  color: #9aa0ac; }
.runs-table td.empty-cell .hint { display: block; margin-top: 4px;
  color: #6b7280; font-size: 12px; }
/* PAGE-CSS: probe */
/* Subheading inside definition section (replaces inline-style h3) */
.subsec { font-size: 12px; font-weight: 600; color: #9aa0ac;
  margin: 14px 0 6px; letter-spacing: .03em; }
/* Qualifier beside section heading */
.sec-sub { font-size: 12px; font-weight: 400; color: #6b7280;
  margin-left: 8px; letter-spacing: 0; }
/* Probe summary: compact stat strip with tabular mono numbers */
.summary-strip { display: flex; flex-wrap: wrap; gap: 1px;
  background: #23262e; border: 1px solid #23262e; border-radius: 8px;
  overflow: hidden; margin: 2px 0 10px; max-width: 720px; }
.summary-strip .stat { background: #12151b; padding: 8px 16px 9px;
  flex: 1 1 auto; min-width: 120px; }
.summary-strip .stat .k { font-size: 11px; color: #6b7280;
  letter-spacing: .05em; }
.summary-strip .stat .v { margin-top: 2px; font-size: 14.5px; color: #e8ebf0;
  font-variant-numeric: tabular-nums; }
.summary-strip .stat .v .mono { font-size: 0.95em; }
.summary-strip .stat .v .cell-note { font-size: 11.5px; }
/* Styled empty state instead of bare text */
.empty-box { border: 1px dashed #2a2e38; border-radius: 8px;
  padding: 10px 14px; color: #6b7280; margin: 6px 0; max-width: 720px; }
/* Action strip (compare link) */
.actions-strip { margin: 6px 0 0; font-size: 13px; }
/* Inference card: details on an explicit surface with hairline border */
.inf-card { border: 1px solid #23262e; border-radius: 8px;
  background: #12151b; padding: 2px 12px; margin: 6px 0; max-width: 960px;
  transition: border-color .18s cubic-bezier(0.32, 0.72, 0, 1); }
.inf-card:hover { border-color: #333a47; }
.inf-card > details { margin: 0; }
.inf-card > details > summary { padding: 7px 0; }
.inf-card > details[open] > summary { border-bottom: 1px solid #23262e;
  margin-bottom: 6px; }
/* Iteration matrix: denser and easier to scan */
.cols > tbody > tr > td, .cols > tbody > tr > th { padding: 5px 10px;
  font-size: 12.5px; }
/* Matrix header: visual rhythm, bottom-aligned */
.cols > tbody > tr:first-child > th { border-bottom: 1px solid #2a2e38;
  padding-top: 8px; vertical-align: bottom; }
.cols > tbody > tr:first-child > th .cell-note { font-size: 10.5px; }
/* Numeric matrix cells: right-aligned, tabular */
.cols td.cnum { text-align: right; font-variant-numeric: tabular-nums;
  white-space: nowrap; }
/* Muted empty values */
.cols td.m-empty { color: #4b5260; }
/* Changed cell: subtle left marker instead of full-cell fill */
.cols td.diff-chg { background: rgba(251, 191, 36, 0.045); color: inherit;
  box-shadow: inset 3px 0 0 #a97f2f; }
/* All items of a stability run: internal scroll prevents table stretch */
.stability-items { max-height: 300px; overflow: auto; }
.stability-item { padding: 1px 3px; overflow-wrap: anywhere; }
/* Step status flip indicator */
.cell-flip { color: #fbbf24; font-weight: 700; font-size: 11px;
  margin-left: 4px; cursor: help; }
/* Current width-stepper value is non-interactive */
/* Step group: tighter controls */
.steps-group .sg-controls-cell { padding: 5px 10px; }
/* Verdict/golden/version tables: mono timestamps */
.ts { font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 0.93em; color: #9aa0ac; white-space: nowrap; }
/* PAGE-CSS: run — component styles live in ui-src/input.css. */
/* PAGE-CSS: compare */
/* Compare: GitHub PR-style diff viewer — semantic color on left gutter and
   sign (+/−/~), subtle tint fill, primary text color for content */
.cmp-head { display: flex; align-items: center; gap: 10px;
  flex-wrap: wrap; margin: -6px 0 10px; }
.cmp-head-sep { color: #4b5260; }
.cmp-run { display: inline-flex; align-items: center; gap: 8px;
  background: #12151b; border: 1px solid #2a2e38; border-radius: 8px;
  padding: 5px 12px; color: #d7dae0;
  transition: border-color .18s cubic-bezier(.32,.72,0,1),
    transform .06s; }
a.cmp-run:hover { border-color: #4b5260; text-decoration: none; }
a.cmp-run:active { transform: translateY(1px); }
.cmp-run-tag { font: 700 10.5px/1 ui-monospace, "SF Mono", Menlo, monospace;
  letter-spacing: .05em; color: #7aa2f7; background: #1c2a4a;
  border-radius: 4px; padding: 3px 6px; }
/* A/B metadata: highlight only differing cells rather than full rows */
.cmp-meta th:first-child { width: 130px; }
.cmp-meta td.diff-chg, .cmp-metrics td.diff-chg {
  background: rgba(251, 191, 36, .07);
  box-shadow: inset 3px 0 0 #8a6d2c; }
.cmp-meta td.diff-chg { color: #fcd34d; }
/* In metrics, keep amber only on the summary marker; JSON uses primary color */
.cmp-metrics td.diff-chg > details > summary { color: #fbbf24; }
/* Metrics: monospace deltas with tabular-nums */
.cmp-metrics .cmp-deltas { font-family: ui-monospace, "SF Mono", Menlo,
  monospace; font-size: 12px; font-variant-numeric: tabular-nums;
  white-space: nowrap; }
.cmp-metrics .cmp-delta { padding: 1px 0; }
/* Diff cards: colored left gutter instead of full fill (compare only) */
.cmp .card.cmp-diff { padding: 8px 14px 10px; border-left-width: 3px;
  color: #d7dae0; }
.cmp .card.cmp-diff.diff-add { background: rgba(74, 222, 128, .05);
  border-left-color: #226338; }
.cmp .card.cmp-diff.diff-del { background: rgba(248, 113, 113, .05);
  border-left-color: #8a3434; }
.cmp .card.cmp-diff.diff-chg { background: rgba(251, 191, 36, .05);
  border-left-color: #8a6d2c; }
/* Sign +/−/~ as chip; path colored semantically without background fill */
.cmp-diff .diff-path { display: flex; align-items: baseline; gap: 8px;
  margin-bottom: 4px; }
.cmp-sign { flex: none; width: 18px; text-align: center; border-radius: 4px;
  font: 700 11px/1.5 ui-monospace, Menlo, monospace; }
.diff-add .cmp-sign { background: #10331f; color: #4ade80; }
.diff-del .cmp-sign { background: #3d1414; color: #f87171; }
.diff-chg .cmp-sign { background: #3a2c10; color: #fbbf24; }
.diff-add > .diff-path { color: #86efac; }
.diff-del > .diff-path { color: #fca5a5; }
.diff-chg > .diff-path { color: #fcd34d; }
/* Before/after column labels */
.cmp-col-label { font-size: 10.5px; text-transform: uppercase;
  letter-spacing: .08em; color: #6b7280; margin: 2px 0 0; }
/* Stepwise diff: identical steps render as compact rows rather than cards */
.cmp-step-same { display: flex; align-items: baseline; gap: 8px;
  padding: 4px 12px; margin: 2px 0; border: 1px solid #1c2027;
  border-radius: 8px; color: #9aa0ac; font-size: 13px; }
.cmp-step-same .cmp-step-id { color: #8a8f9a; }
.cmp-step-head { display: flex; align-items: baseline; gap: 10px;
  flex-wrap: wrap; }
.cmp-steps-title { display: flex; align-items: center; gap: 12px;
  justify-content: space-between; flex-wrap: wrap; }
.cmp-steps-title h2 { margin: 0; }
/* Compare I/O: both runs visible side by side; flatJson aligns fields vertically */
.cmp-step-io { padding: 8px 12px 10px; border-left-width: 3px; }
.cmp-step-io-grid { display: grid; gap: 8px; margin-top: 6px;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); align-items: start; }
.cmp-step-io-col { min-width: 0; padding: 6px 8px; border: 1px solid #23262e;
  border-radius: 6px; }
.cmp-step-io-col.diff-chg { background: rgba(251, 191, 36, .05);
  box-shadow: inset 3px 0 0 #8a6d2c; }
.cmp-step-io-label { display: flex; align-items: center; gap: 7px;
  margin-bottom: 4px; }
.cmp-step-io-missing { color: #6b7280; }
.cmp .card.cmp-step-io.diff-add { background: rgba(74, 222, 128, .04);
  border-left-color: #226338; }
.cmp .card.cmp-step-io.diff-del { background: rgba(248, 113, 113, .04);
  border-left-color: #8a3434; }
/* Definition diff rows */
.cmp-def-row { font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 12px; padding: 3px 0; border-top: 1px solid #23262e; }
.cmp-def-row:first-of-type { border-top: 0; }
/* Empty states: styled block instead of bare text */
.cmp-empty { display: flex; align-items: center; gap: 9px;
  border: 1px dashed #2a2e38; border-radius: 8px; padding: 10px 14px;
  margin: 8px 0; background: #101319; color: #9aa0ac; }
.cmp-empty-ic { color: #4ade80; font-weight: 700; }
.cmp-empty.warn .cmp-empty-ic { color: #fbbf24; }
/* Run B picker: explicit action button link */
.cmp-pick td:last-child { white-space: nowrap; }
.cmp-pick-go { display: inline-block; padding: 3px 12px; border: 1px solid
  #2a2e38; border-radius: 6px; background: #15181f;
  transition: background .18s cubic-bezier(.32,.72,0,1),
    border-color .18s cubic-bezier(.32,.72,0,1), transform .06s; }
.cmp-pick-go:hover { background: #1c2a4a; border-color: #2c62c4;
  text-decoration: none; }
.cmp-pick-go:active { transform: translateY(1px); }
/* Compare redesign: compact run context, summary and tabbed inspection. */
.cmp { font-size: 13px; }
.cmp h1 { margin-bottom: 6px; font-size: 22px; line-height: 1.3; }
.cmp h2, .cmp .page-section { margin: 32px 0 10px; font-size: 16px;
  line-height: 1.35; letter-spacing: -0.01em; color: #d7dae0; }
.cmp-probe { margin-bottom: 14px; color: #9aa0ac; font-size: 12px; }
.cmp-header { display: flex; align-items: flex-start; gap: 12px 18px;
  flex-wrap: wrap; margin-bottom: 16px; }
.cmp-run-panels { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px; flex: 1 1 620px; max-width: 900px; }
.cmp-run-panel { min-width: 0; padding: 9px 12px; border: 1px solid #2a2e38;
  border-radius: 8px; background: #12151b; }
.cmp-run-panel-head { display: flex; align-items: center; flex-wrap: wrap;
  gap: 6px 8px; margin-bottom: 5px; }
.cmp-run-link { min-width: 0; color: #d7dae0; font-weight: 600;
  overflow-wrap: anywhere; }
.cmp-run-panel-meta { display: flex; flex-wrap: wrap; gap: 3px 12px;
  color: #9aa0ac; font-size: 12px; line-height: 1.45; }
.cmp-run-panel-meta > span { display: inline-flex; gap: 5px; min-width: 0; }
.cmp-header-badges { display: flex; flex: 0 1 auto; flex-wrap: wrap; gap: 6px;
  padding-top: 4px; }
.cmp-summary { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 1px; margin: 0 0 20px; overflow: hidden; border: 1px solid #23262e;
  border-radius: 8px; background: #23262e; }
.cmp-summary-item { min-width: 0; padding: 10px 14px; background: #12151b; }
.cmp-summary-label { margin-bottom: 3px; color: #9aa0ac; font-size: 12px; }
.cmp-summary-value { display: flex; align-items: center; flex-wrap: wrap;
  gap: 6px 8px; color: #e8ebf0; font-size: 15px; font-weight: 600;
  font-variant-numeric: tabular-nums; }
.cmp-summary-note { margin-left: 2px; color: #6b7280; font-size: 11px;
  font-weight: 400; }
.cmp-tabs { margin: 0 0 16px; overflow-x: auto; flex-wrap: nowrap; }
.cmp-tabs .du-tab { flex: none; font-size: 13px; text-transform: none; }
.cmp [data-cmp-panel][hidden] { display: none; }
.cmp-panel-title { display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 8px 12px; margin: 0 0 10px; }
.cmp-panel-title h2 { margin: 0; }
.cmp-panel-tools { display: flex; align-items: center; flex-wrap: wrap;
  gap: 8px 12px; }
.cmp-toggle[aria-pressed="true"] { border-color: #2c62c4; background: #1c2a4a; }
.cmp-meta { font-size: 12px; }
.cmp-meta th:first-child { width: 150px; }
.cmp-meta td { overflow-wrap: anywhere; }
.cmp-row-changed > td, .cmp-row-changed > th { background: rgba(251, 191, 36, .035); }
.cmp-row-changed > th { box-shadow: inset 2px 0 0 #8a6d2c; }
.cmp-scalar { color: #e8ebf0; font-size: 13px; white-space: normal;
  overflow-wrap: anywhere; }
.cmp-metrics { table-layout: fixed; }
.cmp-metrics th:first-child { width: 20%; }
.cmp-metrics th:nth-child(2), .cmp-metrics th:nth-child(3) { width: 27%; }
.cmp-metrics th:last-child { width: 26%; }
.cmp-metrics td { min-width: 0; }
.cmp-metrics .aq-details { max-width: 100%; }
.cmp-metrics .aq-details > .du-collapse-title { overflow-wrap: anywhere; }
.cmp-metrics .cmp-deltas { white-space: normal; }
.cmp-delta { color: #c9ced8; overflow-wrap: anywhere; }
.cmp-delta-value { color: #9aa0ac; }
.cmp-definition-change { margin-top: 16px; padding: 10px 14px;
  border: 1px solid #8a6d2c; border-radius: 8px; background: rgba(251, 191, 36, .04); }
.cmp-definition-change h3 { margin: 0 0 6px; font-size: 13px; }
.cmp-inline-empty { padding: 8px 0; color: #9aa0ac; font-size: 12px; }
.cmp-step-layout { display: grid; grid-template-columns: minmax(190px, 240px) minmax(0, 1fr);
  gap: 14px; align-items: start; }
.cmp-step-navigator { position: sticky; top: 54px; max-height: calc(100vh - 70px);
  overflow-y: auto; border: 1px solid #23262e; border-radius: 8px;
  background: #12151b; }
.cmp-step-nav-title { position: sticky; top: 0; z-index: 2; padding: 8px 10px;
  border-bottom: 1px solid #23262e; background: #12151b; color: #9aa0ac;
  font-size: 12px; font-weight: 600; }
.cmp-step-nav-list { padding: 4px; }
.cmp-step-nav-link { display: flex; align-items: flex-start; justify-content: space-between;
  gap: 8px; padding: 7px 8px; border-radius: 6px; color: #c9ced8;
  line-height: 1.35; }
.cmp-step-nav-link:hover { background: #15181f; text-decoration: none; }
.cmp-step-nav-link[aria-current="true"] { background: #1c2a4a; color: #e8ebf0;
  box-shadow: inset 2px 0 0 #7aa2f7; }
.cmp-step-nav-id { min-width: 0; overflow-wrap: anywhere; }
.cmp-step-nav-count { flex: none; color: #9aa0ac; font-size: 11px;
  font-variant-numeric: tabular-nums; white-space: nowrap; }
.cmp-identical-steps { margin: 4px; border-top: 1px solid #23262e; }
.cmp-identical-steps > summary { padding: 8px; color: #9aa0ac; font-size: 12px; }
.cmp-identical-steps .cmp-step-nav-list { padding: 0; }
.cmp-step-stage { min-width: 0; }
.cmp-sticky-runs { position: sticky; top: 46px; z-index: 6; display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-bottom: 8px;
  padding: 7px 0; background: rgba(15, 17, 21, .96); backdrop-filter: blur(6px); }
.cmp-sticky-run { display: flex; align-items: center; gap: 7px; min-width: 0;
  padding: 6px 9px; border: 1px solid #23262e; border-radius: 6px;
  background: #12151b; color: #c9ced8; }
.cmp-sticky-run:hover { text-decoration: none; border-color: #4b5260; }
.cmp-selected-step { min-width: 0; }
.cmp-selected-step > .cmp-step-head { margin-bottom: 10px; padding-bottom: 8px;
  border-bottom: 1px solid #23262e; }
.cmp-step-change-count { color: #9aa0ac; font-size: 12px; }
.cmp-step-io { border-left: 0; }
.cmp-step-io-col.cmp-is-changed { border-color: #8a6d2c;
  background: rgba(251, 191, 36, .035); box-shadow: none; }
.cmp-diff-list { display: grid; gap: 8px; }
.cmp .cmp-diff-entry { margin: 0; padding: 10px 12px; border: 1px solid #23262e;
  border-radius: 8px; background: #12151b; color: #d7dae0; }
.cmp-diff-heading { display: flex; align-items: baseline; flex-wrap: wrap;
  gap: 5px 8px; }
.cmp-diff-heading .cmp-sign { width: 17px; background: #23262e; color: #c9ced8; }
.cmp-field-label { color: #e8ebf0; font-size: 13px; font-weight: 600;
  overflow-wrap: anywhere; }
.cmp-change-type { color: #6b7280; font-size: 11px; font-weight: 400; }
.cmp-diff-path { margin: 2px 0 8px 25px; overflow: hidden; color: #9aa0ac;
  font-size: 12px; font-weight: 400; line-height: 1.4; text-overflow: ellipsis;
  white-space: nowrap; }
.cmp-number-change { display: flex; align-items: baseline; flex-wrap: wrap;
  gap: 7px; margin-left: 25px; color: #e8ebf0; font-size: 13px;
  font-variant-numeric: tabular-nums; }
.cmp-number-arrow { color: #6b7280; }
.cmp-diff-cols { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px; margin-left: 25px; }
.cmp-diff-cols > .col { min-width: 0; }
.cmp-diff-cols pre, .cmp-single-value pre { margin: 4px 0 0; max-height: 300px;
  font-size: 12px; }
.cmp-diff-value { margin: 4px 0 0; }
.cmp-diff-value > summary { display: block; padding: 7px 9px; border: 1px solid #23262e;
  border-radius: 6px; background: #15181f; color: #d7dae0; }
.cmp-diff-value > summary::marker, .cmp-diff-value > summary::-webkit-details-marker {
  display: none; content: ""; }
.cmp-value-preview { display: -webkit-box; overflow: hidden;
  -webkit-box-orient: vertical; -webkit-line-clamp: 3; white-space: pre-wrap;
  overflow-wrap: anywhere; font: 12px/1.45 ui-monospace, "SF Mono", Menlo, monospace; }
.cmp-expand { display: inline-block; margin-top: 4px; color: #7aa2f7; font-size: 11px; }
.cmp-diff-value[open] > summary .cmp-value-preview { display: none; }
.cmp-diff-value[open] > summary .cmp-expand { margin-top: 0; }
.cmp-diff-value > pre { margin-top: 4px; }
.cmp-single-value { margin-left: 25px; }
.cmp-result-groups { display: grid; gap: 8px; }
.cmp-result-group { margin: 0; border: 1px solid #23262e; border-radius: 8px;
  background: #12151b; }
.cmp-result-group > summary { display: flex; align-items: center; flex-wrap: wrap;
  gap: 7px 10px; padding: 9px 12px; color: #d7dae0; list-style: none; }
.cmp-result-group > summary::-webkit-details-marker { display: none; }
.cmp-result-group > summary::before { content: "▸"; color: #6b7280; }
.cmp-result-group[open] > summary::before { content: "▾"; }
.cmp-result-group[open] > summary { border-bottom: 1px solid #23262e; }
.cmp-result-group-title { font-weight: 600; overflow-wrap: anywhere; }
.cmp-result-group-context { color: #6b7280; font-size: 11px; font-weight: 400; }
.cmp-result-counts { display: inline-flex; gap: 5px; margin-left: auto; }
.cmp-result-count { padding: 1px 6px; border-radius: 4px; background: #23262e;
  color: #c9ced8; font: 11px/1.5 ui-monospace, "SF Mono", Menlo, monospace; }
.cmp-result-group-body { padding: 8px; }
.cmp-pick-wrap { overflow: visible; border: 1px solid #23262e; border-radius: 8px; }
.cmp-pick { min-width: 860px; }
.cmp-pick thead th { position: sticky; top: 46px; z-index: 5; background: #0f1115;
  box-shadow: 0 1px 0 #23262e; }
.cmp-pick-row { cursor: pointer; }
.cmp-pick-row:focus-within { outline: 2px solid #2c62c4; outline-offset: -2px; }
.cmp-pick .hash-state { margin-left: 6px; }
@media (max-width: 900px) {
  .cmp-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .cmp-run-panels, .cmp-step-layout { grid-template-columns: minmax(0, 1fr); }
  .cmp-step-navigator { position: static; max-height: 320px; }
  .cmp-pick-wrap { overflow-x: auto; }
  .cmp-pick thead th { position: static; }
}
@media (max-width: 640px) {
  .cmp-diff-cols { grid-template-columns: minmax(0, 1fr); }
  .cmp-sticky-runs { grid-template-columns: minmax(0, 1fr); }
  .cmp-metrics { table-layout: auto; }
}
/* PAGE-CSS: golden */
/* Metadata as a single compact strip instead of four full-width rows. */
.golden-meta { width: fit-content; max-width: 100%; margin: 0 0 6px;
  overflow-x: auto; border: 1px solid #23262e; border-radius: 8px;
  background: #12151b; }
.golden-meta > .du-stat { min-width: 0; padding: 6px 12px; gap: 1px; }
.golden-meta .du-stat-title { color: #6b7280; font-size: 10.5px; }
.golden-meta .du-stat-value { font-size: 13px; font-weight: 500;
  white-space: nowrap; }
.golden-id { margin: 0 0 10px; color: #6b7280; font-size: 12px;
  overflow-wrap: anywhere; }
.golden-id .mono { color: #9aa0ac; }
.golden-filters { display: flex; flex-wrap: wrap; align-items: center;
  gap: 8px; margin: 8px 0; }
.golden-filter-count { margin-left: 4px; font-variant-numeric: tabular-nums;
  opacity: .75; }
/* Items as dense daisyUI list rows; payload stays inside a disclosure. */
.golden-items { overflow: visible; border: 1px solid #23262e;
  border-radius: 8px; background: #12151b; }
.golden-items > .golden-item { display: block; padding: 7px 12px; }
.golden-item-head { display: flex; flex-wrap: wrap; align-items: center;
  gap: 6px 10px; }
.golden-item-key, .golden-rationale { overflow-wrap: anywhere; }
.golden-source { margin-left: auto; white-space: nowrap; font-size: 12px; }
.golden-rationale { margin: 2px 0; white-space: normal; }
.golden-item .aq-details { margin: 1px 0 0; }
.golden-item .du-collapse-content { min-width: 0; }
/* PAGE-CSS: datasets */
/* Dataset list: wrap long paths, muted tabular timestamps */
.ds-table td { padding: 7px 10px; }
.ds-table .mono { word-break: break-all; }
.ds-time { color: #9aa0ac; font-size: 12.5px; white-space: nowrap;
  font-variant-numeric: tabular-nums; }
/* Top-level shape summary: key -> type chip -> detail */
.ds-summary-card { padding: 4px 12px; }
.ds-summary { width: auto; }
.ds-summary td { border-bottom: 1px solid #1b1f27; padding: 5px 10px 5px 0;
  vertical-align: middle; }
.ds-summary tr:last-child td { border-bottom: 0; }
.ds-sum-key { font-size: 12.5px; color: #d7dae0; max-width: 300px;
  word-break: break-all; }
.ds-sum-type { white-space: nowrap; }
.ds-sum-detail { color: #9aa0ac; font-size: 12px; word-break: break-word;
  font-family: ui-monospace, "SF Mono", Menlo, monospace; }
/* Value type chips (matching existing badge tones) */
.ds-chip { display: inline-block; padding: 1px 8px; border-radius: 5px;
  font-size: 10.5px; font-weight: 700; letter-spacing: .05em;
  text-transform: uppercase; }
.ds-chip.t-array { background: #1c2a4a; color: #7aa2f7; }
.ds-chip.t-object { background: #23262e; color: #9aa0ac; }
.ds-chip.t-string { background: #10331f; color: #4ade80; }
.ds-chip.t-number { background: #3a2c10; color: #fbbf24; }
.ds-chip.t-boolean { background: #14343b; color: #67e8f9; }
.ds-chip.t-null, .ds-chip.t-text { background: #23262e; color: #9aa0ac; }
.ds-count { display: inline-block; margin-left: 6px; padding: 1px 7px;
  border-radius: 999px; background: #23262e; color: #d7dae0; font-size: 11px;
  font-variant-numeric: tabular-nums; }
/* Empty state: file missing on disk or no data */
.ds-empty { display: flex; gap: 12px; align-items: flex-start; margin: 12px 0;
  padding: 16px 18px; border: 1px dashed #3a3f4a; border-radius: 10px;
  background: #12151b; }
.ds-empty-icon { color: #f87171; font-size: 18px; line-height: 1.2; }
.ds-empty-title { font-weight: 600; margin-bottom: 2px; }
.ds-path { word-break: break-all; }
.ds-detail-title { margin-bottom: 2px; }
.ds-detail-path { color: #9aa0ac; margin-bottom: 12px; }
.ds-detail-stats > .du-stat { flex: 1 1 0; width: auto; min-width: 0;
  padding: 8px 12px; background: #12151b; }
.ds-detail-stats .du-stat-value { font-size: 14px; line-height: 21px;
  font-weight: 600; overflow-wrap: anywhere; }
/* Run file page header: path + size, file-browser style */
.ds-filebar { display: flex; gap: 12px; align-items: baseline;
  margin: 4px 0 10px; padding: 8px 12px; background: #15181f;
  border: 1px solid #23262e; border-radius: 8px; }
.ds-file-tag { font-size: 11px; color: #6b7280; font-weight: 400;
  letter-spacing: .04em; text-transform: uppercase; }
</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
${topbar}
<main id="main">
${body}
</main>
<div class="aq-drawer-overlay" data-drawer-close="all" aria-hidden="true"></div>
<aside class="aq-drawer-panel" role="dialog" aria-modal="true" aria-label="Details" aria-hidden="true" tabindex="-1" inert>
<div class="aq-drawer-stack"></div>
</aside>
<script>
// Scroll position survives reloads triggered by toggles (?steps, /prefs):
// save on click and restore when the same page reloads.
document.addEventListener("click", (event) => {
  const link = event.target.closest("a[href]");
  if (!link) return;
  const href = link.getAttribute("href") ?? "";
  if (href.startsWith("?") || href.startsWith("/prefs")) {
    try {
      sessionStorage.setItem(
        "aqven:scroll",
        JSON.stringify({ path: location.pathname, y: window.scrollY }),
      );
    } catch {}
  }
});
(() => {
  try {
    const saved = JSON.parse(sessionStorage.getItem("aqven:scroll") ?? "null");
    if (saved && saved.path === location.pathname && saved.y > 0) {
      sessionStorage.removeItem("aqven:scroll");
      requestAnimationFrame(() => window.scrollTo(0, saved.y));
    }
  } catch {}
})();
// Navbar preferences: native details + unified overlay dismissal contract.
document.addEventListener("click", (event) => {
  const target = event.target;
  for (const dropdown of document.querySelectorAll(".aq-pref-dropdown[open]")) {
    if (!dropdown.contains(target)) dropdown.removeAttribute("open");
  }
  const choice = target.closest(".aq-pref-dropdown .du-dropdown-content a");
  if (choice) choice.closest("details").removeAttribute("open");
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const dropdown = document.querySelector(".aq-pref-dropdown[open]");
  if (!dropdown) return;
  dropdown.removeAttribute("open");
  dropdown.querySelector("summary").focus();
});
// Dataset picker: shared last choice, smoke gate and owner-review confirmation.
(() => {
  const updateGate = (launcher) => {
    const select = launcher.querySelector("select[data-dataset-key]");
    if (!select) return;
    const option = select.selectedOptions[0];
    const allowed = !select.disabled && option?.dataset.smokeOk === "true";
    for (const button of launcher.querySelectorAll("[data-requires-smoke]")) {
      button.disabled = !allowed;
      const wrapper = button.closest(".du-tooltip");
      const tip = allowed ? button.dataset.enabledTip : button.dataset.disabledTip;
      if (wrapper && tip) {
        wrapper.dataset.tip = tip;
        wrapper.setAttribute("aria-label", tip);
      }
      if (button.name === "kind" && button.value === "full") {
        const accepted = option?.dataset.smokeAccepted === "true";
        button.type = allowed && accepted ? "submit" : "button";
        if (allowed && !accepted) button.dataset.confirmOpen = "full";
        else delete button.dataset.confirmOpen;
      }
    }
  };
  let confirmTrigger = null;
  const openConfirm = (trigger) => {
    const launcher = trigger.closest("[data-probe-launcher]");
    const dialog = launcher?.parentElement.querySelector("[data-run-confirm]");
    const select = launcher?.querySelector("select[data-dataset-key]");
    const option = select?.selectedOptions[0];
    if (!launcher || !dialog || !select || !option) return;
    const kind = trigger.dataset.confirmOpen;
    const form = dialog.querySelector("[data-confirm-form]");
    const isStability = kind === "stability";
    form.action = isStability ? "/ui-actions/stabilize" : "/ui-actions/run";
    dialog.querySelector("[data-confirm-dataset]").value = select.value;
    dialog.querySelector("[data-confirm-kind]").disabled = isStability;
    dialog.querySelector("[data-confirm-smoke-limit]").disabled = isStability;
    dialog.querySelector("[data-confirm-n]").disabled = !isStability;
    dialog.querySelector("[data-confirm-title]").textContent = isStability ? "Confirm Stability" : "Confirm Full run";
    dialog.querySelector("[data-confirm-copy]").textContent = isStability
      ? "Stability runs 10 full runs ($$$). Launch only after the owner reviewed the latest smoke of this probe+dataset."
      : "Full runs the entire dataset. Launch only after the owner reviewed the latest smoke of this probe+dataset. Confirming accepts this smoke for subsequent Full runs.";
    const smokeId = option.dataset.smokeRunId;
    const smokeStatus = option.dataset.smokeStatus || "none";
    const smokeDate = option.dataset.smokeStartedLabel || "unknown date";
    dialog.querySelector("[data-confirm-smoke]").textContent = smokeId
      ? "Latest smoke: " + smokeStatus + " · " + smokeDate + " · " + smokeId.slice(0, 8)
      : "No smoke recorded for this probe_hash + dataset";
    const smokeLink = dialog.querySelector("[data-confirm-smoke-link]");
    smokeLink.href = smokeId ? "/runs/" + encodeURIComponent(smokeId) : "#";
    smokeLink.hidden = !smokeId;
    const launch = dialog.querySelector("[data-confirm-launch]");
    launch.disabled = smokeStatus !== "done";
    launch.textContent = isStability ? "I reviewed — launch Stability" : "I reviewed — launch Full";
    confirmTrigger = trigger;
    dialog.showModal();
  };
  document.addEventListener("click", (event) => {
    const trigger = event.target.closest("[data-confirm-open]");
    if (trigger && !trigger.disabled) openConfirm(trigger);
    const cancel = event.target.closest("[data-confirm-cancel]");
    if (cancel) cancel.closest("dialog").close("cancel");
    const dialog = event.target.closest("dialog[data-run-confirm]");
    if (dialog && event.target === dialog) {
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
        dialog.close("outside");
      }
    }
  });
  document.addEventListener("close", (event) => {
    if (!event.target.matches?.("dialog[data-run-confirm]")) return;
    if (confirmTrigger?.isConnected) confirmTrigger.focus();
    confirmTrigger = null;
  }, true);
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!form.matches?.("[data-probe-launcher], [data-confirm-form]")) return;
    if (form.dataset.submitting === "true") {
      event.preventDefault();
      return;
    }
    form.dataset.submitting = "true";
    form.setAttribute("aria-busy", "true");
    const submitter = event.submitter;
    for (const button of form.querySelectorAll("button")) {
      if (button !== submitter) button.disabled = true;
    }
    if (submitter) requestAnimationFrame(() => { submitter.disabled = true; });
  });
  const initLaunchers = () => {
    for (const launcher of document.querySelectorAll("[data-probe-launcher]")) {
      const select = launcher.querySelector("select[data-dataset-key]");
      if (!select) continue;
      try {
        const saved = localStorage.getItem(select.dataset.datasetKey);
        if (saved && [...select.options].some((option) => option.value === saved)) {
          select.value = saved;
        }
      } catch {}
      updateGate(launcher);
    }
  };
  document.addEventListener("change", (event) => {
    const select = event.target.closest("select[data-dataset-key]");
    if (!select) return;
    try { localStorage.setItem(select.dataset.datasetKey, select.value); } catch {}
    const launcher = select.closest("[data-probe-launcher]");
    if (launcher) updateGate(launcher);
  });
  document.addEventListener("aqven:main-replaced", initLaunchers);
  initLaunchers();
})();
// Unified drawer shell: fixed header/footer, single vertical scroll in body,
// page scroll-lock, and nested fragment navigation stack.
// Behavior follows the WAI-ARIA APG Dialog (Modal) Pattern.
(() => {
  const panel = document.querySelector(".aq-drawer-panel");
  if (!panel) return;
  const stackBox = panel.querySelector(".aq-drawer-stack");
  const pageRegions = [
    document.querySelector(".skip-link"),
    document.querySelector(".topbar"),
    document.getElementById("main"),
  ].filter(Boolean);
  const stack = [];
  let scrollLock = null;
  let layerSequence = 0;

  const setTitle = (entry, title) => {
    const value = String(title || "Full view").trim() || "Full view";
    entry.titleBox.textContent = value;
    entry.titleBox.title = value;
  };
  const syncTop = () => {
    const top = stack[stack.length - 1];
    panel.dataset.depth = String(stack.length);
    if (top) panel.setAttribute("aria-labelledby", top.titleBox.id);
  };
  const lockPage = () => {
    if (scrollLock) return;
    const root = document.documentElement;
    const body = document.body;
    const scrollbarWidth = Math.max(0, window.innerWidth - root.clientWidth);
    scrollLock = {
      bodyOverflow: body.style.overflow,
      bodyPaddingRight: body.style.paddingRight,
      rootOverflow: root.style.overflow,
      regions: pageRegions.map((element) => [element, element.inert]),
    };
    if (scrollbarWidth > 0) {
      const padding = Number.parseFloat(getComputedStyle(body).paddingRight) || 0;
      body.style.paddingRight = String(padding + scrollbarWidth) + "px";
    }
    body.style.overflow = "hidden";
    root.style.overflow = "hidden";
    for (const element of pageRegions) element.inert = true;
  };
  const unlockPage = () => {
    if (!scrollLock) return;
    const saved = scrollLock;
    scrollLock = null;
    document.body.style.overflow = saved.bodyOverflow;
    document.body.style.paddingRight = saved.bodyPaddingRight;
    document.documentElement.style.overflow = saved.rootOverflow;
    for (const [element, inert] of saved.regions) element.inert = inert;
  };
  const removeEntry = (entry) => {
    entry.controller.abort();
    entry.trigger.removeAttribute("aria-expanded");
    entry.layer.remove();
  };
  const closeAll = (restoreFocus = true) => {
    if (stack.length === 0) return;
    const rootTrigger = stack[0].trigger;
    for (const entry of stack.splice(0).reverse()) removeEntry(entry);
    document.body.classList.remove("aq-drawer-open");
    panel.setAttribute("aria-hidden", "true");
    panel.removeAttribute("aria-labelledby");
    panel.removeAttribute("data-depth");
    panel.inert = true;
    unlockPage();
    if (restoreFocus && rootTrigger.isConnected) {
      rootTrigger.focus({ preventScroll: true });
    }
  };
  const closeTop = () => {
    const closing = stack.pop();
    if (!closing) return;
    removeEntry(closing);
    const top = stack[stack.length - 1];
    if (top) {
      top.layer.hidden = false;
      top.layer.inert = false;
      syncTop();
      if (closing.trigger.isConnected) {
        closing.trigger.focus({ preventScroll: true });
      }
      return;
    }
    document.body.classList.remove("aq-drawer-open");
    panel.setAttribute("aria-hidden", "true");
    panel.removeAttribute("aria-labelledby");
    panel.removeAttribute("data-depth");
    panel.inert = true;
    unlockPage();
    if (closing.trigger.isConnected) {
      closing.trigger.focus({ preventScroll: true });
    }
  };
  const createEntry = (trigger, title) => {
    const layer = document.createElement("section");
    const titleId = "aq-drawer-title-" + String(++layerSequence);
    layer.className = "aq-drawer-layer";
    layer.innerHTML =
      '<header class="aq-drawer-head">' +
      '<h2 class="aq-drawer-title" id="' + titleId + '"></h2>' +
      '<button type="button" class="du-btn du-btn-sm du-btn-ghost du-btn-square aq-drawer-close" data-drawer-close="top" aria-label="Close drawer" title="Close drawer">✕</button>' +
      '</header>' +
      '<div class="aq-drawer-body" tabindex="0" aria-busy="true">' +
      '<div class="aq-drawer-loading" role="status">' +
      '<span class="du-loading du-loading-spinner du-loading-md" aria-hidden="true"></span><span>Loading…</span>' +
      '</div><div class="aq-drawer-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>' +
      '</div><footer class="aq-drawer-footer" hidden></footer>';
    const entry = {
      layer,
      trigger,
      controller: new AbortController(),
      titleBox: layer.querySelector(".aq-drawer-title"),
      closeButton: layer.querySelector(".aq-drawer-close"),
      bodyBox: layer.querySelector(".aq-drawer-body"),
      footerBox: layer.querySelector(".aq-drawer-footer"),
      titleExplicit: Boolean(title),
    };
    setTitle(entry, title || trigger.dataset.drawerTitle || "Full view");
    entry.titleExplicit = Boolean(title || trigger.dataset.drawerTitle);
    trigger.setAttribute("aria-expanded", "true");
    return entry;
  };
  const loadFragment = async (entry, url) => {
    try {
      const res = await fetch(url, { signal: entry.controller.signal });
      const html = await res.text();
      if (!stack.includes(entry)) return;
      if (!res.ok) {
        entry.bodyBox.innerHTML =
          '<p class="kv" role="alert">Loading failed (' + res.status + ")</p>";
        return;
      }
      const fragment = document.createElement("div");
      fragment.innerHTML = html;
      const heading = fragment.querySelector(
        "[data-drawer-heading], h1, h2, h3, h4, h5, h6",
      );
      if (!entry.titleExplicit && heading) setTitle(entry, heading.textContent);
      if (heading?.matches("[data-drawer-heading]")) heading.remove();
      const actions = fragment.querySelector("[data-drawer-footer]");
      if (actions) {
        entry.footerBox.replaceChildren(...[...actions.childNodes]);
        entry.footerBox.hidden = entry.footerBox.childNodes.length === 0;
        actions.remove();
      }
      entry.bodyBox.replaceChildren(...[...fragment.childNodes]);
    } catch (error) {
      if (error.name === "AbortError" || !stack.includes(entry)) return;
      entry.bodyBox.innerHTML = '<p class="kv" role="alert">Loading failed</p>';
    } finally {
      if (stack.includes(entry)) entry.bodyBox.setAttribute("aria-busy", "false");
    }
  };
  const openDrawerWith = (url, trigger, title) => {
    const nested = stack.length > 0 && panel.contains(trigger);
    if (stack.length > 0 && !nested) {
      for (const entry of stack.splice(0).reverse()) removeEntry(entry);
    }
    if (stack.length === 0) lockPage();
    const previous = stack[stack.length - 1];
    if (previous) {
      previous.layer.hidden = true;
      previous.layer.inert = true;
    }
    const entry = createEntry(trigger, title);
    stack.push(entry);
    stackBox.appendChild(entry.layer);
    syncTop();
    document.body.classList.add("aq-drawer-open");
    panel.setAttribute("aria-hidden", "false");
    panel.inert = false;
    entry.closeButton.focus({ preventScroll: true });
    return loadFragment(entry, url);
  };
  const openUrl = (url, trigger, title) => {
    if (stack[stack.length - 1]?.trigger === trigger) {
      closeTop();
      return;
    }
    return openDrawerWith(url, trigger, title);
  };
  document.addEventListener("click", (event) => {
    // Generic drawer trigger: any fragment URL (attempt/step/...).
    const trigger = event.target.closest("[data-drawer-url]");
    if (trigger) {
      event.preventDefault();
      openUrl(trigger.dataset.drawerUrl, trigger, trigger.dataset.drawerTitle);
      return;
    }
    // Workflow graph node (probe): fetch node fragment into the drawer.
    const nodeLink = event.target.closest('a[href^="#node-"]');
    if (nodeLink) {
      event.preventDefault();
      const nodeId = nodeLink.getAttribute("href").slice("#node-".length);
      openUrl(
        location.pathname + "/node/" + encodeURIComponent(nodeId) + "/fragment",
        nodeLink,
        "Node " + nodeId,
      );
      return;
    }
    // Probe definition version: fetch the structural version diff into the drawer.
    const verLink = event.target.closest('a[href^="#ver-"]');
    if (verLink) {
      event.preventDefault();
      const hash = verLink.getAttribute("href").slice("#ver-".length);
      openUrl(
        location.pathname + "/version/" + encodeURIComponent(hash) + "/fragment",
        verLink,
        "Version " + hash,
      );
      return;
    }
    const closeControl = event.target.closest("[data-drawer-close]");
    if (closeControl) {
      event.preventDefault();
      if (closeControl.dataset.drawerClose === "all") closeAll();
      else closeTop();
      return;
    }
    const navigation = event.target.closest(".aq-drawer-panel a[href]");
    if (
      navigation &&
      event.button === 0 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey &&
      !navigation.hasAttribute("download") &&
      (!navigation.target || navigation.target === "_self")
    ) {
      closeAll();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (stack.length === 0) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeTop();
      return;
    }
    if (event.key !== "Tab") return;
    const top = stack[stack.length - 1];
    const focusable = [...top.layer.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
    )].filter((element) => element.getClientRects().length > 0);
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first) {
      event.preventDefault();
      panel.focus();
      return;
    }
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !top.layer.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !top.layer.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  });
})();
// Compare: tab state stays in the URL, while ordinary clicks avoid a reload.
// Candidate rows are clickable without hiding the explicit "compare →" link.
(() => {
  const root = document.querySelector(".cmp[data-cmp-tabs]");
  if (root) {
    const tabs = [...root.querySelectorAll("[data-cmp-tab]")];
    const panels = [...root.querySelectorAll("[data-cmp-panel]")];
    const activate = (name, focus = false) => {
      for (const tab of tabs) {
        const active = tab.dataset.cmpTab === name;
        tab.classList.toggle("du-tab-active", active);
        tab.setAttribute("aria-selected", String(active));
        tab.tabIndex = active ? 0 : -1;
        if (active && focus) tab.focus();
      }
      for (const panel of panels) panel.hidden = panel.dataset.cmpPanel !== name;
    };
    tabs.forEach((tab, index) => {
      tab.addEventListener("click", (event) => {
        event.preventDefault();
        activate(tab.dataset.cmpTab);
        history.replaceState(null, "", tab.href);
      });
      tab.addEventListener("keydown", (event) => {
        let next;
        if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
        if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
        if (event.key === "Home") next = 0;
        if (event.key === "End") next = tabs.length - 1;
        if (next === undefined) return;
        event.preventDefault();
        const target = tabs[next];
        activate(target.dataset.cmpTab, true);
        history.replaceState(null, "", target.href);
      });
    });
  }
})();
document.addEventListener("click", (event) => {
  const row = event.target.closest("tr[data-compare-url]");
  if (!row || event.target.closest("a, button, summary, input")) return;
  location.href = row.dataset.compareUrl;
});
// JSON viewer: lazy tree construction from raw text without external libraries.
// Toolbar and in-place expand also work for lazy fragments inside the drawer.
const buildJsonTree = (block) => {
  if (block.dataset.built) return;
  const tree = block.querySelector(".jtree");
  try {
    tree.replaceChildren(jtNode(JSON.parse(block.querySelector(".jraw").textContent)));
  } catch {
    tree.textContent = "(JSON is truncated or invalid — raw is available)";
  }
  block.dataset.built = "1";
};
const updateJsonBlock = (block) => {
  if (block.dataset.mode === "tree") buildJsonTree(block);
  const panel = block.querySelector(
    block.dataset.mode === "tree" ? ".jtree" : ".jraw",
  );
  const expand = block.querySelector(".jexpand");
  if (!panel || !expand) return;
  const expanded = block.dataset.expanded === "true";
  const clipped =
    !expanded &&
    panel.clientHeight > 0 &&
    panel.scrollHeight > panel.clientHeight + 1;
  block.classList.toggle("is-clipped", clipped);
  expand.hidden = !expanded && !clipped;
  expand.setAttribute("aria-expanded", String(expanded));
  const label = expanded ? "Collapse JSON" : "Expand JSON to full height";
  const text = expanded ? "collapse ↑" : "expand ↕";
  expand.setAttribute("aria-label", label);
  expand.title = label;
  if (expand.textContent !== text) expand.textContent = text;
};
const updateJsonBlocks = (root = document) => {
  if (root instanceof Element && root.matches(".jblock")) updateJsonBlock(root);
  for (const block of root.querySelectorAll?.(".jblock") ?? []) {
    updateJsonBlock(block);
  }
};
let jsonUpdateFrame = 0;
const scheduleJsonUpdate = () => {
  if (jsonUpdateFrame) return;
  jsonUpdateFrame = requestAnimationFrame(() => {
    jsonUpdateFrame = 0;
    updateJsonBlocks();
  });
};
document.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-jact]");
  if (btn) {
    const block = btn.closest(".jblock");
    const action = btn.dataset.jact;
    if (action === "expand") {
      const expanded = block.dataset.expanded !== "true";
      block.dataset.expanded = String(expanded);
      updateJsonBlock(block);
      return;
    }
    if (action !== "raw" && action !== "tree") return;
    block.dataset.mode = action;
    for (const b of block.querySelectorAll('[data-jact="raw"], [data-jact="tree"]')) {
      const active = b === btn;
      b.classList.toggle("du-btn-active", active);
      b.setAttribute("aria-pressed", String(active));
    }
    updateJsonBlock(block);
    return;
  }
  const tog = event.target.closest(".jt-tog");
  if (tog) {
    const row = tog.parentElement;
    row.classList.toggle("jt-closed");
    tog.textContent = row.classList.contains("jt-closed") ? "▸" : "▾";
    updateJsonBlock(tog.closest(".jblock"));
    return;
  }
  const more = event.target.closest(".jt-more");
  if (more) {
    more.textContent = more.dataset.full;
    more.classList.remove("jt-more");
    updateJsonBlock(more.closest(".jblock"));
  }
});
// details/radio panels have zero height until opened; recalculate after reveal.
document.addEventListener(
  "toggle",
  (event) => {
    if (event.target.open) requestAnimationFrame(() => updateJsonBlocks(event.target));
  },
  true,
);
document.addEventListener("change", (event) => {
  if (event.target.matches(".attempt-tab-input, .run-tab-input")) {
    scheduleJsonUpdate();
  }
});
window.addEventListener("resize", scheduleJsonUpdate);
new MutationObserver(scheduleJsonUpdate).observe(document.body, {
  childList: true,
  subtree: true,
});
updateJsonBlocks();
function jtNode(value, key) {
  const row = document.createElement("div");
  row.className = "jt-row";
  if (key !== undefined) {
    const k = document.createElement("span");
    k.className = "jt-key";
    k.textContent = JSON.stringify(key) + ": ";
    row.appendChild(k);
  }
  if (value && typeof value === "object") {
    const entries = Array.isArray(value)
      ? value.map((v, i) => [i, v])
      : Object.entries(value);
    if (entries.length === 0) {
      const meta = document.createElement("span");
      meta.className = "jt-meta";
      meta.textContent = Array.isArray(value) ? "[]" : "{}";
      row.appendChild(meta);
      return row;
    }
    const tog = document.createElement("span");
    tog.className = "jt-tog";
    tog.textContent = "▾";
    row.insertBefore(tog, row.firstChild);
    const meta = document.createElement("span");
    meta.className = "jt-meta";
    meta.textContent = Array.isArray(value)
      ? "Array(" + entries.length + ")"
      : "Object(" + entries.length + ")";
    row.appendChild(meta);
    const children = document.createElement("div");
    children.className = "jt-children";
    const LIMIT = 200;
    entries.slice(0, LIMIT).forEach(([k, v]) => children.appendChild(jtNode(v, k)));
    if (entries.length > LIMIT) {
      const rest = document.createElement("div");
      rest.className = "jt-row jt-meta";
      rest.textContent = "… " + (entries.length - LIMIT) + " more";
      children.appendChild(rest);
    }
    row.appendChild(children);
    return row;
  }
  const leaf = document.createElement("span");
  if (typeof value === "string") {
    leaf.className = "jt-str";
    if (value.length > 300) {
      leaf.className = "jt-str jt-more";
      leaf.dataset.full = JSON.stringify(value);
      leaf.textContent = JSON.stringify(value.slice(0, 300)) + "… (+" + (value.length - 300) + " chars)";
    } else {
      leaf.textContent = JSON.stringify(value);
    }
  } else if (typeof value === "number") {
    leaf.className = "jt-num";
    leaf.textContent = String(value);
  } else {
    leaf.className = value === null ? "jt-null" : "jt-bool";
    leaf.textContent = String(value);
  }
  row.appendChild(leaf);
  return row;
}
</script>
</body>
</html>`;
}

// ---------- queries ----------

interface RunRow {
	run_id: string;
	probe_id: string;
	probe_hash: string;
	kind: string;
	status: string;
	dataset_ref: string;
	model_requested: string | null;
	variant_json: string | null;
	matrix_id: string | null;
	stats_json: string | null;
	resolved_policy_json: string | null;
	workflow_execution_id: string | null;
	resumed_from: string | null;
	replay_from_step: string | null;
	error: string | null;
	started_at: string;
	finished_at: string | null;
}

async function resolveRun(
	client: Client,
	idOrPrefix: string,
): Promise<RunRow | undefined> {
	const result = await client.execute({
		sql: `SELECT run_id, probe_id, probe_hash, kind, status, dataset_ref,
		         model_requested, variant_json, matrix_id, stats_json,
		         resolved_policy_json, workflow_execution_id, resumed_from,
		         replay_from_step, error, started_at, finished_at
		      FROM runs WHERE run_id = ? OR run_id LIKE ? ORDER BY started_at DESC`,
		args: [idOrPrefix, `${idOrPrefix}%`],
	});
	if (result.rows.length !== 1) return undefined;
	return result.rows[0] as unknown as RunRow;
}

// ---------- structural JSON diff ----------

interface DiffEntry {
	path: string;
	kind: "added" | "removed" | "changed";
	before?: unknown;
	after?: unknown;
}

const KEY_FIELDS = ["itemKey", "id", "key"] as const;
const ID_SUFFIX_RE = /(?:Id|_id|Key|_key)$/;

function candidateKeyFields(items: readonly unknown[]): string[] {
	const fields: string[] = [...KEY_FIELDS];
	const seen = new Set<string>(fields);
	const otherKeys: string[] = [];
	const seenOther = new Set<string>();
	for (const item of items) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		for (const key of Object.keys(item as Record<string, unknown>)) {
			if (seen.has(key)) continue;
			if (ID_SUFFIX_RE.test(key)) {
				seen.add(key);
				fields.push(key);
			} else if (!seenOther.has(key)) {
				seenOther.add(key);
				otherKeys.push(key);
			}
		}
	}
	for (const key of otherKeys) {
		if (!seen.has(key)) {
			seen.add(key);
			fields.push(key);
		}
	}
	return fields;
}

function arrayKeyForField(value: unknown, field: string): string | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	const candidate = (value as Record<string, unknown>)[field];
	if (typeof candidate === "string" && candidate)
		return `${field}=${candidate}`;
	if (typeof candidate === "number" && Number.isFinite(candidate))
		return `${field}=${candidate}`;
	return undefined;
}

function inferUniqueArrayKeyField(
	beforeArr: readonly unknown[],
	afterArr: readonly unknown[],
): string | undefined {
	if (beforeArr.length === 0 || afterArr.length === 0) return undefined;
	for (const field of candidateKeyFields([...beforeArr, ...afterArr])) {
		const beforeKeys = beforeArr.map((item) => arrayKeyForField(item, field));
		const afterKeys = afterArr.map((item) => arrayKeyForField(item, field));
		if (!beforeKeys.every(Boolean) || !afterKeys.every(Boolean)) continue;
		if (
			new Set(beforeKeys).size === beforeArr.length &&
			new Set(afterKeys).size === afterArr.length
		) {
			return field;
		}
	}
	return undefined;
}

function arrayKeyOf(value: unknown): string | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	const record = value as Record<string, unknown>;
	for (const field of KEY_FIELDS) {
		const keyed = arrayKeyForField(value, field);
		if (keyed) return keyed;
	}
	for (const key of Object.keys(record)) {
		if (!ID_SUFFIX_RE.test(key)) continue;
		const keyed = arrayKeyForField(value, key);
		if (keyed) return keyed;
	}
	return undefined;
}

function diffJson(
	before: unknown,
	after: unknown,
	path: string,
	out: DiffEntry[],
	cap: number,
): void {
	if (out.length >= cap) return;
	if (Object.is(before, after)) return;
	const bothObjects =
		before !== null &&
		after !== null &&
		typeof before === "object" &&
		typeof after === "object";
	if (!bothObjects) {
		out.push({ path, kind: "changed", before, after });
		return;
	}
	const beforeIsArray = Array.isArray(before);
	const afterIsArray = Array.isArray(after);
	if (beforeIsArray !== afterIsArray) {
		out.push({ path, kind: "changed", before, after });
		return;
	}
	if (beforeIsArray && afterIsArray) {
		const beforeArr = before as unknown[];
		const afterArr = after as unknown[];
		// Key-aligned diff when every element has a unique stable identifier.
		const keyField = inferUniqueArrayKeyField(beforeArr, afterArr);
		if (keyField) {
			const beforeKeys = beforeArr.map(
				(item) => arrayKeyForField(item, keyField) as string,
			);
			const afterKeys = afterArr.map(
				(item) => arrayKeyForField(item, keyField) as string,
			);
			const beforeMap = new Map(beforeKeys.map((k, i) => [k, i]));
			const afterMap = new Map(afterKeys.map((k, i) => [k, i]));
			for (const [key, index] of beforeMap) {
				if (!afterMap.has(key)) {
					out.push({
						path: `${path}[${key}]`,
						kind: "removed",
						before: beforeArr[index],
					});
				}
			}
			for (const [key, index] of afterMap) {
				const beforeIndex = beforeMap.get(key);
				if (beforeIndex === undefined) {
					out.push({
						path: `${path}[${key}]`,
						kind: "added",
						after: afterArr[index],
					});
				} else {
					diffJson(
						beforeArr[beforeIndex],
						afterArr[index],
						`${path}[${key}]`,
						out,
						cap,
					);
				}
			}
			return;
		}
		const max = Math.max(beforeArr.length, afterArr.length);
		for (let index = 0; index < max; index += 1) {
			if (index >= beforeArr.length) {
				out.push({
					path: `${path}[${index}]`,
					kind: "added",
					after: afterArr[index],
				});
			} else if (index >= afterArr.length) {
				out.push({
					path: `${path}[${index}]`,
					kind: "removed",
					before: beforeArr[index],
				});
			} else {
				diffJson(
					beforeArr[index],
					afterArr[index],
					`${path}[${index}]`,
					out,
					cap,
				);
			}
			if (out.length >= cap) return;
		}
		return;
	}
	const beforeRecord = before as Record<string, unknown>;
	const afterRecord = after as Record<string, unknown>;
	const keys = [
		...new Set([...Object.keys(beforeRecord), ...Object.keys(afterRecord)]),
	];
	for (const key of keys) {
		const inBefore = key in beforeRecord;
		const inAfter = key in afterRecord;
		if (inBefore && !inAfter) {
			out.push({
				path: `${path}.${key}`,
				kind: "removed",
				before: beforeRecord[key],
			});
		} else if (!inBefore && inAfter) {
			out.push({
				path: `${path}.${key}`,
				kind: "added",
				after: afterRecord[key],
			});
		} else {
			diffJson(beforeRecord[key], afterRecord[key], `${path}.${key}`, out, cap);
		}
		if (out.length >= cap) return;
	}
}

/**
 * Flat JSON renderer for visual comparison: recursively flattens a value into
 * "path -> leaf value" rows. Arrays align by stable keys (itemKey, id, …) and
 * object keys are sorted so identical fields land on the same row across matrix columns.
 */
interface FlatRow {
	path: string;
	value: string;
}

function flattenLeaves(
	value: unknown,
	path: string,
	out: FlatRow[],
	cap: number,
): void {
	if (out.length >= cap) return;
	if (Array.isArray(value)) {
		const uniqueKeyField = inferUniqueArrayKeyField(value, value);
		for (const [index, item] of value.entries()) {
			const keyed = uniqueKeyField
				? arrayKeyForField(item, uniqueKeyField)
				: arrayKeyOf(item);
			const segment = keyed
				? `[${keyed.split("=").slice(1).join("=")}]`
				: `[${index}]`;
			flattenLeaves(item, `${path}${segment}.`, out, cap);
			if (out.length >= cap) return;
		}
		return;
	}
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>).sort(
			([a], [b]) => a.localeCompare(b),
		);
		if (entries.length === 0)
			out.push({ path: path.slice(0, -1), value: "{}" });
		for (const [key, child] of entries) {
			flattenLeaves(child, `${path}${key}.`, out, cap);
			if (out.length >= cap) return;
		}
		return;
	}
	const text = JSON.stringify(value) ?? "null";
	out.push({ path: path.slice(0, -1), value: text });
}

/**
 * Truncated JSON (journal head): cuts at the last clean token boundary
 * (`,` / `{` / `[` outside strings), closes open containers, and parses.
 * Returns undefined when salvage fails so the caller renders raw text.
 */
function tryParseJsonPrefix(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		// Truncated head is almost always invalid JSON — fall through to salvage.
	}
	let boundary = -1;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "," || ch === "{" || ch === "[") boundary = i + 1;
	}
	if (boundary < 0) return undefined;
	let prefix = text.slice(0, boundary);
	if (prefix.endsWith(",")) prefix = prefix.slice(0, -1);
	if (!prefix) return undefined;
	const closers: string[] = [];
	inString = false;
	escaped = false;
	for (const ch of prefix) {
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") closers.push("}");
		else if (ch === "[") closers.push("]");
		else if (ch === "}" || ch === "]") closers.pop();
	}
	if (inString) return undefined;
	try {
		return JSON.parse(prefix + closers.reverse().join(""));
	} catch {
		return undefined;
	}
}

/** Truncated step I/O marker (payload > 256 KB, full payload on disk):
 * explicit notice + link to full view, with `head` as preview. JSON (including
 * salvaged truncated prefixes) renders via the shared jblock viewer; non-JSON
 * stays inside `<pre>`. */
function stepIoHtml(
	raw: unknown,
	runId: string,
	stepId: string,
	field: "input" | "output",
	jsonMode: "raw" | "tree" = "raw",
): string {
	const parsed = tryParse(raw);
	if (
		parsed &&
		typeof parsed === "object" &&
		(parsed as { truncated?: unknown }).truncated === true &&
		typeof (parsed as { head?: unknown }).head === "string"
	) {
		const marker = parsed as {
			sizeBytes: number;
			head: string;
			file?: string;
		};
		const link = marker.file
			? ` · <a href="/runs/${runId}/step/${encodeURIComponent(stepId)}/io/${field}">full →</a>`
			: "";
		const previewKb = Math.max(1, Math.round(marker.head.length / 1024));
		const note = `<div class="kv">Truncated: showing the first ${previewKb} KB of ${marker.sizeBytes.toLocaleString()} chars${link}</div>`;
		const headJson = tryParseJsonPrefix(marker.head);
		// Generous cap for pretty-printing a 256 KB prefix so jblock's own
		// truncation notice does not duplicate the marker line above.
		return headJson && typeof headJson === "object"
			? note + jsonBlock(headJson, 8_000_000, jsonMode)
			: `${note}<pre>${esc(marker.head)}</pre>`;
	}
	return parsed && typeof parsed === "object"
		? jsonBlock(parsed, 200_000, jsonMode)
		: pre(raw);
}

function flatJson(value: unknown, maxRows = 200): string {
	const rows: FlatRow[] = [];
	try {
		flattenLeaves(value, "", rows, maxRows + 1);
	} catch {
		return pre(value, 2_000);
	}
	if (rows.length === 0) return '<pre class="flat-empty">—</pre>';
	const shown = rows.slice(0, maxRows);
	const hasMore = rows.length > maxRows;
	const body = shown
		.map((row) => {
			// Inline content up to 1,000 chars; tooltip up to 2,000 chars.
			const title =
				row.value.length > 2_000
					? `${row.value.slice(0, 2_000)}… [${row.value.length.toLocaleString()} chars]`
					: row.value;
			const leaf =
				row.value.length > 1_000
					? `<span title="${esc(title)}">${esc(row.value.slice(0, 1_000))}… [${row.value.length.toLocaleString()}]</span>`
					: esc(row.value);
			return `<div class="fk">${esc(row.path)}</div><div class="fv">${leaf}</div><div class="fsep">--</div>`;
		})
		.join("\n");
	return `<div class="flat">${body}${hasMore ? `<div class="fk">… more fields</div>` : ""}</div>`;
}

function renderDiffValue(value: unknown, jsonMode: "raw" | "tree"): string {
	if (value !== null && typeof value === "object") {
		return jsonBlock(value, 200_000, jsonMode);
	}
	const text =
		typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
	if (text.length <= 280) return `<pre>${esc(text)}</pre>`;
	return detailsBlock(`… ${text.length.toLocaleString()} chars`, pre(text));
}

/** Compare-only presentation; the structural, key-aligned diff stays unchanged. */
function formatCompareDelta(value: number): string {
	const sign = value > 0 ? "+" : value < 0 ? "−" : "";
	const absolute = Math.abs(value);
	const formatted =
		absolute > 0 && absolute < 0.000001
			? absolute.toExponential(2)
			: String(Number(absolute.toFixed(6)));
	return `${sign}${formatted}`;
}

function compareDiffText(value: unknown): string {
	return typeof value === "string"
		? value
		: (JSON.stringify(value, null, 2) ?? "");
}

function renderCompareDiffValue(
	value: unknown,
	jsonMode: "raw" | "tree",
): string {
	if (value !== null && typeof value === "object") {
		return jsonBlock(value, 200_000, jsonMode);
	}
	const text = compareDiffText(value);
	if (text.length <= 180 && !text.includes("\n")) {
		return `<pre>${esc(text)}</pre>`;
	}
	return `<details class="cmp-diff-value"><summary><span class="cmp-value-preview">${esc(text)}</span><span class="cmp-expand">expand</span></summary>${pre(text)}</details>`;
}

function compareDiffField(path: string): string {
	const property = path.match(/\.([^.\[\]]+)$/)?.[1];
	if (property) return property;
	const keyed = path.match(/\[([^\]]+)\]$/)?.[1];
	if (keyed)
		return keyed.includes("=") ? keyed.slice(keyed.indexOf("=") + 1) : keyed;
	return path === "$" ? "value" : path.split(".").at(-1) || path;
}

function renderCompareDiff(
	entries: DiffEntry[],
	cap: number,
	jsonMode: "raw" | "tree",
	emptyLabel = "No changes.",
): string {
	if (entries.length === 0)
		return `<div class="cmp-inline-empty">${esc(emptyLabel)}</div>`;
	const rows = entries
		.map((entry) => {
			const sign =
				entry.kind === "added" ? "+" : entry.kind === "removed" ? "−" : "~";
			const before =
				entry.kind === "added"
					? ""
					: renderCompareDiffValue(entry.before, jsonMode);
			const after =
				entry.kind === "removed"
					? ""
					: renderCompareDiffValue(entry.after, jsonMode);
			let values: string;
			if (
				entry.kind === "changed" &&
				typeof entry.before === "number" &&
				typeof entry.after === "number"
			) {
				values = `<div class="cmp-number-change"><span>${entry.before}</span><span class="cmp-number-arrow" aria-hidden="true">→</span><span>${entry.after}</span><span class="kv">Δ ${formatCompareDelta(entry.after - entry.before)}</span></div>`;
			} else if (entry.kind === "changed") {
				values = `<div class="cmp-diff-cols"><div class="col"><div class="cmp-col-label">A</div>${before}</div><div class="col"><div class="cmp-col-label">B</div>${after}</div></div>`;
			} else {
				values = `<div class="cmp-single-value"><div class="cmp-col-label">${entry.kind === "added" ? "B · added" : "A · removed"}</div>${before}${after}</div>`;
			}
			return `<article class="cmp-diff-entry cmp-kind-${entry.kind}"><div class="cmp-diff-heading"><span class="cmp-sign" aria-hidden="true">${sign}</span><span class="cmp-field-label">${esc(compareDiffField(entry.path))}</span><span class="cmp-change-type">${entry.kind}</span></div><div class="cmp-diff-path mono" title="${esc(entry.path)}">${esc(entry.path)}</div>${values}</article>`;
		})
		.join("\n");
	const truncated =
		entries.length >= cap
			? `<p class="kv">Showing the first ${cap} changes.</p>`
			: "";
	return `${truncated}<div class="cmp-diff-list">${rows}</div>`;
}

function resultDiffGroup(path: string): {
	key: string;
	title: string;
	context: string;
} {
	const clean = path.replace(/^\$\.?/, "");
	const match = clean.match(/^([^.\[]+)(?:\[([^\]]+)\])?/);
	if (!match?.[1]) return { key: "$", title: "Result", context: "root" };
	const collection = match[1];
	const keyed = match[2];
	const entity = keyed
		? keyed.includes("=")
			? keyed.slice(keyed.indexOf("=") + 1)
			: keyed
		: undefined;
	return {
		key: `${collection}${keyed ? `[${keyed}]` : ""}`,
		title: entity ?? collection,
		context: entity ? collection : "result",
	};
}

function renderResultDiff(
	entries: DiffEntry[],
	cap: number,
	jsonMode: "raw" | "tree",
	showAllHref?: string,
): string {
	if (entries.length === 0)
		return '<div class="cmp-inline-empty">Results are identical.</div>';
	const groups = new Map<
		string,
		{
			title: string;
			context: string;
			entries: DiffEntry[];
			added: number;
			removed: number;
			changed: number;
		}
	>();
	for (const entry of entries) {
		const descriptor = resultDiffGroup(entry.path);
		const group = groups.get(descriptor.key) ?? {
			title: descriptor.title,
			context: descriptor.context,
			entries: [],
			added: 0,
			removed: 0,
			changed: 0,
		};
		group.entries.push(entry);
		group[entry.kind] += 1;
		groups.set(descriptor.key, group);
	}
	const truncated =
		entries.length >= cap
			? `<p class="kv">Showing the first ${cap} result changes.${showAllHref ? ` <a href="${esc(showAllHref)}">Show all</a>.` : ""}</p>`
			: "";
	return `${truncated}<div class="cmp-result-groups">${[...groups.values()]
		.map((group, index) => {
			const counts = [
				group.added
					? `<span class="cmp-result-count">+${group.added} added</span>`
					: "",
				group.removed
					? `<span class="cmp-result-count">−${group.removed} removed</span>`
					: "",
				group.changed
					? `<span class="cmp-result-count">~${group.changed} changed</span>`
					: "",
			]
				.filter(Boolean)
				.join("");
			return `<details class="cmp-result-group"${index === 0 ? " open" : ""}><summary><span class="cmp-result-group-title">${esc(group.title)}</span><span class="cmp-result-group-context">${esc(group.context)}</span><span class="cmp-result-counts">${counts}</span></summary><div class="cmp-result-group-body">${renderCompareDiff(group.entries, Number.MAX_SAFE_INTEGER, jsonMode)}</div></details>`;
		})
		.join("\n")}</div>`;
}

type StepsDiffMode = "diff" | "output" | "input";

interface StepComparison {
	id: string;
	stepA: Record<string, unknown> | undefined;
	stepB: Record<string, unknown> | undefined;
	inputDiff: DiffEntry[];
	outputDiff: DiffEntry[];
	statusChanged: boolean;
	changed: boolean;
	changeCount: number;
	truncated: boolean;
}

function analyzeStepsDiff(
	stepsA: Array<Record<string, unknown>>,
	stepsB: Array<Record<string, unknown>>,
	cap = 60,
): StepComparison[] {
	const CAP = cap;
	const byIdA = new Map(stepsA.map((step) => [String(step.step_id), step]));
	const byIdB = new Map(stepsB.map((step) => [String(step.step_id), step]));
	const orderedIds = [
		...stepsA.map((step) => String(step.step_id)),
		...[...byIdB.keys()].filter((id) => !byIdA.has(id)),
	];
	return orderedIds.map((id) => {
		const stepA = byIdA.get(id);
		const stepB = byIdB.get(id);
		const inputDiff =
			stepA && stepB
				? diffJsonLimited(
						tryParse(stepA.input_json),
						tryParse(stepB.input_json),
						CAP,
					)
				: [];
		const outputDiff =
			stepA && stepB
				? diffJsonLimited(
						tryParse(stepA.output_json),
						tryParse(stepB.output_json),
						CAP,
					)
				: [];
		const statusChanged =
			stepA !== undefined &&
			stepB !== undefined &&
			stepA.status !== stepB.status;
		const changed =
			!stepA ||
			!stepB ||
			statusChanged ||
			inputDiff.length > 0 ||
			outputDiff.length > 0;
		return {
			id,
			stepA,
			stepB,
			inputDiff,
			outputDiff,
			statusChanged,
			changed,
			changeCount:
				!stepA || !stepB
					? 1
					: inputDiff.length + outputDiff.length + (statusChanged ? 1 : 0),
			truncated: inputDiff.length >= CAP || outputDiff.length >= CAP,
		};
	});
}

function renderStepsDiff(
	comparisons: StepComparison[],
	mode: StepsDiffMode,
	selectedId: string | undefined,
	changesOnly: boolean,
	stepUrl: (id: string) => string,
	runHeaders: string,
	jsonMode: "raw" | "tree",
	cap = 60,
	showAllHref?: string,
): string {
	if (comparisons.length === 0)
		return '<div class="cmp-empty"><span class="cmp-empty-ic">○</span>No steps.</div>';
	const visible = changesOnly
		? comparisons.filter((comparison) => comparison.changed)
		: comparisons;
	const selected =
		visible.find((comparison) => comparison.id === selectedId) ??
		visible.find((comparison) => comparison.changed) ??
		visible[0];
	const navLink = (comparison: StepComparison): string => {
		const active = selected?.id === comparison.id;
		const count = comparison.changed
			? `${comparison.changeCount}${comparison.truncated ? "+" : ""} changes`
			: "identical";
		return `<a class="cmp-step-nav-link" href="${esc(stepUrl(comparison.id))}"${active ? ' aria-current="true"' : ""}><span class="mono cmp-step-nav-id">${esc(comparison.id)}</span><span class="cmp-step-nav-count">${count}</span></a>`;
	};
	const changed = comparisons.filter((comparison) => comparison.changed);
	const identical = comparisons.filter((comparison) => !comparison.changed);
	const identicalGroup =
		!changesOnly && identical.length > 0
			? `<details class="cmp-identical-steps"${selected && !selected.changed ? " open" : ""}><summary>${identical.length} identical steps</summary><div class="cmp-step-nav-list">${identical.map(navLink).join("\n")}</div></details>`
			: "";
	const navigator = `<aside class="cmp-step-navigator" aria-label="Workflow steps"><div class="cmp-step-nav-title">Steps · ${comparisons.length}</div><div class="cmp-step-nav-list">${changed.map(navLink).join("\n") || '<div class="cmp-inline-empty">No changed steps.</div>'}</div>${identicalGroup}</aside>`;
	if (!selected) {
		return `<div class="cmp-step-layout">${navigator}<div class="cmp-step-stage">${runHeaders}<div class="cmp-inline-empty">No changed steps. Turn off Changes only to inspect identical steps.</div></div></div>`;
	}
	let content: string;
	if (mode !== "diff") {
		const field = mode === "output" ? "output_json" : "input_json";
		const valueA = selected.stepA ? tryParse(selected.stepA[field]) : undefined;
		const valueB = selected.stepB ? tryParse(selected.stepB[field]) : undefined;
		const fieldChanged =
			JSON.stringify(valueA) !== JSON.stringify(valueB) ||
			!selected.stepA ||
			!selected.stepB;
		const stateLabel = !selected.stepA
			? '<span class="kv">step only in B</span>'
			: !selected.stepB
				? '<span class="kv">step only in A</span>'
				: "";
		const column = (
			label: "A" | "B",
			step: Record<string, unknown> | undefined,
			value: unknown,
		): string => {
			if (!step) {
				return `<div class="cmp-step-io-col cmp-step-io-missing"><div class="cmp-step-io-label"><span class="cmp-run-tag">${label}</span></div><div class="kv">—</div></div>`;
			}
			return `<div class="cmp-step-io-col${fieldChanged ? " cmp-is-changed" : ""}"><div class="cmp-step-io-label"><span class="cmp-run-tag">${label}</span>${badge(String(step.status))}</div><div class="cell-io"><div class="cell-io-scroll">${flatJson(value ?? null)}</div></div></div>`;
		};
		content = `<article class="card cmp-selected-step cmp-step-io"><div class="cmp-step-head"><span class="mono cmp-step-id">${esc(selected.id)}</span><span class="cmp-step-change-count">${mode}</span>${stateLabel}</div><div class="cmp-step-io-grid">${column("A", selected.stepA, valueA)}${column("B", selected.stepB, valueB)}</div></article>`;
	} else if (!selected.stepA || !selected.stepB) {
		const added = !selected.stepA;
		const status = added ? selected.stepB?.status : selected.stepA?.status;
		content = `<article class="cmp-diff-entry"><div class="cmp-diff-heading"><span class="cmp-sign" aria-hidden="true">${added ? "+" : "−"}</span><span class="cmp-field-label mono">${esc(selected.id)}</span><span class="cmp-change-type">${added ? "added" : "removed"}</span></div><div class="cmp-inline-empty">Step only in ${added ? "B" : "A"} ${badge(String(status ?? "—"))}</div></article>`;
	} else {
		const parts: string[] = [];
		if (selected.statusChanged) {
			parts.push(
				`<div>${badge(String(selected.stepA.status))} → ${badge(String(selected.stepB.status))}</div>`,
			);
		}
		if (selected.inputDiff.length > 0) {
			parts.push(
				detailsBlock(
					`input · ${selected.inputDiff.length}${selected.inputDiff.length >= cap ? "+" : ""} changes`,
					renderCompareDiff(selected.inputDiff, cap, jsonMode),
					selected.inputDiff.length <= 10,
				),
			);
		}
		if (selected.outputDiff.length > 0) {
			parts.push(
				detailsBlock(
					`output · ${selected.outputDiff.length}${selected.outputDiff.length >= cap ? "+" : ""} changes`,
					renderCompareDiff(selected.outputDiff, cap, jsonMode),
					true,
				),
			);
		}
		if (parts.length === 0)
			parts.push(
				'<div class="cmp-inline-empty">Input, output and status are identical.</div>',
			);
		const stepShowAll =
			selected.truncated && showAllHref
				? `<p class="kv">Showing up to ${cap} changes per step I/O. <a href="${esc(showAllHref)}">Show all</a>.</p>`
				: "";
		content = `<article class="cmp-selected-step"><div class="cmp-step-head"><span class="mono cmp-step-id">${esc(selected.id)}</span><span class="cmp-step-change-count">${selected.changeCount}${selected.truncated ? "+" : ""} changes</span></div>${stepShowAll}${parts.join("\n")}</article>`;
	}
	return `<div class="cmp-step-layout">${navigator}<div class="cmp-step-stage">${runHeaders}${content}</div></div>`;
}

function renderDiff(
	entries: DiffEntry[],
	cap: number,
	jsonMode: "raw" | "tree",
	showAllHref?: string,
): string {
	if (entries.length === 0) {
		return '<div class="cmp-empty"><span class="cmp-empty-ic">✓</span>Results are identical.</div>';
	}
	const rows = entries
		.map((entry) => {
			const cls =
				entry.kind === "added"
					? "diff-add"
					: entry.kind === "removed"
						? "diff-del"
						: "diff-chg";
			const sign =
				entry.kind === "added" ? "+" : entry.kind === "removed" ? "−" : "~";
			const before =
				entry.kind === "added" ? "" : renderDiffValue(entry.before, jsonMode);
			const after =
				entry.kind === "removed" ? "" : renderDiffValue(entry.after, jsonMode);
			return `<div class="card cmp-diff ${cls}">
<div class="diff-path"><span class="cmp-sign">${sign}</span>${esc(entry.path)}</div>
${entry.kind === "changed" ? `<div class="grid2 cmp-cols"><div class="col"><div class="cmp-col-label">before</div>${before}</div><div class="col"><div class="cmp-col-label">after</div>${after}</div></div>` : before + after}
</div>`;
		})
		.join("\n");
	const truncated =
		entries.length >= cap
			? `<p class="kv">Showing the first ${cap} changes.${showAllHref ? ` <a href="${esc(showAllHref)}">Show all</a>.` : ""}</p>`
			: "";
	return truncated + rows;
}

// ---------- datasets ----------

interface DatasetPreview {
	exists: boolean;
	path: string;
	sizeBytes?: number;
	summary?: SummaryRow[];
	content?: string;
	contentChars?: number;
	truncated?: boolean;
}

/** Dataset shape summary row: value type + counts (for chips). */
interface SummaryRow {
	key?: string;
	type: "array" | "object" | "string" | "number" | "boolean" | "null" | "text";
	count?: number;
	detail?: string;
}

function summaryTypeOf(value: unknown): SummaryRow["type"] {
	if (value === null) return "null";
	if (typeof value === "string") return "string";
	if (typeof value === "number") return "number";
	if (typeof value === "boolean") return "boolean";
	return "text";
}

/** Summarize a JSON dataset: top-level shape + keys/lengths. */
function summarizeJson(value: unknown, indent = ""): SummaryRow[] {
	if (Array.isArray(value)) {
		const rows: SummaryRow[] = [
			{ key: "(root)", type: "array", count: value.length },
		];
		if (value.length > 0 && value[0] && typeof value[0] === "object") {
			const keys = Object.keys(value[0] as Record<string, unknown>);
			rows.push({
				key: "element",
				type: "object",
				detail: `${indent}{ ${keys.slice(0, 12).join(", ")}${keys.length > 12 ? ", …" : ""} }`,
			});
		}
		return rows;
	}
	if (value && typeof value === "object") {
		const rows: SummaryRow[] = [];
		for (const [key, child] of Object.entries(value)) {
			if (Array.isArray(child)) {
				rows.push({ key, type: "array", count: child.length });
			} else if (child && typeof child === "object") {
				rows.push({ key, type: "object" });
			} else {
				const repr = JSON.stringify(child);
				rows.push({
					key,
					type: summaryTypeOf(child),
					detail:
						repr && repr.length > 80 ? `${repr.slice(0, 80)}…` : (repr ?? ""),
				});
			}
		}
		return rows;
	}
	return [
		{
			key: "(root)",
			type: summaryTypeOf(value),
			detail: `${indent}${JSON.stringify(value)}`,
		},
	];
}

/** Value type chip + element count. */
function typeChip(row: SummaryRow): string {
	return `<span class="ds-chip t-${row.type}">${row.type}</span>${
		row.count !== undefined
			? `<span class="ds-count">× ${row.count.toLocaleString()}</span>`
			: ""
	}`;
}

/** Shape summary table: key -> type -> detail. */
function renderSummary(rows: SummaryRow[] | undefined): string {
	if (!rows || rows.length === 0) return '<p class="kv">—</p>';
	return `<table class="ds-summary">${rows
		.map(
			(row) => `<tr>
<td class="ds-sum-key mono">${esc(row.key ?? "")}</td>
<td class="ds-sum-type">${typeChip(row)}</td>
<td class="ds-sum-detail">${esc(row.detail ?? "")}</td>
</tr>`,
		)
		.join("\n")}</table>`;
}

/** Human-readable byte size: preserves exact bytes alongside KB/MB. */
function fmtBytes(bytes: number): string {
	const base = `${bytes.toLocaleString()} bytes`;
	if (bytes >= 1_048_576)
		return `${base} (${(bytes / 1_048_576).toFixed(1)} MB)`;
	if (bytes >= 1024) return `${base} (${(bytes / 1024).toFixed(1)} KB)`;
	return base;
}

function fmtBytesCompact(bytes: number): string {
	if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
	if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${bytes.toLocaleString()} B`;
}

function renderDatasetStructure(rows: SummaryRow[] | undefined): string {
	if (!rows || rows.length === 0) return '<p class="kv">—</p>';
	return `<table class="dataset-structure du-table du-table-sm">
<thead><tr><th>Field</th><th>Type</th><th class="num">Count</th></tr></thead>
<tbody>${rows
		.map(
			(row) => `<tr>
<td><span class="dataset-field mono">${esc(row.key ?? "")}</span>${row.detail ? `<div class="dataset-field-detail" title="${esc(row.detail)}">${esc(row.detail)}</div>` : ""}</td>
<td><span class="ds-chip t-${row.type}">${row.type}</span></td>
<td class="num dataset-count">${row.count === undefined ? "—" : esc(row.count.toLocaleString())}</td>
</tr>`,
		)
		.join("\n")}</tbody>
</table>`;
}

async function loadDatasetPreview(ref: string): Promise<DatasetPreview> {
	const { readFile, stat } = await import("node:fs/promises");
	const { default: path } = await import("node:path");
	const resolved = path.resolve(ref);
	// Restrict to the project root: dataset_ref comes from recorded runs,
	// and disk reads must never traverse outside cwd.
	if (path.relative(process.cwd(), resolved).startsWith("..")) {
		return { exists: false, path: resolved };
	}
	try {
		const info = await stat(resolved);
		const raw = await readFile(resolved, "utf8");
		const CAP = 60_000;
		let content = raw;
		let truncated = false;
		if (raw.length > CAP) {
			content = raw.slice(0, CAP);
			truncated = true;
		}
		let summary: SummaryRow[] | undefined;
		try {
			summary = summarizeJson(JSON.parse(raw));
		} catch {
			summary = [
				{ key: "(file)", type: "text", detail: "not JSON — shown as text" },
			];
		}
		return {
			exists: true,
			path: resolved,
			sizeBytes: info.size,
			summary,
			content,
			contentChars: raw.length,
			truncated,
		};
	} catch {
		return { exists: false, path: resolved };
	}
}

function datasetLink(ref: string): string {
	return `<a href="/datasets?path=${encodeURIComponent(ref)}"><span class="mono ds-path">${esc(ref)}</span></a>`;
}

async function datasetSection(
	ref: string,
	open = false,
	jsonMode: "raw" | "tree" = "raw",
): Promise<string> {
	const preview = await loadDatasetPreview(ref);
	if (!preview.exists) {
		return `<div class="ds-empty"><span class="ds-empty-icon">∅</span><div>
<div class="ds-empty-title">File not found on disk</div>
<div class="mono ds-path">${datasetLink(ref)}</div>
<div class="kv">${esc(preview.path)}</div>
</div></div>`;
	}
	return `
${kvTable([
	["file", `${datasetLink(ref)}`],
	["size", fmtBytes(preview.sizeBytes ?? 0)],
])}
<div class="card ds-summary-card">${renderSummary(preview.summary)}</div>
${detailsBlock("content", jsonBlock(preview.content ?? "", 60_000, jsonMode, preview.contentChars), open)}`;
}

async function datasetsPage(
	client: Client,
	datasetPath: string | undefined,
	chrome: { prefs: Prefs; selfUrl: string },
	showAllRuns = false,
	search = "",
	actions?: UiRunController,
): Promise<string> {
	if (!datasetPath) {
		const datasets = await client.execute(
			`SELECT dataset_ref,
			        COUNT(*) AS runs,
			        COUNT(DISTINCT probe_id) AS probes,
			        MAX(started_at) AS last_used
			 FROM runs GROUP BY dataset_ref ORDER BY last_used DESC`,
		);
		const query = search.trim().toLowerCase();
		const visibleDatasets = query
			? datasets.rows.filter((row) =>
					String(row.dataset_ref).toLowerCase().includes(query),
				)
			: datasets.rows;
		const tableHtml =
			visibleDatasets.length === 0
				? `<div class="ds-empty"><span class="ds-empty-icon">∅</span><div>
<div class="ds-empty-title">${datasets.rows.length === 0 ? "No datasets yet" : "No matching datasets"}</div>
<div class="kv">${datasets.rows.length === 0 ? "No run has recorded dataset_ref yet — datasets will appear after the first run." : `Nothing matches “${esc(search)}”.`}</div>
</div></div>`
				: `<table class="ds-table dataset-catalog du-table du-table-sm du-table-zebra">
<thead><tr><th>Dataset</th><th>Type</th><th class="num">Runs</th><th class="num">Probes</th><th>Last used</th></tr></thead>
<tbody>${visibleDatasets
						.map((row) => {
							const ref = String(row.dataset_ref);
							const parts = ref.split(/[\\/]/);
							const filename = parts.pop() || ref;
							const directory = parts.join("/");
							const type = ref.endsWith(".result.json")
								? "run result"
								: "dataset";
							return `<tr>
<td><a class="dataset-row-link" href="/datasets?path=${encodeURIComponent(ref)}" aria-label="Open ${esc(ref)}"><strong>${esc(filename)}</strong><span class="dataset-directory mono">${esc(directory)}</span></a></td>
<td><span class="du-badge du-badge-sm ${type === "dataset" ? "du-badge-info" : "du-badge-neutral"}">${type}</span></td>
<td class="num">${esc(row.runs)}</td>
<td class="num">${esc(row.probes)}</td>
<td><time class="ds-time" datetime="${esc(row.last_used)}" title="${esc(row.last_used)}">${esc(fmtDateTime(row.last_used))}</time></td>
</tr>`;
						})
						.join("\n")}</tbody>
</table>`;
		const body = `
<div class="page-heading dataset-catalog-heading"><h1>Datasets</h1><form class="dataset-search" action="/datasets" method="get" role="search"><label class="sr-only" for="dataset-search">Search datasets</label><input id="dataset-search" type="search" name="q" value="${esc(search)}" class="du-input du-input-sm" placeholder="Search datasets" autocomplete="off"></form></div>
${tableHtml}`;
		return page("datasets", body, false, chrome);
	}
	const preview = await loadDatasetPreview(datasetPath);
	const stats = await client.execute({
		sql: `SELECT COUNT(*) AS runs, COUNT(DISTINCT probe_id) AS probes
		      FROM runs WHERE dataset_ref = ?`,
		args: [datasetPath],
	});
	const totalRuns = Number(stats.rows[0]?.runs ?? 0);
	const totalProbes = Number(stats.rows[0]?.probes ?? 0);
	const runs = await client.execute({
		sql: `${RUN_SELECT} WHERE r.dataset_ref = ? ORDER BY r.started_at DESC${showAllRuns ? "" : " LIMIT 100"}`,
		args: [datasetPath],
	});
	const summaryHtml = preview.exists
		? renderDatasetStructure(preview.summary)
		: `<div class="ds-empty"><span class="ds-empty-icon">∅</span><div>
<div class="ds-empty-title">File not found on disk</div>
<div class="mono ds-path">${esc(preview.path)}</div>
<div class="kv">Runs referenced this dataset, but the file was deleted or its path changed.</div>
</div></div>`;
	const rawHtml = preview.exists
		? `<section class="dataset-raw">${detailsBlock(
				"Raw content",
				jsonBlock(
					preview.content ?? "",
					60_000,
					chrome.prefs.json,
					preview.contentChars,
				),
			)}</section>`
		: "";
	const runsNote =
		totalRuns > runs.rows.length
			? `<p class="kv">Showing the latest ${runs.rows.length} of ${totalRuns} runs. <a href="/datasets?path=${encodeURIComponent(datasetPath)}&amp;runs=all">Show all</a>.</p>`
			: "";
	const pathParts = datasetPath.split(/[\\/]/);
	const basename = pathParts.pop() || datasetPath;
	const parent = pathParts.at(-1) ?? "";
	const body = `
<nav class="du-breadcrumbs dataset-breadcrumbs" aria-label="Breadcrumb"><ul><li><a href="/datasets">Datasets</a></li>${parent ? `<li>${esc(parent)}</li>` : ""}<li aria-current="page">${esc(basename)}</li></ul></nav>
<h1 class="dataset-detail-title" title="${esc(datasetPath)}">${esc(basename)}</h1>
<p class="dataset-detail-meta">${preview.exists ? fmtBytesCompact(preview.sizeBytes ?? 0) : "File unavailable"} · ${totalRuns} ${totalRuns === 1 ? "run" : "runs"} · ${totalProbes} ${totalProbes === 1 ? "probe" : "probes"}</p>
<div class="dataset-detail-grid">
<section class="dataset-structure-col"><h2>Structure</h2>${summaryHtml}</section>
<section class="dataset-runs-col"><h2>Runs using this dataset</h2>${runsNote}<div class="dataset-runs-table">${runTable(runs.rows, true, actions, chrome.selfUrl)}</div></section>
</div>
${rawHtml}`;
	return page(`dataset ${datasetPath}`, body, false, chrome);
}

// ---------- definition rendering (workflow io, agents, inferences) ----------

/** Compact JSON Schema summary: object fields / array / enum / primitive type. */
function schemaSummary(schema: unknown, depth = 0): string {
	if (!schema || typeof schema !== "object") return "—";
	const node = schema as Record<string, unknown>;
	if (node.completeness === true && node.schema) {
		return schemaSummary(node.schema, depth);
	}
	if (Array.isArray(node.enum)) {
		const values = node.enum.map((v) => String(v));
		return `enum: ${values.slice(0, 8).join(" | ")}${values.length > 8 ? ` (+${values.length - 8})` : ""}`;
	}
	const union = Array.isArray(node.anyOf)
		? node.anyOf
		: Array.isArray(node.oneOf)
			? node.oneOf
			: undefined;
	if (union) {
		const variants = union
			.slice(0, 3)
			.map((variant) => schemaSummary(variant, depth + 1));
		return `${variants.join(" | ")}${union.length > variants.length ? ` | …(+${union.length - variants.length})` : ""}`;
	}
	const type = Array.isArray(node.type) ? node.type.join("|") : node.type;
	if (
		type === "object" &&
		node.properties &&
		typeof node.properties === "object"
	) {
		const required = new Set(
			Array.isArray(node.required) ? (node.required as string[]) : [],
		);
		const entries = Object.entries(node.properties as Record<string, unknown>);
		const lines = entries
			.slice(0, depth === 0 ? 24 : 8)
			.map(
				([key, child]) =>
					`${key}${required.has(key) ? "" : "?"}: ${schemaSummary(child, depth + 1)}`,
			);
		return entries.length > lines.length
			? `${lines.join("; ")}; …(+${entries.length - lines.length})`
			: lines.join("; ");
	}
	if (type === "array") {
		return `[${schemaSummary(node.items, depth + 1)}]`;
	}
	if (typeof node.const !== "undefined")
		return `const ${JSON.stringify(node.const)}`;
	return String(type ?? "any");
}

function schemaDetails(
	label: string,
	schema: unknown,
	jsonMode: "raw" | "tree" = "raw",
	open = false,
	allowedSets?: Readonly<Record<string, readonly unknown[]>>,
): string {
	if (schema === undefined || schema === null) return "";
	const special = schema as Record<string, unknown>;
	if (special.factory === true)
		return `<div class="kv">${esc(label)}: factory(allowed) — schema is built from the input</div>`;
	const human = renderSchema(schema, { allowedSets });
	const raw = `<div class="schema-raw">${detailsBlock("raw schema", jsonBlock(schema, 200_000, jsonMode))}</div>`;
	return detailsBlock(
		`${label}: ${esc(schemaSummary(schema).slice(0, 180))}`,
		human + raw,
		open,
	);
}

function definitionSchemaDetails(
	label: string,
	schema: unknown,
	jsonMode: "raw" | "tree",
	open: boolean,
): string {
	if (schema === undefined || schema === null) {
		return `<div class="definition-schema-missing"><strong>${esc(label)}</strong><span>not recorded</span></div>`;
	}
	return schemaDetails(label, schema, jsonMode, open);
}

interface DefinitionInference {
	name?: string;
	agent?: {
		name?: string;
		model?: string;
		instructions?: string;
		maxRetries?: number;
		providerOptions?: unknown;
		callDefaults?: unknown;
	};
	prompt?: { template?: string; vars?: string[] };
	allowedSets?: string[];
	validators?: Array<{ kind?: string; universe?: string }>;
	callOptions?: unknown;
	input?: unknown;
	output?: unknown;
}

interface DefinitionContent {
	description?: string;
	version?: unknown;
	workflow?: { id?: string; name?: string; input?: unknown; result?: unknown };
	inferences?: DefinitionInference[];
}

function schemasForAttempt(
	inferences: DefinitionInference[] | undefined,
	attempt: Record<string, unknown>,
): { input?: unknown; output?: unknown } | undefined {
	const stage = String(attempt.stage ?? "");
	const byStage = inferences?.find((candidate) => candidate.name === stage);
	const agentName = String(attempt.agent_name ?? "");
	const byAgent = inferences?.filter(
		(candidate) => candidate.agent?.name === agentName,
	);
	const inference = byStage ?? (byAgent?.length === 1 ? byAgent[0] : undefined);
	return inference
		? { input: inference.input, output: inference.output }
		: undefined;
}

function renderWorkflowIo(
	workflow: DefinitionContent["workflow"],
	jsonMode: "raw" | "tree" = "raw",
	open = false,
): string {
	if (!workflow) {
		return '<div class="empty-box">This definition was recorded before workflow structure was introduced. Data will appear after the next run.</div>';
	}
	return `
${kvTable([
	[
		"workflow",
		`<span class="mono">${esc(workflow.id ?? "?")}</span>${workflow.name ? ` · ${esc(workflow.name)}` : ""}`,
	],
])}
${definitionSchemaDetails("workflow input", workflow.input, jsonMode, open)}
${definitionSchemaDetails("workflow result", workflow.result, jsonMode, open)}`;
}

function providerPinText(providerOptions: unknown): string {
	const providers = recordOf(providerOptions);
	if (!providers) return "not pinned";
	const parts: string[] = [];
	for (const [providerName, providerValue] of Object.entries(providers)) {
		const provider = recordOf(providerValue);
		const routing = recordOf(provider?.provider);
		const only = Array.isArray(routing?.only) ? routing.only.map(String) : [];
		const order = Array.isArray(routing?.order)
			? routing.order.map(String)
			: [];
		if (only.length > 0) parts.push(`${providerName}: only ${only.join(", ")}`);
		else if (order.length > 0)
			parts.push(`${providerName}: order ${order.join(" → ")}`);
		if (routing?.allow_fallbacks === false) parts.push("fallbacks disabled");
		if (routing?.require_parameters === true) parts.push("parameters required");
	}
	return parts.length > 0
		? parts.join(" · ")
		: "recorded options, no routing pin";
}

function renderInferences(
	inferences: DefinitionInference[] | undefined,
	jsonMode: "raw" | "tree" = "raw",
	open = false,
	section: "all" | "agents" | "inferences" = "all",
): string {
	if (!inferences || inferences.length === 0) {
		return section === "agents"
			? '<p class="kv">No agents.</p>'
			: '<p class="kv">No inferences (or the definition uses an older format).</p>';
	}
	const agents = inferences;
	const agentsHtml =
		agents.length === 0
			? '<p class="kv">No agents.</p>'
			: `<div class="definition-agent-grid">${agents
					.map((inf) => {
						const prompt = inf.prompt?.template;
						const promptPreview = prompt
							? prompt.replace(/\s+/g, " ").trim().slice(0, 280)
							: "No prompt template recorded.";
						return `<article class="definition-agent-card">
<div class="definition-agent-head"><div><h4 class="mono">${esc(inf.agent?.name ?? inf.name ?? "unnamed agent")}</h4><span class="kv">inference <span class="mono">${esc(inf.name ?? "?")}</span></span></div><span class="definition-model mono">${esc(inf.agent?.model ?? "model not recorded")}</span></div>
<div class="definition-agent-meta"><span><strong>Provider</strong> ${esc(providerPinText(inf.agent?.providerOptions))}</span>${inf.agent?.maxRetries !== undefined ? `<span><strong>Retries</strong> ${esc(inf.agent.maxRetries)}</span>` : ""}</div>
${inf.agent?.instructions ? `<p class="definition-agent-instructions">${esc(inf.agent.instructions)}</p>` : ""}
<div class="definition-prompt-preview"><span>Prompt preview</span><p>${esc(promptPreview)}${prompt && promptPreview.length < prompt.replace(/\s+/g, " ").trim().length ? "…" : ""}</p></div>
${prompt ? detailsBlock(`Full prompt · ${prompt.length.toLocaleString()} chars`, pre(prompt), open) : ""}
${inf.agent?.providerOptions ? detailsBlock("Provider options", jsonBlock(inf.agent.providerOptions, 30_000, jsonMode), open) : ""}
${inf.agent?.callDefaults ? detailsBlock("Call defaults", jsonBlock(inf.agent.callDefaults, 30_000, jsonMode), open) : ""}
${inf.callOptions ? detailsBlock("Call options", jsonBlock(inf.callOptions, 30_000, jsonMode), open) : ""}
</article>`;
					})
					.join("\n")}</div>`;
	const inferencesHtml = inferences
		.map((inf) => {
			const prompt = inf.prompt?.template;
			const body = [
				kvTable([
					["agent", `<span class="mono">${esc(inf.agent?.name ?? "—")}</span>`],
					...(inf.allowedSets && inf.allowedSets.length > 0
						? [
								[
									"allowedSets",
									inf.allowedSets
										.map(
											(s) =>
												`<span class="du-badge du-badge-sm du-badge-neutral">${esc(s)}</span>`,
										)
										.join(" "),
								] as [string, string],
							]
						: []),
					...(inf.validators && inf.validators.length > 0
						? [
								[
									"validators",
									inf.validators
										.map(
											(v) =>
												`<span class="du-badge du-badge-sm du-badge-info">${esc(v.kind ?? "custom")}${v.universe ? `(${esc(v.universe)})` : ""}</span>`,
										)
										.join(" "),
								] as [string, string],
							]
						: []),
					...(inf.prompt?.vars
						? [
								[
									"vars",
									`<span class="mono">${esc(inf.prompt.vars.join(", "))}</span>`,
								] as [string, string],
							]
						: []),
					...(inf.agent?.maxRetries !== undefined
						? [["maxRetries", esc(inf.agent.maxRetries)] as [string, string]]
						: []),
				]),
				inf.agent?.providerOptions
					? detailsBlock(
							"providerOptions",
							jsonBlock(inf.agent.providerOptions, 30_000, jsonMode),
							open,
						)
					: "",
				inf.agent?.callDefaults
					? detailsBlock(
							"callDefaults",
							jsonBlock(inf.agent.callDefaults, 30_000, jsonMode),
							open,
						)
					: "",
				inf.callOptions
					? detailsBlock(
							"callOptions",
							jsonBlock(inf.callOptions, 30_000, jsonMode),
							open,
						)
					: "",
				prompt
					? detailsBlock(
							`prompt template (${prompt.length.toLocaleString()} chars)`,
							pre(prompt),
							open,
						)
					: "",
				schemaDetails("input schema", inf.input, jsonMode, open),
				schemaDetails("output schema", inf.output, jsonMode, open),
			].join("\n");
			return `<div class="inf-card">${detailsBlock(
				`<span class="mono">${esc(inf.name ?? "?")}</span>`,
				body,
				open,
			)}</div>`;
		})
		.join("\n");
	if (section === "agents") return agentsHtml;
	if (section === "inferences") return inferencesHtml;
	return `<h3 class="subsec">Agents</h3>
${agentsHtml}
<h3 class="subsec">Inferences</h3>
${inferencesHtml}`;
}

function definitionSection(
	id: string,
	title: string,
	subtitle: string,
	body: string,
	className = "",
): string {
	return `<section class="definition-section ${className}" data-definition-section="${esc(id)}"><div class="definition-section-heading"><h3>${esc(title)}</h3><span>${esc(subtitle)}</span></div>${body}</section>`;
}

function definitionCollectionBadges(rows: SummaryRow[] | undefined): string {
	const collections = (rows ?? []).filter(
		(row) => row.type === "array" && row.count !== undefined,
	);
	if (collections.length === 0)
		return '<span class="kv">No top-level collections</span>';
	return `${collections
		.slice(0, 3)
		.map(
			(row) =>
				`<span class="definition-collection"><strong>${esc(row.count)}</strong> ${esc(row.key ?? "(root)")}</span>`,
		)
		.join(
			"",
		)}${collections.length > 3 ? `<span class="kv">+${collections.length - 3} more</span>` : ""}`;
}

function definitionSummaryValue(
	rows: SummaryRow[] | undefined,
	key: string,
): string | undefined {
	const detail = rows?.find((row) => row.key === key)?.detail;
	if (!detail) return undefined;
	const parsed = tryParse(detail);
	return parsed === undefined ? detail : String(parsed);
}

function definitionFieldRule(
	comparison: import("./stability").FieldComparison,
): { mechanism: string; explanation: string; source?: string } {
	const { type, threshold, features } = resolveFieldRule(comparison);
	if (typeof type === "function") {
		const name = type.name || "anonymous";
		return {
			mechanism: `custom ${name} ≥ ${threshold}`,
			explanation:
				"Probe-owned score for two whole items; the value gates a match.",
			source: type.toString(),
		};
	}
	switch (type) {
		case "exact":
			return {
				mechanism: "exact",
				explanation: "Values must be identical (===).",
			};
		case "normalized":
			return {
				mechanism: "normalized equality",
				explanation:
					"normalizeText (NFKC + lowercase) must produce the same value.",
			};
		case "set":
			return {
				mechanism: `set Jaccard ≥ ${threshold}`,
				explanation: "Overlap of the two value sets: |A ∩ B| / |A ∪ B|.",
			};
		case "embedding":
			return {
				mechanism: `embedding cosine ≥ ${threshold}`,
				explanation:
					"Cosine similarity of this field’s raw text embeddings gates a match.",
			};
		case "features": {
			const parts = (features ?? []).map((feature) => {
				const ruleText =
					typeof feature.type === "function"
						? `custom ≥ ${feature.threshold}`
						: feature.type === "exact" || feature.type === "normalized"
							? feature.type
							: `${feature.type} ≥ ${feature.threshold}`;
				return `${feature.feature}: ${ruleText}`;
			});
			return {
				mechanism: `features AND (${parts.join(", ") || "no rules"})`,
				explanation:
					"The value is decomposed into extracted features; every feature must pass its own rule (AND-gate / veto), the field score is the weakest feature.",
			};
		}
		default:
			return {
				mechanism: String(type),
				explanation: "Unknown comparison mechanism; shown as recorded.",
			};
	}
}

function renderDefinitionPipeline(
	graph: { nodes?: GraphNode[] } | undefined,
	llmRows: Array<Record<string, unknown>>,
): string {
	const llmByStage = new Map<string, Array<{ agent: string; model: string }>>();
	for (const row of llmRows) {
		const stage = String(row.stage ?? "");
		if (!stage) continue;
		const entries = llmByStage.get(stage) ?? [];
		entries.push({
			agent: String(row.agent_name ?? ""),
			model: String(row.model_requested ?? ""),
		});
		llmByStage.set(stage, entries);
	}
	const nodes = graph?.nodes ?? [];
	const rendered = nodes
		.map((node, index) => {
			const id = String(node.id ?? `step-${index + 1}`);
			const ownLlm = llmByStage.get(id);
			const childLlm = (node.children ?? []).some((child) =>
				llmByStage.has(String(child.id ?? "")),
			);
			const isLlm = Boolean(ownLlm || childLlm);
			const children = (node.children ?? [])
				.map((child) => {
					const childId = String(child.id ?? "");
					const childCalls = llmByStage.get(childId) ?? ownLlm;
					const childIsLlm = Boolean(childCalls);
					return `<li><span class="mono">${esc(childId || "item")}</span><span class="kv">per item</span><span class="du-badge du-badge-sm ${childIsLlm ? "du-badge-info" : "du-badge-neutral"}">${childIsLlm ? "LLM" : "code"}</span>${childCalls?.[0]?.agent ? `<span class="kv">${esc(childCalls[0].agent)}</span>` : ""}</li>`;
				})
				.join("");
			return `<li class="definition-pipeline-step${isLlm ? " is-llm" : ""}"><span class="definition-step-index">${index + 1}</span><div class="definition-step-main"><div class="definition-step-title"><strong class="mono">${esc(id)}</strong><span class="du-badge du-badge-sm ${isLlm ? "du-badge-info" : "du-badge-neutral"}">${isLlm ? "LLM" : "code"}</span></div><div class="definition-step-meta">${esc(node.pattern ?? node.type ?? "step")} · ${esc(node.type ?? "unknown")}${ownLlm?.[0]?.agent ? ` · ${esc(ownLlm[0].agent)}` : ""}</div>${children ? `<ol class="definition-step-children">${children}</ol>` : ""}</div></li>`;
		})
		.join("");
	return rendered
		? `<ol class="definition-pipeline-list">${rendered}</ol><p class="definition-footnote">LLM markers and agent names come from attempts journaled for the recorded definition hash. Code means no LLM call was observed; an unexecuted branch may still contain an inference.</p>`
		: '<div class="definition-empty">No workflow graph was recorded for this definition.</div>';
}

async function renderDefinitionDatasets(
	probeId: string,
	runRows: Array<Record<string, unknown>>,
): Promise<string> {
	const byRef = new Map<string, Array<Record<string, unknown>>>();
	for (const run of runRows) {
		const ref = String(run.dataset_ref ?? "");
		if (!ref) continue;
		const entries = byRef.get(ref) ?? [];
		entries.push(run);
		byRef.set(ref, entries);
	}
	const entries = [...byRef.entries()].slice(0, 4);
	if (entries.length === 0)
		return '<div class="definition-empty">No datasets have been used in recorded runs.</div>';
	const previews = await Promise.all(
		entries.map(([ref]) => loadDatasetPreview(ref)),
	);
	const cards = entries
		.map(([ref, datasetRuns], index) => {
			const latest = datasetRuns[0];
			const preview = previews[index];
			return `<article class="definition-dataset-card"><div class="definition-dataset-head"><a href="/datasets?path=${encodeURIComponent(ref)}" title="${esc(ref)}"><strong>${esc(lastPathSegment(ref))}</strong></a><span class="kv">${datasetRuns.length} recent ${datasetRuns.length === 1 ? "run" : "runs"}</span></div><div class="definition-dataset-path mono">${esc(ref)}</div><div class="definition-collection-list">${preview?.exists ? definitionCollectionBadges(preview.summary) : '<span class="kv">file unavailable</span>'}</div><div class="definition-dataset-latest"><span>latest</span><span class="du-badge du-badge-sm du-badge-neutral">${esc(latest?.kind ?? "unknown")}</span>${badge(String(latest?.status ?? "unknown"))}<a class="mono" href="/runs/${encodeURIComponent(String(latest?.run_id ?? ""))}">${esc(short(String(latest?.run_id ?? "")))}</a><time datetime="${esc(latest?.started_at)}">${esc(relativeTime(latest?.started_at))}</time></div></article>`;
		})
		.join("");
	return `<div class="definition-dataset-grid">${cards}</div>${byRef.size > entries.length ? `<p class="definition-footnote">Showing the ${entries.length} most recently used of ${byRef.size} datasets. <a href="/probes/${encodeURIComponent(probeId)}">See run history →</a></p>` : ""}`;
}

function renderDefinitionGolden(
	binding: import("./runtime").ProbeDefinition["golden"],
	goldenRows: Array<Record<string, unknown>>,
	filePreview: DatasetPreview | undefined,
): string {
	if (!binding || (!binding.file && !binding.set)) {
		return '<div class="definition-empty"><span class="du-badge du-badge-sm du-badge-neutral">not bound</span><p>No golden file or journal set is declared. Stability measures run-to-run repeatability only.</p></div>';
	}
	if (binding.file) {
		if (!filePreview?.exists) {
			return `<div class="definition-empty"><span class="du-badge du-badge-sm du-badge-neutral">file unavailable</span><p>${datasetLink(binding.file)}</p></div>`;
		}
		const status = definitionSummaryValue(filePreview.summary, "status");
		const version =
			definitionSummaryValue(filePreview.summary, "version") ??
			definitionSummaryValue(filePreview.summary, "$schema") ??
			definitionSummaryValue(filePreview.summary, "schemaVersion");
		const asOf = definitionSummaryValue(filePreview.summary, "asOf");
		return `<div class="definition-golden-head"><a href="/datasets?path=${encodeURIComponent(binding.file)}" title="${esc(binding.file)}"><strong>${esc(lastPathSegment(binding.file))}</strong></a>${status ? badge(status) : '<span class="du-badge du-badge-sm du-badge-neutral">status not declared</span>'}</div><div class="definition-golden-path mono">${esc(binding.file)}</div><dl class="definition-facts"><div><dt>version / schema</dt><dd>${esc(version ?? "not declared")}</dd></div>${asOf ? `<div><dt>as of</dt><dd>${esc(asOf)}</dd></div>` : ""}</dl><div class="definition-collection-list">${definitionCollectionBadges(filePreview.summary)}</div><a class="definition-inline-link" href="/datasets?path=${encodeURIComponent(binding.file)}">Open golden file →</a>`;
	}
	const setName = String(binding.set);
	const approvedStatus = GOLDEN_SET_STATUSES.find(
		(status) => GOLDEN_SET_TONES[status] === "success",
	);
	const candidates = goldenRows
		.filter((row) => String(row.name) === setName)
		.sort((a, b) => Number(b.version) - Number(a.version));
	const resolved = candidates.find(
		(row) => approvedStatus && row.status === approvedStatus,
	);
	const shown = resolved ?? candidates[0];
	if (!shown) {
		return `<div class="definition-empty"><span class="du-badge du-badge-sm du-badge-neutral">not found</span><p>Journal set <span class="mono">${esc(setName)}</span> does not exist.</p></div>`;
	}
	return `<div class="definition-golden-head"><a href="/golden/${encodeURIComponent(String(shown.golden_id))}"><strong>${esc(shown.name)}</strong></a>${badge(String(shown.status))}</div><dl class="definition-facts"><div><dt>version</dt><dd>v${esc(shown.version)}</dd></div><div><dt>items</dt><dd>${esc(shown.total_items ?? "—")}</dd></div><div><dt>golden id</dt><dd class="mono">${esc(shown.golden_id)}</dd></div></dl>${!resolved ? `<p class="definition-warning">No ${esc(approvedStatus ?? "active")} version resolved; stability cannot use this set yet.</p>` : ""}<a class="definition-inline-link" href="/golden/${encodeURIComponent(String(shown.golden_id))}">Open golden set →</a>`;
}

interface ProbeDefinitionRenderInput {
	client: Client;
	probeId: string;
	content: DefinitionContent | undefined;
	graph: { nodes?: GraphNode[] } | undefined;
	registered: import("./runtime").ProbeDefinition | undefined;
	fallbackHash: string;
	storedHash: string;
	storedVersion: unknown;
	runs: Array<Record<string, unknown>>;
	goldenRows: Array<Record<string, unknown>>;
	prefs: Prefs;
}

async function renderProbeDefinition(
	input: ProbeDefinitionRenderInput,
): Promise<string> {
	const {
		client,
		probeId,
		content,
		graph,
		registered,
		fallbackHash,
		storedHash,
		runs,
		goldenRows,
		prefs,
	} = input;
	const journalHash = storedHash || fallbackHash;
	const definitionHash = currentProbeHash(registered) ?? journalHash;
	const hashSql = journalHash ? "AND r.probe_hash = ?" : "";
	const journalArgs = journalHash ? [probeId, journalHash] : [probeId];
	const [llmStages, latestResult, checkRows, metricRows] = await Promise.all([
		client.execute({
			sql: `SELECT DISTINCT a.stage, a.agent_name, a.model_requested
			      FROM attempts a JOIN runs r ON r.run_id = a.run_id
			      WHERE r.probe_id = ? ${hashSql} AND a.stage IS NOT NULL
			      ORDER BY a.stage, a.agent_name`,
			args: journalArgs,
		}),
		client.execute({
			sql: `SELECT r.run_id, a.json FROM artifacts a
			      JOIN runs r ON r.run_id = a.run_id
			      WHERE r.probe_id = ? ${hashSql} AND a.name = 'result'
			        AND r.status IN (${SUCCESSFUL_RUN_STATUS_SQL})
			      ORDER BY r.started_at DESC LIMIT 1`,
			args: journalArgs,
		}),
		client.execute({
			sql: `SELECT c.name, c.status, c.run_id FROM checks c
			      JOIN runs r ON r.run_id = c.run_id
			      WHERE r.probe_id = ? ${hashSql}
			      ORDER BY r.started_at DESC, c.created_at DESC`,
			args: journalArgs,
		}),
		client.execute({
			sql: `SELECT m.name FROM metrics m JOIN runs r ON r.run_id = m.run_id
			      WHERE r.probe_id = ? ${hashSql} ORDER BY m.name`,
			args: journalArgs,
		}),
	]);
	const spec = registered?.stability;
	let sampleItems: Array<Record<string, unknown>> = [];
	let itemSampleError = false;
	if (spec && latestResult.rows[0]) {
		try {
			const produced = spec.items(tryParse(latestResult.rows[0].json));
			sampleItems = Array.isArray(produced) ? produced : [];
		} catch {
			itemSampleError = true;
		}
	}
	const [datasetsHtml, goldenFilePreview] = await Promise.all([
		renderDefinitionDatasets(probeId, runs),
		registered?.golden?.file
			? loadDatasetPreview(registered.golden.file)
			: Promise.resolve(undefined),
	]);
	const open = prefs.view === "full";
	const inferences = content?.inferences ?? [];
	const compareEntries = (() => {
		try {
			return Object.entries(resolveCompareRules(spec ?? {}) ?? {});
		} catch {
			return [] as Array<[string, import("./stability").FieldComparison]>;
		}
	})();
	const declaredFieldEntries = Object.entries(spec?.fields ?? {});
	const partition = spec?.partition;
	const partitionText = !partition
		? undefined
		: "extract" in partition
			? "custom extract(result)"
			: `of ${partition.of} · clusterBy ${Array.isArray(partition.clusterBy) ? partition.clusterBy.join(" + ") : partition.clusterBy}`;
	const partitionFields = new Set(
		partition && !("extract" in partition)
			? [
					"kind",
					...(Array.isArray(partition.clusterBy)
						? partition.clusterBy
						: [partition.clusterBy]),
				]
			: [],
	);
	const itemFields = [
		...new Set([
			...declaredFieldEntries.map(([field]) => field),
			// Key discovery across ALL items: keys appearing only beyond the
			// first N items must never be silently dropped
			// (owner rule 2026-11-23).
			...sampleItems.flatMap((item) => Object.keys(item)),
			...compareEntries.map(([field]) => field),
		]),
	];
	const identityField =
		typeof spec?.identity === "string"
			? spec.identity
			: compareEntries.find(([, comparison]) => {
					const { type } = resolveFieldRule(comparison);
					return type === "exact" || type === "normalized";
				})?.[0];
	const firstStringField = sampleItems.length
		? itemFields.find((field) => typeof sampleItems[0]?.[field] === "string")
		: undefined;
	const identityText =
		typeof spec?.identity === "function"
			? "normalizeText(identity(fields)) · custom rule"
			: identityField || firstStringField
				? `normalizeText(String(fields.${identityField ?? firstStringField}))`
				: "normalizeText(first string field) · fallback";
	const stabilityBody = !registered
		? '<div class="definition-empty">The current probe is not available in the registry. Its stability contract was not stored in this historical definition.</div>'
		: !spec
			? '<div class="definition-empty"><span class="du-badge du-badge-sm du-badge-neutral">default</span><p>No probe-specific stability spec. The platform uses its default batch envelope and itemKey identity.</p></div>'
			: `<div class="definition-items"><div class="definition-subhead"><strong>Items</strong><span>${itemSampleError ? "latest result could not be itemized" : latestResult.rows[0] ? `${sampleItems.length} items in latest result` : "fields from compare; no result sample"}</span></div><div class="definition-field-chips">${itemFields.length ? itemFields.map((field) => `<span class="mono">${esc(field)}</span>`).join("") : '<span class="kv">No fields discovered</span>'}</div>${latestResult.rows[0] ? `<a class="definition-inline-link" href="/runs/${encodeURIComponent(String(latestResult.rows[0].run_id))}">Inspect latest result →</a>` : ""}${detailsBlock("items(result) source", pre(spec.items.toString()), open)}</div><div class="definition-identity"><span>Identity</span><code>${esc(identityText)}</code>${typeof spec.identity === "function" ? detailsBlock("identity(fields) source", pre(spec.identity.toString()), open) : ""}</div>${
					declaredFieldEntries.length
						? `<div class="definition-table-wrap"><table class="du-table du-table-sm definition-field-table"><thead><tr><th>Field</th><th>Declared rule</th><th>Used by</th><th>Meaning</th></tr></thead><tbody>${declaredFieldEntries
								.map(([field, declaration]) => {
									const rule = definitionFieldRule(declaration);
									const usedBy = [
										...(spec.identity === field ? ["identity"] : []),
										...(compareEntries.some(
											([candidate]) => candidate === field,
										)
											? ["compare"]
											: []),
										...(partitionFields.has(field) ? ["partition"] : []),
									];
									return `<tr><td class="mono">${esc(field)}</td><td><span class="definition-rule">${esc(rule.mechanism)}</span></td><td>${usedBy.length ? usedBy.map((use) => `<span class="du-badge du-badge-sm du-badge-neutral">${esc(use)}</span>`).join(" ") : '<span class="du-badge du-badge-sm du-badge-neutral">declared</span>'}</td><td>${esc(rule.explanation)}${rule.source ? detailsBlock("custom scorer source", pre(rule.source), open) : ""}</td></tr>`;
								})
								.join(
									"",
								)}</tbody></table></div>${partitionText ? `<div class="definition-partition"><span>Partition</span><code>${esc(partitionText)}</code></div>` : ""}<p class="definition-footnote">Fields are declared once. Compare selects declared fields; partition uses item kind and clusterBy references. Match = all field gates pass. Pairwise similarity = mean field similarity.</p>`
						: `<div class="definition-empty">No declared stability fields. The probe uses its custom match/kernel or the platform default identity matcher.</div>${spec.match ? detailsBlock("match(a, b) source", pre(spec.match.toString()), open) : ""}${spec.kernel ? detailsBlock("kernel(a, b) source", pre(typeof spec.kernel === "function" ? spec.kernel.toString() : spec.kernel), open) : ""}`
				}`;
	const latestChecks = new Map<string, string>();
	for (const row of checkRows.rows) {
		const name = String(row.name);
		if (!latestChecks.has(name)) latestChecks.set(name, String(row.status));
	}
	const allowedSets = inferences.flatMap((inference) =>
		(inference.allowedSets ?? []).map((set) => ({
			inference: inference.name ?? "?",
			set,
		})),
	);
	const validators = inferences.flatMap((inference) =>
		(inference.validators ?? []).map((validator) => ({
			inference: inference.name ?? "?",
			kind: validator.kind ?? "custom",
			universe: validator.universe,
		})),
	);
	const metricNames = [
		...new Set(metricRows.rows.map((row) => String(row.name))),
	];
	const contractsBody = `<div class="definition-contract-summary"><div><span class="definition-contract-label">Post-run checks</span><div class="definition-check-list">${latestChecks.size ? [...latestChecks].map(([name, status]) => `<span class="definition-check"><code>${esc(name)}</code>${badge(status)}</span>`).join("") : `<span class="kv">${registered?.evaluate ? "Evaluate is registered; no checks are recorded for this hash." : "No post-run checks recorded for this hash."}</span>`}</div></div><div><span class="definition-contract-label">Allowed sets</span><div class="definition-check-list">${allowedSets.length ? allowedSets.map((entry) => `<span class="definition-contract-chip"><code>${esc(entry.set)}</code><span>${esc(entry.inference)}</span></span>`).join("") : '<span class="kv">None declared</span>'}</div></div>${validators.length ? `<div><span class="definition-contract-label">Validators</span><div class="definition-check-list">${validators.map((entry) => `<span class="definition-contract-chip"><code>${esc(entry.kind)}</code><span>${esc(entry.inference)}${entry.universe ? ` · ${esc(entry.universe)}` : ""}</span></span>`).join("")}</div></div>` : ""}${metricNames.length ? `<div><span class="definition-contract-label">Metrics</span><div class="definition-check-list">${metricNames.map((name) => `<code class="definition-contract-chip">${esc(name)}</code>`).join("")}</div></div>` : ""}</div><div class="definition-schema-list"><div class="definition-schema-group"><h4>Workflow</h4>${renderWorkflowIo(content?.workflow, prefs.json, open)}</div>${inferences.map((inference) => `<div class="definition-schema-group"><h4>Inference <span class="mono">${esc(inference.name ?? "?")}</span></h4>${definitionSchemaDetails("input", inference.input, prefs.json, open)}${definitionSchemaDetails("output", inference.output, prefs.json, open)}</div>`).join("")}</div>`;
	const description = content?.description
		? `<p class="probe-definition-description">${esc(content.description)}</p>`
		: '<p class="probe-definition-description kv">No description recorded.</p>';
	const registryDrift = Boolean(
		registered && definitionHash && definitionHash !== journalHash,
	);
	return `<div class="probe-passport"><header class="probe-passport-intro"><div>${description}</div><dl class="probe-meta-list"><div><dt>version</dt><dd class="mono">${esc(content?.version ?? input.storedVersion)}</dd></div><div><dt>${registryDrift ? "registry hash" : "definition hash"}</dt><dd class="mono" title="${esc(definitionHash)}">${esc(short(definitionHash))}</dd></div>${registryDrift ? `<div><dt>recorded hash</dt><dd class="mono" title="${esc(journalHash)}">${esc(short(journalHash))}</dd></div>` : ""}<div><dt>registry</dt><dd class="${registryDrift ? "definition-warning" : ""}">${registered ? (registryDrift ? "unrun changes" : "current") : "unavailable"}</dd></div></dl></header>${definitionSection("pipeline", "Pipeline", `${graph?.nodes?.length ?? 0} workflow steps · execution order`, renderDefinitionPipeline(graph, llmStages.rows), "definition-pipeline-section")}<div class="definition-two-col">${definitionSection("stability", "Stability", "what is compared across runs", stabilityBody)}${definitionSection("golden", "Golden", "declared evaluation reference", registered ? renderDefinitionGolden(registered.golden, goldenRows, goldenFilePreview) : '<div class="definition-empty"><span class="du-badge du-badge-sm du-badge-neutral">unknown</span><p>The current registry is unavailable, so the golden binding cannot be resolved.</p></div>')}</div>${definitionSection("datasets", "Datasets", "recently used · journal + file structure", datasetsHtml)}${definitionSection("contracts", "Checks & contracts", "post-run evaluate · allowed values · schemas", contractsBody)}${definitionSection("agents", "Agents", "model · provider routing · full prompt", renderInferences(inferences, prefs.json, open, "agents"))}</div>`;
}

// ---------- workflow graph (SVG) ----------

interface GraphNode {
	id?: string;
	type?: string;
	pattern?: string;
	children?: GraphNode[];
}

interface NodeStatus {
	status: string;
	attempts: number;
}

function nodeStroke(status?: string, type?: string): string {
	if (status === "error" || status === "failed") return "#8a3434";
	if (status === "running" || status === "evaluating") return "#2c62c4";
	if (status === "success" || status === "done" || status === "ok")
		return "#226338";
	if (status === "skipped") return "#4b5260";
	if (type === "foreach") return "#8a6d2c";
	return "#3a4150";
}

/**
 * Platform workflow chains are linear graphs (andThen sequences with foreach
 * and subworkflow nodes), so we render an exact flow layout without external
 * layout engines: nodes stack vertically in execution order with arrows between
 * neighbors and nested item steps inside foreach nodes.
 */
function renderGraphSvg(
	graph: { nodes?: GraphNode[] } | undefined,
	options: {
		statuses?: Map<string, NodeStatus>;
		anchors?: Map<string, string>;
	} = {},
): string {
	const nodes = graph?.nodes ?? [];
	if (nodes.length === 0) return '<p class="kv">No graph recorded.</p>';
	const W = 480;
	const NODE_H = 48;
	const CHILD_H = 30;
	const GAP = 26;
	const PAD = 12;
	const heights = nodes.map((node) =>
		node.children?.length
			? NODE_H + 10 + node.children.length * (CHILD_H + 6)
			: NODE_H,
	);
	const totalH =
		PAD * 2 + heights.reduce((a, b) => a + b, 0) + GAP * (nodes.length - 1);
	const cx = W / 2;
	let y = PAD;
	const parts: string[] = [];
	nodes.forEach((node, index) => {
		const h = heights[index];
		const id = String(node.id ?? "?");
		const status = options.statuses?.get(id);
		const stroke = nodeStroke(status?.status, node.type);
		const anchor = options.anchors?.get(id);
		const open = anchor ? `<a href="#${esc(anchor)}">` : "";
		const close = anchor ? "</a>" : "";
		const subtitle = status
			? `${node.pattern ?? node.type ?? ""} · ${status.status}${status.attempts > 0 ? ` · ${status.attempts} attempts` : ""}`
			: `${node.pattern ?? ""}${node.pattern && node.type ? " · " : ""}${node.type ?? ""}`;
		parts.push(`${open}<rect x="24" y="${y}" width="${W - 48}" height="${h}" rx="8" fill="#15181f" stroke="${stroke}" stroke-width="1.6"/>
<text x="40" y="${y + 21}" fill="#d7dae0" font-size="13" font-family="ui-monospace, Menlo, monospace">${esc(id)}</text>
<text x="40" y="${y + 38}" fill="#9aa0ac" font-size="11">${esc(subtitle)}</text>${close}`);
		(node.children ?? []).forEach((child, childIndex) => {
			const childY = y + NODE_H + 8 + childIndex * (CHILD_H + 6);
			parts.push(`<rect x="56" y="${childY}" width="${W - 112}" height="${CHILD_H}" rx="6" fill="#101319" stroke="#333a47"/>
<text x="68" y="${childY + 19}" fill="#7aa2f7" font-size="11.5" font-family="ui-monospace, Menlo, monospace">${esc(child.id ?? "?")} <tspan fill="#6b7280">per item</tspan></text>`);
		});
		if (index < nodes.length - 1) {
			parts.push(
				`<line x1="${cx}" y1="${y + h}" x2="${cx}" y2="${y + h + GAP - 4}" stroke="#4b5260" stroke-width="1.5" marker-end="url(#arr)"/>`,
			);
		}
		y += h + GAP;
	});
	return `<svg width="${W}" height="${totalH}" viewBox="0 0 ${W} ${totalH}" style="max-width:100%" role="img">
<defs><marker id="arr" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto"><path d="M0,0 L7,3 L0,6 Z" fill="#4b5260"/></marker></defs>
${parts.join("\n")}
</svg>`;
}

// ---------- pages ----------

function statusInline(status: string): string {
	const presentation = isOneOf(RUN_STATUSES, status)
		? RUN_STATUS_PRESENTATION[status]
		: { tone: "neutral" as const, icon: "·", live: false };
	const toneClass = {
		success: "is-done",
		error: "is-error",
		info: "is-active",
		warning: "is-warning",
		neutral: "is-neutral",
	}[presentation.tone];
	return `<span class="status-inline ${toneClass}"><span aria-hidden="true">${presentation.icon}</span>${esc(status)}</span>`;
}

function runActions(
	run: Record<string, unknown>,
	actions: UiRunController,
	back: string,
	verbose = false,
	durableState?: DurableReplayState,
): string {
	const status = String(run.status);
	const presentation = runPresentation(status);
	const control = actions.view(run);
	let restartAvailable = false;
	let restartDisabledReason: string | undefined;
	if (status === "aborted") {
		if (control.ownership !== "ui") {
			restartDisabledReason =
				"Restart is unavailable for an external run; confirm its process is dead and use the CLI";
		} else if (control.alive) {
			restartDisabledReason =
				"The run process is still alive; Stop it before Restart";
		} else if (!run.workflow_execution_id || durableState === "missing") {
			restartDisabledReason = "No running durable checkpoint is recorded";
		} else if (durableState !== undefined && durableState !== "running") {
			restartDisabledReason =
				"The durable execution is terminal; Restart is not applicable";
		} else {
			restartAvailable = true;
		}
	}
	return runControlsHtml({
		runId: String(run.run_id),
		live: presentation.live,
		failed: presentation.tone === "error",
		control,
		back,
		verbose,
		aborted: status === "aborted",
		restartAvailable,
		restartDisabledReason,
	});
}

function stepActions(
	run: Record<string, unknown>,
	stepId: string,
	stepStatus: string,
	graph: { nodes?: GraphNode[] } | undefined,
	durableState: DurableReplayState,
	actions: UiRunController | undefined,
	back: string,
): string {
	if (stepStatus !== STEP_STATUSES[2]) return "";
	const process = actions?.view(run);
	const status = String(run.status);
	const restartAvailable =
		(runPresentation(status).live || status === "aborted") &&
		durableState === "running" &&
		process?.ownership === "ui" &&
		!process.alive;
	const topLevel = Boolean(
		graph?.nodes?.some((node) => String(node.id ?? "") === stepId),
	);
	const disabledReason = replayDisabledReason({
		graphAvailable: Array.isArray(graph?.nodes),
		topLevel,
		stepFailed: true,
		durableState,
		runStatus: status,
	});
	return stepControlsHtml({
		runId: String(run.run_id),
		stepId,
		back,
		topLevel,
		runTerminal: disabledReason === undefined,
		restartAvailable,
		replayDisabledReason: disabledReason,
	});
}

function renderRunRow(
	row: Record<string, unknown>,
	showProbe = true,
	actions?: UiRunController,
	back = "/",
): string {
	const runId = String(row.run_id);
	const notes = Number(row.notes_count ?? 0);
	const matrixId = row.matrix_id ? String(row.matrix_id) : "";
	const model = row.model_requested ? String(row.model_requested) : "";
	const modelTail = model.split("/").pop() || "—";
	const matrixTag = matrixId
		? `<a href="/matrix/${encodeURIComponent(matrixId)}" class="run-context-link" title="Open matrix ${esc(matrixId)}">matrix <span class="mono">${esc(short(matrixId))}</span></a>`
		: "";
	const notesTag =
		notes > 0
			? `<span class="run-notes">${notes} ${notes === 1 ? "note" : "notes"}</span>`
			: "";
	return `<tr>
<td><a class="mono run-id-link" href="/runs/${encodeURIComponent(runId)}">${esc(short(runId))}</a>${showProbe ? `<div class="run-probe"><a href="/probes/${encodeURIComponent(String(row.probe_id))}">${esc(row.probe_id)}</a></div>` : ""}</td>
<td><div class="run-status"><span class="run-kind">${esc(row.kind)}</span>${statusInline(String(row.status))}</div></td>
<td><div class="run-definition"><span class="mono">${esc(short(String(row.probe_hash)))}</span><span class="run-definition-sep">·</span><span class="mono run-model" title="${esc(model || "No model recorded")}">${esc(modelTail)}</span></div></td>
<td><time class="run-started" datetime="${esc(row.started_at)}" title="${esc(row.started_at)}">${esc(fmtDateTime(row.started_at))}</time></td>
<td><div class="run-context">${matrixTag}${notesTag}${!matrixTag && !notesTag ? '<span class="run-notes">—</span>' : ""}</div></td>
<td><a class="run-compare-link" href="/compare?a=${encodeURIComponent(runId)}" aria-label="Compare run ${esc(runId)}">Compare</a></td>
<td class="run-control-cell">${actions ? runActions(row, actions, back) : ""}</td>
</tr>`;
}

const RUN_SELECT = `SELECT r.run_id, r.probe_id, r.probe_hash, r.kind, r.status,
         r.model_requested, r.dataset_ref, r.stats_json,
         r.matrix_id, r.variant_json, r.workflow_execution_id,
         r.started_at, r.finished_at,
         (SELECT COUNT(*) FROM run_notes n WHERE n.run_id = r.run_id) AS notes_count
  FROM runs r`;

function runTable(
	rows: Array<Record<string, unknown>>,
	showProbe = true,
	actions?: UiRunController,
	back = "/",
): string {
	const head =
		'<thead><tr><th>Run</th><th>Status</th><th>Definition</th><th>Started</th><th>Context</th><th>Compare</th><th><span class="sr-only">Controls</span></th></tr></thead>';
	const body =
		rows.length === 0
			? `<tr><td class="empty-cell" colspan="7">No runs.<span class="hint">Run a probe — its runs will appear here for inspection and comparison.</span></td></tr>`
			: rows
					.map((row) => renderRunRow(row, showProbe, actions, back))
					.join("\n");
	return `<table class="runs-table du-table du-table-sm du-table-zebra">
${head}
<tbody>
${body}
</tbody>
</table>`;
}

// ---------- runs as vertical, expandable rows (newest first) ----------

interface ColumnData {
	metrics: Map<string, Map<string, unknown>>;
	checks: Map<string, Map<string, string>>;
	notes: Map<string, string>;
	steps: Map<
		string,
		Map<string, { status: string; input: unknown; output: unknown }>
	>;
	costs: Map<string, number>;
	contractMetrics?: Map<string, MetricContract[]>;
}

function headlineForRunMetrics(
	metricsMap: Map<string, unknown> | undefined,
	contractMetrics: readonly MetricContract[] | undefined,
): {
	label: string;
	value: number | undefined;
	rawValue: unknown;
	source: string | null;
	rootName: string | null;
} {
	const entries = metricsMap
		? [...metricsMap.entries()].map(([name, value]) => ({ name, value }))
		: [];
	const headline = deriveHeadline(entries, contractMetrics);
	const primaryContract =
		contractMetrics?.find((m) => m.primary) ?? contractMetrics?.[0];
	const fallbackLabel = primaryContract?.headlineKey
		? `${primaryContract.name}.${primaryContract.headlineKey}`
		: (primaryContract?.name ?? entries[0]?.name ?? "metric");
	const label = headline.label ?? fallbackLabel;
	const rootName = headline.source
		? headline.source.split(".")[0] || null
		: (primaryContract?.name ?? entries[0]?.name ?? null);
	return {
		label,
		value: headline.value ?? undefined,
		rawValue: rootName ? metricsMap?.get(rootName) : undefined,
		source: headline.source,
		rootName,
	};
}

async function loadContractMetricsMap(
	client: Client,
	runs: readonly Record<string, unknown>[],
): Promise<Map<string, MetricContract[]>> {
	const hashes = [
		...new Set(
			runs
				.map((run) => String(run.probe_hash ?? ""))
				.filter((hash) => hash.length > 0),
		),
	];
	const map = new Map<string, MetricContract[]>();
	if (hashes.length === 0) return map;
	const placeholders = hashes.map(() => "?").join(",");
	const rows = await client.execute({
		sql: `SELECT hash, content_json FROM definitions WHERE hash IN (${placeholders})`,
		args: hashes,
	});
	for (const row of rows.rows) {
		const parsed = parseContractMetrics(tryParse(row.content_json));
		if (parsed) map.set(String(row.hash), parsed);
	}
	return map;
}

function compactMetricValue(value: unknown): string {
	const json = JSON.stringify(value) ?? "—";
	return json.length > 60 ? `${json.slice(0, 60)}…` : json;
}

function stabilityFieldValue(value: unknown): string {
	return typeof value === "string" ? value : (JSON.stringify(value) ?? "—");
}

/** Render all fields of all items in a run; "+" marks IDs absent from the older column on the right. */
function renderStabilityItems(
	items: StabilityItem[],
	olderIds: Set<string> | undefined,
	groupItemCount: number,
	identityField?: string,
): string {
	const list = items
		.map((item) => {
			const isNew = olderIds !== undefined && !olderIds.has(item.id);
			const fields = Object.entries(item.fields ?? {});
			const lead = itemText(item);
			let skippedLead = false;
			const otherFields = fields
				.filter(([key, value]) => {
					if (!skippedLead) {
						if (identityField !== undefined && key === identityField) {
							skippedLead = true;
							return false;
						}
						if (
							identityField === undefined &&
							stabilityFieldValue(value) === lead
						) {
							skippedLead = true;
							return false;
						}
					}
					return true;
				})
				.map(
					([key, value]) =>
						`<span class="fsep"> · </span><span class="fk">${esc(key)}:</span> <span class="fv">${esc(stabilityFieldValue(value))}</span>`,
				)
				.join("");
			return `<div class="stability-item${isNew ? " diff-chg" : ""}" data-item-id="${esc(item.id)}">${isNew ? '<span class="cell-flip" title="id is absent from the adjacent older column">+</span>' : ""}<span class="fv">${esc(stabilityFieldValue(lead))}</span>${otherFields}</div>`;
		})
		.join("");
	return `<div class="stability-items-count cell-note">${items.length}/${groupItemCount} in the group cluster</div><div class="stability-items flat">${list}</div>`;
}

function numericValue(value: unknown): number | undefined {
	if (typeof value === "number")
		return Number.isFinite(value) ? value : undefined;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

function fmtNumber(value: number): string {
	return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function fmtSignedNumber(value: number): string {
	return `${value > 0 ? "+" : value < 0 ? "−" : ""}${fmtNumber(Math.abs(value))}`;
}

function relativeTime(value: unknown): string {
	const date = parseUiDate(value);
	if (!date) return "unknown time";
	const seconds = Math.round((date.getTime() - Date.now()) / 1000);
	const absolute = Math.abs(seconds);
	const formatter = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
	if (absolute < 60) return formatter.format(seconds, "second");
	if (absolute < 3600)
		return formatter.format(Math.round(seconds / 60), "minute");
	if (absolute < 86_400)
		return formatter.format(Math.round(seconds / 3600), "hour");
	return formatter.format(Math.round(seconds / 86_400), "day");
}

function runPresentation(status: string): {
	tone: UiBadgeTone;
	icon: string;
	live: boolean;
} {
	return isOneOf(RUN_STATUSES, status)
		? RUN_STATUS_PRESENTATION[status]
		: { tone: "neutral", icon: "○", live: false };
}

function runStatusIcon(status: string): string {
	const presentation = runPresentation(status);
	return `<span class="run-status-icon is-${presentation.tone}" title="${esc(status)}" aria-label="Status: ${esc(status)}">${presentation.icon}</span>`;
}

function runVariant(run: Record<string, unknown>): string {
	const variant = tryParse(run.variant_json) as
		| Record<string, unknown>
		| undefined;
	if (!variant || Object.keys(variant).length === 0) return "";
	return Object.entries(variant)
		.map(([key, value]) =>
			key === "force" && value === true ? "force" : `${key}=${String(value)}`,
		)
		.join(", ");
}

function lastPathSegment(value: unknown): string {
	const full = String(value ?? "—");
	return full.split("/").filter(Boolean).pop() || full;
}

/**
 * Shared run list: one horizontal card per run. `previousRuns` points to the
 * chronological predecessor in the unfiltered run stream, so filters never
 * change the meaning of a delta or a diff link.
 */
function renderRunRows(
	runs: Array<Record<string, unknown>>,
	data: ColumnData,
	totalRuns: number,
	options: {
		showAllUrl?: string;
		previousRuns?: Map<string, Record<string, unknown>>;
		actions?: UiRunController;
		back?: string;
	} = {},
): string {
	if (runs.length === 0) {
		return '<div class="du-alert du-alert-info">No runs match these filters.</div>';
	}
	const rows = runs.map((run, index) => {
		const id = String(run.run_id);
		const encodedId = encodeURIComponent(id);
		const older = options.previousRuns?.get(id) ?? runs[index + 1];
		const olderId = older ? String(older.run_id) : undefined;
		const stats = tryParse(run.stats_json) as
			| {
					attempts?: {
						total?: number;
						ok?: number;
						error?: number;
						runaway?: number;
					};
					usage?: { inputTokens?: number; outputTokens?: number };
			  }
			| undefined;
		const attempts = stats?.attempts;
		const usage = stats?.usage;
		const runContractMetrics = data.contractMetrics?.get(
			String(run.probe_hash ?? ""),
		);
		const olderContractMetrics = older
			? (data.contractMetrics?.get(String(older.probe_hash ?? "")) ??
				runContractMetrics)
			: undefined;
		const headline = headlineForRunMetrics(
			data.metrics.get(id),
			runContractMetrics,
		);
		const olderHeadline = older
			? headlineForRunMetrics(
					data.metrics.get(String(older.run_id)),
					olderContractMetrics,
				)
			: undefined;
		const primaryValue = headline.value;
		const olderPrimaryValue =
			olderHeadline && olderHeadline.source === headline.source
				? olderHeadline.value
				: undefined;
		const primaryDelta =
			primaryValue !== undefined && olderPrimaryValue !== undefined
				? primaryValue - olderPrimaryValue
				: undefined;
		const duration =
			run.finished_at && run.started_at
				? (new Date(String(run.finished_at)).getTime() -
						new Date(String(run.started_at)).getTime()) /
					1000
				: undefined;
		const cost = data.costs.get(id);
		const checks = [...(data.checks.get(id)?.entries() ?? [])].sort(
			([a], [b]) => a.localeCompare(b),
		);
		const failedChecks = checks.filter(
			([, status]) => domainBadgeTone(status, CHECK_STATUSES) === "error",
		).length;
		const passedChecks = checks.filter(
			([, status]) => domainBadgeTone(status, CHECK_STATUSES) === "success",
		).length;
		const matrixId = run.matrix_id ? String(run.matrix_id) : "";
		const variant = runVariant(run);
		const notesCount = Number(run.notes_count ?? 0);
		const note = data.notes.get(id) ?? "";
		const model = String(run.model_requested ?? "—");
		const dataset = String(run.dataset_ref ?? "—");
		const coverage =
			data.metrics.get(id)?.get("coverage") ??
			data.checks.get(id)?.get("coverage");
		const compareHref = olderId
			? `/compare?a=${encodeURIComponent(olderId)}&b=${encodedId}`
			: `/compare?a=${encodedId}`;
		const coverageHtml =
			typeof coverage === "string" && isOneOf(CHECK_STATUSES, coverage)
				? badge(coverage)
				: `<span class="mono">${esc(compactMetricValue(coverage))}</span>`;
		return `<details class="run-row">
<summary class="run-row-summary">
<div class="run-row-identity">
<div class="run-row-title">${runStatusIcon(String(run.status))}<a class="mono" href="/runs/${encodedId}" title="${esc(id)}">${esc(short(id))}</a>${badge(String(run.kind))}</div>
<div class="run-row-variant">${variant ? `<a href="/runs/${encodedId}/variant/fragment" data-drawer-url="/runs/${encodedId}/variant/fragment" data-drawer-title="Run variant ${esc(short(id))}" class="mono" title="${esc(variant)}">${esc(variant)}</a>` : '<span class="run-row-muted">no variant</span>'}</div>
<div class="run-row-timestamp"><time datetime="${esc(run.started_at)}" title="${esc(run.started_at)} UTC">${esc(fmtDateTime(run.started_at))}</time><span aria-hidden="true">·</span><span class="mono" title="${esc(run.probe_hash)}">${esc(short(String(run.probe_hash)))}</span></div>
</div>
<div class="run-row-metrics">
<div class="run-row-metric"><span class="run-row-metric-label">${esc(headline.label)}</span><span class="run-row-metric-value">${primaryValue === undefined ? "—" : fmtNumber(primaryValue)}${primaryDelta !== undefined && primaryDelta !== 0 ? ` <small class="run-row-delta" title="Change from the previous run">${fmtSignedNumber(primaryDelta)}</small>` : ""}</span></div>
<div class="run-row-metric"><span class="run-row-metric-label">checks</span><span class="run-row-metric-value${failedChecks > 0 ? " is-error" : ""}">${checks.length > 0 ? `${passedChecks}/${checks.length}` : "—"}</span>${failedChecks > 0 ? `<small class="run-row-metric-sub is-error">${failedChecks} failed</small>` : ""}</div>
<div class="run-row-metric"><span class="run-row-metric-label">attempts</span><span class="run-row-metric-value${(attempts?.error ?? 0) > 0 ? " is-error" : ""}">${attempts ? `${attempts.ok ?? 0}/${attempts.total ?? 0}` : "—"}</span>${(attempts?.runaway ?? 0) > 0 ? `<small class="run-row-metric-sub is-warning">${attempts?.runaway} runaway</small>` : ""}</div>
<div class="run-row-metric"><span class="run-row-metric-label">duration</span><span class="run-row-metric-value">${duration === undefined || !Number.isFinite(duration) ? "—" : `${duration.toFixed(1)}s`}</span></div>
<div class="run-row-metric"><span class="run-row-metric-label">cost</span><span class="run-row-metric-value">${cost !== undefined && cost > 0 ? fmtCost(cost) : "—"}</span></div>
</div>
<div class="run-row-actions">${options.actions ? runActions(run, options.actions, options.back ?? `/runs/${encodedId}`) : ""}<div class="run-row-badges">${matrixId ? `<a href="/matrix/${encodeURIComponent(matrixId)}" class="du-badge du-badge-sm du-badge-info" title="${esc(matrixId)}">${esc(short(matrixId))}</a>` : ""}${notesCount > 0 ? `<span class="du-badge du-badge-sm du-badge-neutral">${notesCount} notes</span>` : ""}</div><a class="run-row-compare" href="${compareHref}">${olderId ? "Compare previous" : "Compare"}</a></div>
<span class="run-row-chevron" aria-hidden="true">⌄</span>
</summary>
<div class="run-row-details">
<div class="run-row-detail-grid">
<div><span class="run-row-detail-label">tokens</span><span class="mono">${usage ? `${(usage.inputTokens ?? 0).toLocaleString("en-US")} → ${(usage.outputTokens ?? 0).toLocaleString("en-US")}` : "—"}</span></div>
<div><span class="run-row-detail-label">model</span><span class="mono" title="${esc(model)}">${esc(lastPathSegment(model))}</span></div>
<div><span class="run-row-detail-label">dataset</span><span class="mono" title="${esc(dataset)}">${esc(lastPathSegment(dataset))}</span></div>
${coverage === undefined ? "" : `<div><span class="run-row-detail-label">coverage</span>${coverageHtml}</div>`}
</div>
${note ? `<div class="run-row-note"><span class="run-row-detail-label">note</span>${esc(note)}</div>` : ""}
<div class="run-row-detail-links"><a href="/runs/${encodedId}#steps">steps →</a><a href="${compareHref}">${olderId ? `diff vs ${esc(short(olderId))}` : "choose a run to diff"} →</a></div>
</div>
</details>`;
	});
	const showAll =
		totalRuns > runs.length && options.showAllUrl
			? `<p class="run-rows-note">Showing the latest ${runs.length} of ${totalRuns} matching runs. <a href="${esc(options.showAllUrl)}">Show all</a>.</p>`
			: "";
	return `<div class="run-rows">${rows.join("\n")}</div>${showAll}`;
}

function renderRunWorkflowHeatmap(
	runs: Array<Record<string, unknown>>,
	data: ColumnData,
	options: { open?: boolean } = {},
): string {
	const stepOrder: string[] = [];
	for (const run of runs) {
		for (const stepId of data.steps.get(String(run.run_id))?.keys() ?? []) {
			if (!stepOrder.includes(stepId)) stepOrder.push(stepId);
		}
	}
	const columns = runs.map((run, index) => {
		const variant = tryParse(run.variant_json) as
			| { rep?: string | number }
			| undefined;
		const rep = variant?.rep;
		return {
			id: String(run.run_id),
			label:
				rep !== undefined && String(rep) !== ""
					? `rep ${rep}`
					: `#${index + 1}`,
		};
	});
	const content =
		stepOrder.length === 0
			? '<div class="du-alert du-alert-info">No workflow steps recorded for these runs.</div>'
			: `<div class="probe-workflow-scroll"><table class="probe-workflow-heatmap"><thead><tr><th>step</th>${columns
					.map(
						(column) =>
							`<th><a class="probe-workflow-run-label" href="/runs/${encodeURIComponent(column.id)}" title="Run ${esc(column.id)} · ${esc(column.label)}" aria-label="${esc(column.label)}; run ${esc(column.id)}">${esc(column.label)}</a></th>`,
					)
					.join("\n")}</tr></thead><tbody>${stepOrder
					.map(
						(stepId) =>
							`<tr><th class="mono">${esc(stepId)}</th>${runs
								.map((run) => {
									const id = String(run.run_id);
									const step = data.steps.get(id)?.get(stepId);
									if (!step) {
										return '<td><span class="workflow-dot is-missing" title="Step not recorded" aria-label="Step not recorded"></span></td>';
									}
									const tone = domainBadgeTone(step.status, STEP_STATUSES);
									const fragment = `/runs/${encodeURIComponent(id)}/step/${encodeURIComponent(stepId)}/fragment`;
									const label = `${stepId}: ${step.status}; run ${id}`;
									return `<td><a class="workflow-dot is-${tone}" href="${fragment}" data-drawer-url="${fragment}" data-drawer-title="Step ${esc(stepId)}" title="${esc(label)}" aria-label="${esc(label)}"></a></td>`;
								})
								.join("")}</tr>`,
					)
					.join(
						"",
					)}</tbody></table></div><div class="probe-workflow-legend"><span class="probe-workflow-legend-title">Run legend</span><div class="probe-workflow-legend-grid">${columns
					.map(
						(column) =>
							`<div><strong>${esc(column.label)}</strong><a class="mono" href="/runs/${encodeURIComponent(column.id)}" title="${esc(column.id)}">${esc(column.id)}</a></div>`,
					)
					.join("")}</div></div>`;
	return `<details class="du-collapse du-collapse-arrow probe-workflow"${options.open ? " open" : ""}><summary class="du-collapse-title">Workflow across runs <span class="run-row-muted">${stepOrder.length} steps × ${runs.length} runs</span></summary><div class="du-collapse-content">${content}</div></details>`;
}

const INDEX_RUNS_LIMIT = 50;

async function indexPage(
	client: Client,
	filters: {
		probe?: string;
		status?: string;
		query: string;
		probeQuery: string;
		showAllRuns: boolean;
	},
	chrome: { prefs: Prefs; selfUrl: string },
	actions: UiRunController,
): Promise<string> {
	const [probes, totals, statusRows] = await Promise.all([
		client.execute(
			`SELECT r.probe_id,
			        COUNT(*) AS runs_total,
			        SUM(CASE WHEN r.status IN (${SUCCESSFUL_RUN_STATUS_SQL}) THEN 1 ELSE 0 END) AS runs_done,
			        COUNT(DISTINCT r.probe_hash) AS hash_count,
			        MAX(r.started_at) AS last_started,
			        (SELECT latest.run_id FROM runs latest
			         WHERE latest.probe_id = r.probe_id
			         ORDER BY latest.started_at DESC LIMIT 1) AS latest_run_id,
			        (SELECT latest.status FROM runs latest
			         WHERE latest.probe_id = r.probe_id
			         ORDER BY latest.started_at DESC LIMIT 1) AS latest_status
			 FROM runs r GROUP BY r.probe_id ORDER BY r.probe_id`,
		),
		client.execute(`SELECT COUNT(*) AS runs_total, MAX(started_at) AS latest_started,
		                       (SELECT status FROM runs ORDER BY started_at DESC LIMIT 1) AS latest_status
		                FROM runs`),
		client.execute("SELECT DISTINCT status FROM runs ORDER BY status"),
	]);
	const probeQuery = filters.probeQuery.trim();
	const visibleProbes = probeQuery
		? probes.rows.filter((row) =>
				String(row.probe_id).toLowerCase().includes(probeQuery.toLowerCase()),
			)
		: probes.rows;
	const probesHtml =
		visibleProbes.length === 0
			? `<div class="empty-state">${probes.rows.length === 0 ? 'No probes yet.<span class="hint">Run your first probe — a summary of runs and definition versions will appear here.</span>' : `No probes match “${esc(filters.probeQuery)}”. <a href="/">Clear search</a>`}</div>`
			: `<table class="probes overview-probes-table du-table du-table-sm du-table-zebra">
<thead><tr><th>Probe</th><th>Latest</th><th class="num">Runs</th><th class="num">Versions</th><th>Last run</th><th><span class="sr-only">Open</span></th></tr></thead>
<tbody>
${visibleProbes
	.map((row) => {
		const id = String(row.probe_id);
		const latestRunId = row.latest_run_id ? String(row.latest_run_id) : "";
		return `<tr>
<td><a href="/probes/${encodeURIComponent(id)}"><strong>${esc(id)}</strong></a></td>
<td><div class="probe-latest">${row.latest_status ? badge(String(row.latest_status)) : "—"}${latestRunId ? `<a class="mono" href="/runs/${encodeURIComponent(latestRunId)}" title="Open run ${esc(latestRunId)}">${esc(short(latestRunId))}</a>` : ""}</div></td>
<td class="num"><span>${esc(row.runs_done)}</span><span class="probe-runs-total"> / ${esc(row.runs_total)}</span></td>
<td class="num">${esc(row.hash_count)}</td>
<td><time class="probe-last-run" datetime="${esc(row.last_started)}" title="${esc(row.last_started)}">${esc(fmtDateTime(row.last_started))}</time></td>
<td><a class="probe-open" href="/probes/${encodeURIComponent(id)}" aria-label="Runs and compare for ${esc(id)}" title="Runs and compare">›</a></td>
</tr>`;
	})
	.join("\n")}
</tbody>
</table>`;
	const indexUrl = (
		over: Partial<
			Record<"probe" | "status" | "q" | "probe_q" | "runs", string | undefined>
		> = {},
	): string => {
		const next = {
			probe: filters.probe,
			status: filters.status,
			q: filters.query.trim() || undefined,
			probe_q: filters.probeQuery.trim() || undefined,
			runs: filters.showAllRuns ? "all" : undefined,
			...over,
		};
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(next)) {
			if (value) params.set(key, value);
		}
		const query = params.toString();
		return `/${query ? `?${query}` : ""}`;
	};
	const hiddenInput = (name: string, value: string | undefined): string =>
		value
			? `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`
			: "";
	const runConditions: string[] = [];
	const runArgs: string[] = [];
	if (filters.probe) {
		runConditions.push("r.probe_id = ?");
		runArgs.push(filters.probe);
	}
	if (filters.status) {
		runConditions.push("r.status = ?");
		runArgs.push(filters.status);
	}
	const runQuery = filters.query.trim();
	if (runQuery) {
		runConditions.push(`(
			instr(lower(r.run_id), lower(?)) > 0 OR
			instr(lower(r.probe_id), lower(?)) > 0 OR
			instr(lower(COALESCE(r.dataset_ref, '')), lower(?)) > 0
		)`);
		runArgs.push(runQuery, runQuery, runQuery);
	}
	const runWhere = runConditions.length
		? `WHERE ${runConditions.join(" AND ")}`
		: "";
	const [runs, datasets, matching] = await Promise.all([
		client.execute({
			sql: `${RUN_SELECT} ${runWhere}
			      ORDER BY r.started_at DESC${filters.showAllRuns ? "" : ` LIMIT ${INDEX_RUNS_LIMIT}`}`,
			args: runArgs,
		}),
		client.execute(
			`SELECT dataset_ref, COUNT(*) AS runs, MAX(started_at) AS last_used
			 FROM runs GROUP BY dataset_ref ORDER BY last_used DESC LIMIT 5`,
		),
		client.execute({
			sql: `SELECT COUNT(*) AS total FROM runs r ${runWhere}`,
			args: runArgs,
		}),
	]);
	const datasetsHtml =
		datasets.rows.length === 0
			? ""
			: `<section class="overview-datasets"><div class="section-heading"><h2>Datasets</h2><a href="/datasets">All datasets →</a></div>
<table class="datasets du-table du-table-sm du-table-zebra">
<thead><tr><th>Path</th><th class="num">Runs</th><th>Last used</th></tr></thead>
<tbody>
${datasets.rows
	.map(
		(row) => `<tr>
<td>${datasetLink(String(row.dataset_ref))}</td>
<td class="num">${esc(row.runs)}</td>
<td><time class="ds-time" datetime="${esc(row.last_used)}" title="${esc(row.last_used)}">${esc(fmtDateTime(row.last_used))}</time></td>
</tr>`,
	)
	.join("\n")}
</tbody>
</table></section>`;
	const live = runs.rows.some((row) => {
		const status = String(row.status);
		return (
			isOneOf(RUN_STATUSES, status) && RUN_STATUS_PRESENTATION[status].live
		);
	});
	const totalRuns = Number(totals.rows[0]?.runs_total ?? 0);
	const matchingRuns = Number(matching.rows[0]?.total ?? 0);
	const matchingRunsLabel = matchingRuns.toLocaleString("en-US");
	const latestStarted = totals.rows[0]?.latest_started;
	const latestStatus = totals.rows[0]?.latest_status
		? String(totals.rows[0].latest_status)
		: "";
	const observedStatuses = new Set(
		statusRows.rows.map((row) => String(row.status)),
	);
	const statuses = [
		...RUN_STATUSES.filter((status) => observedStatuses.has(status)),
		...[...observedStatuses].filter((status) => !isOneOf(RUN_STATUSES, status)),
	];
	const probeSearchHtml = `<form class="catalog-search" action="/" method="get" role="search">${hiddenInput("probe", filters.probe)}${hiddenInput("status", filters.status)}${hiddenInput("q", filters.query.trim() || undefined)}${hiddenInput("runs", filters.showAllRuns ? "all" : undefined)}<label class="sr-only" for="probe-search">Search probes</label><input id="probe-search" type="search" name="probe_q" value="${esc(filters.probeQuery)}" class="du-input du-input-sm" placeholder="Search probes" autocomplete="off"><button type="submit" class="du-btn du-btn-sm">Search</button></form>`;
	const hasRunFilters = Boolean(
		filters.probe || filters.status || runQuery || filters.showAllRuns,
	);
	const runFiltersHtml = `<form class="run-filter-form" action="/" method="get" role="search">${hiddenInput("probe_q", filters.probeQuery.trim() || undefined)}<label class="run-filter-field run-filter-query"><span>Search</span><input type="search" name="q" value="${esc(filters.query)}" class="du-input du-input-sm" placeholder="Run, probe or dataset" autocomplete="off"></label><label class="run-filter-field"><span>Probe</span><select name="probe" class="du-select du-select-sm"><option value="">All probes</option>${probes.rows
		.map((row) => {
			const id = String(row.probe_id);
			return `<option value="${esc(id)}"${id === filters.probe ? " selected" : ""}>${esc(id)}</option>`;
		})
		.join(
			"",
		)}</select></label><label class="run-filter-field"><span>Status</span><select name="status" class="du-select du-select-sm"><option value="">All statuses</option>${statuses
		.map(
			(status) =>
				`<option value="${esc(status)}"${status === filters.status ? " selected" : ""}>${esc(status)}</option>`,
		)
		.join(
			"",
		)}</select></label><button type="submit" class="du-btn du-btn-primary du-btn-sm">Apply</button>${hasRunFilters ? '<a class="du-btn du-btn-sm du-btn-ghost" href="/">Reset</a>' : ""}</form>`;
	const runsNote = filters.showAllRuns
		? matchingRuns > INDEX_RUNS_LIMIT
			? `<p class="list-limit-note">Showing all ${matchingRunsLabel} matching runs. <a href="${esc(indexUrl({ runs: undefined }))}">Show latest ${INDEX_RUNS_LIMIT}</a>.</p>`
			: ""
		: matchingRuns > runs.rows.length
			? `<p class="list-limit-note">Showing the latest ${runs.rows.length} of ${matchingRunsLabel} matching runs. <a href="${esc(indexUrl({ runs: "all" }))}">Show all</a>.</p>`
			: "";
	const body = `
<div class="page-heading overview-heading"><h1>Overview</h1><span class="overview-activity">${latestStarted ? `Last activity <time datetime="${esc(latestStarted)}" title="${esc(latestStarted)}">${esc(fmtDateTime(latestStarted))} UTC</time>` : "No activity yet"}</span></div>
<p class="overview-summary">${probes.rows.length} ${probes.rows.length === 1 ? "probe" : "probes"} · ${totalRuns} ${totalRuns === 1 ? "run" : "runs"}${latestStarted ? ` · last run ${esc(latestStatus)} ${esc(fmtTime(latestStarted))}` : ""}</p>
<div class="overview-primary">
<section id="probes" class="overview-probes"><div class="section-heading"><h2>Probes <span class="section-count">${visibleProbes.length}/${probes.rows.length}</span></h2>${probeSearchHtml}</div>${probesHtml}</section>
<aside class="overview-compare"><form class="du-card compare-card" action="/compare" method="get"><div class="du-card-body"><h2>Compare runs</h2><label class="compare-field"><span>Run A</span><input type="text" name="a" class="du-input du-input-sm" placeholder="id or prefix" aria-label="Run A" required></label><label class="compare-field"><span>Run B</span><input type="text" name="b" class="du-input du-input-sm" placeholder="id or prefix" aria-label="Run B" required></label><button type="submit" class="du-btn du-btn-primary du-btn-sm">Compare</button></div></form></aside>
</div>
<section class="overview-runs"><div class="section-heading"><h2>Runs <span class="section-count">${matchingRunsLabel} matching</span></h2></div>${runFiltersHtml}${runsNote}<div class="runs-table-wrap">${runTable(runs.rows, true, actions, chrome.selfUrl)}</div></section>
${datasetsHtml}`;
	return page("overview", body, live, chrome);
}

const GOLDEN_ITEMS_LIMIT = 100;

async function goldenPage(
	client: Client,
	goldenId: string,
	chrome: { prefs: Prefs; selfUrl: string },
	verdictFilter = "all",
	showAllItems = false,
): Promise<string> {
	const setRows = await client.execute({
		sql: "SELECT golden_id, name, version, status, created_at FROM golden_sets WHERE golden_id = ? OR golden_id LIKE ? ORDER BY created_at DESC",
		args: [goldenId, `${goldenId}%`],
	});
	if (setRows.rows.length !== 1) {
		return page(
			"golden",
			`<h1>Golden set not found</h1><div class="du-alert du-alert-error" role="alert"><span>“${esc(goldenId)}” does not resolve uniquely. <a href="/">← all runs</a></span></div>`,
			false,
			chrome,
		);
	}
	const set = setRows.rows[0];
	const itemRows = await client.execute({
		sql: `SELECT gi.item_key, gi.payload_json, gi.source_verdict_id,
		         v.verdict, v.rationale, v.run_id, v.created_at AS verdict_at
		      FROM golden_items gi
		      LEFT JOIN verdicts v ON gi.source_verdict_id = v.verdict_id
		      WHERE gi.golden_id = ?
		      ORDER BY gi.item_key`,
		args: [String(set.golden_id)],
	});
	const verdictCounts = new Map<string, number>();
	for (const row of itemRows.rows) {
		const verdict = String(row.verdict ?? "");
		if (verdict)
			verdictCounts.set(verdict, (verdictCounts.get(verdict) ?? 0) + 1);
	}
	const filteringEnabled = itemRows.rows.length > 10;
	const activeVerdictFilter = filteringEnabled ? verdictFilter : "all";
	const matchingRows =
		activeVerdictFilter === "all"
			? itemRows.rows
			: itemRows.rows.filter(
					(row) => String(row.verdict ?? "") === activeVerdictFilter,
				);
	const visibleRows = showAllItems
		? matchingRows
		: matchingRows.slice(0, GOLDEN_ITEMS_LIMIT);
	const goldenUrl = `/golden/${encodeURIComponent(String(set.golden_id))}`;
	const goldenItemsUrl = (all: boolean): string => {
		const params = new URLSearchParams();
		if (activeVerdictFilter !== "all")
			params.set("verdict", activeVerdictFilter);
		if (all) params.set("items", "all");
		const query = params.toString();
		return `${goldenUrl}${query ? `?${query}` : ""}`;
	};
	const capitalize = (value: string): string =>
		`${value.charAt(0).toUpperCase()}${value.slice(1)}`;
	const knownFilters = VERDICTS.map((verdict) => ({
		value: verdict,
		label: capitalize(verdict),
		count: verdictCounts.get(verdict) ?? 0,
	}));
	// Preserve historical or future values outside the current enum in filters.
	const unknownFilters = [...verdictCounts.keys()]
		.filter((verdict) => !isOneOf(VERDICTS, verdict))
		.sort()
		.map((verdict) => ({
			value: verdict,
			label: capitalize(verdict),
			count: verdictCounts.get(verdict) ?? 0,
		}));
	const filters = [
		{ value: "all", label: "All", count: itemRows.rows.length },
		...knownFilters,
		...unknownFilters,
	];
	const filtersHtml = filteringEnabled
		? `<div class="golden-filters"><span class="kv">Decision</span><span class="du-join" aria-label="Filter items by decision">${filters
				.map(
					(filter) =>
						`<a href="${filter.value === "all" ? goldenUrl : `${goldenUrl}?verdict=${encodeURIComponent(filter.value)}`}" class="du-btn du-btn-sm du-join-item${activeVerdictFilter === filter.value ? " du-btn-active" : ""}">${esc(filter.label)}<span class="golden-filter-count">${filter.count}</span></a>`,
				)
				.join("")}</span></div>`
		: "";
	const itemsHtml =
		itemRows.rows.length === 0
			? '<div class="du-alert du-alert-info">No items — the set was built without elements (or not via golden build).</div>'
			: visibleRows.length === 0
				? `<div class="du-alert du-alert-info">No items with verdict “${activeVerdictFilter}”.</div>`
				: `<ul class="du-list golden-items">${visibleRows
						.map((row) => {
							const payload = tryParse(row.payload_json);
							const runId = row.run_id ? String(row.run_id) : "";
							const payloadPreview =
								JSON.stringify(payload) ?? String(payload ?? "");
							const fullPreview = row.rationale
								? String(row.rationale)
								: payloadPreview;
							const preview =
								fullPreview.length > 160
									? `${fullPreview.slice(0, 160)}…`
									: fullPreview;
							return `<li class="du-list-row golden-entry">
<details class="golden-entry-details">
<summary class="golden-entry-head">
<span class="mono golden-item-key">${esc(row.item_key)}</span>
${row.verdict ? badge(String(row.verdict)) : '<span class="kv">undecided</span>'}
<span class="golden-entry-preview" title="${esc(fullPreview)}">${esc(preview || "No note")}</span>
${runId ? `<a class="golden-source" href="/runs/${encodeURIComponent(runId)}" title="Source run ${esc(runId)}">source <span class="mono">${esc(short(runId))}</span> ↗</a>` : ""}
<span class="golden-entry-chevron" aria-hidden="true">›</span>
</summary>
<div class="golden-entry-payload"><div class="golden-payload-label">Payload</div>${jsonBlock(payload, 60_000, chrome.prefs.json)}</div>
</details>
</li>`;
						})
						.join("\n")}</ul>`;
	const itemsNote = showAllItems
		? matchingRows.length > GOLDEN_ITEMS_LIMIT
			? `<p class="list-limit-note">Showing all ${matchingRows.length} matching items. <a href="${esc(goldenItemsUrl(false))}">Show first ${GOLDEN_ITEMS_LIMIT}</a>.</p>`
			: ""
		: matchingRows.length > visibleRows.length
			? `<p class="list-limit-note">Showing the first ${visibleRows.length} of ${matchingRows.length} matching items. <a href="${esc(goldenItemsUrl(true))}">Show all</a>.</p>`
			: "";
	const body = `
<div class="golden-set-title"><h1>${esc(set.name)}</h1>${badge(String(set.status))}<span class="du-badge du-badge-sm du-badge-neutral">v${esc(set.version)}</span></div>
<p class="golden-set-summary">${itemRows.rows.length} ${itemRows.rows.length === 1 ? "item" : "items"} · created <time datetime="${esc(set.created_at)}" title="${esc(set.created_at)}">${esc(fmtDate(set.created_at))}</time></p>
<div class="golden-id">golden_id <span class="mono">${esc(set.golden_id)}</span></div>
<section class="golden-set-items"><div class="section-heading"><h2>Items <span class="section-count">${matchingRows.length} matching</span></h2></div>${filtersHtml}${itemsNote}${itemsHtml}</section>`;
	return page(`golden ${String(set.name)}`, body, false, chrome);
}

function currentProbeHash(
	definition: import("./runtime").ProbeDefinition | undefined,
): string | undefined {
	// Same hash construction as createProbeRuntime.prepareProbeWorkflow.
	return definition?.sourceHash
		? contentHash({
				id: definition.id,
				version: String(definition.version),
				source: definition.sourceHash,
			})
		: undefined;
}

async function probeLauncher(
	client: Client,
	probeId: string,
	back: string,
	probes?: Map<string, { definition: import("./runtime").ProbeDefinition }>,
	preferredDataset?: string,
): Promise<string> {
	const definition = probes?.get(probeId)?.definition;
	const probeHash = currentProbeHash(definition);
	const [datasetRows, smokeRows] = await Promise.all([
		client.execute(
			`SELECT dataset_ref, MAX(started_at) AS last_used
			 FROM runs GROUP BY dataset_ref ORDER BY last_used DESC`,
		),
		probeHash
			? client.execute({
					sql: `SELECT run_id, dataset_ref, status, started_at FROM runs
					      WHERE probe_id = ? AND probe_hash = ? AND kind = 'smoke'
					      ORDER BY started_at DESC`,
					args: [probeId, probeHash],
				})
			: Promise.resolve({ rows: [] }),
	]);
	const smokeDatasets = new Set(
		smokeRows.rows
			.filter((row) => row.status === "done")
			.map((row) => String(row.dataset_ref)),
	);
	const latestSmoke = new Map<string, Record<string, unknown>>();
	for (const row of smokeRows.rows) {
		const dataset = String(row.dataset_ref);
		if (!latestSmoke.has(dataset)) latestSmoke.set(dataset, row);
	}
	const smokeIds = [...latestSmoke.values()].map((row) => String(row.run_id));
	const acceptedRows = smokeIds.length
		? await client.execute({
				sql: `SELECT run_id FROM run_events
				      WHERE type = 'ui_smoke_accepted' AND run_id IN (${smokeIds.map(() => "?").join(",")})`,
				args: smokeIds,
			})
		: { rows: [] };
	const accepted = new Set(acceptedRows.rows.map((row) => String(row.run_id)));
	const datasets = datasetRows.rows
		.map((row) => String(row.dataset_ref))
		.filter(Boolean)
		.map((ref) => {
			const smoke = latestSmoke.get(ref);
			return {
				ref,
				label: lastPathSegment(ref),
				smokeAllowed: smokeDatasets.has(ref),
				latestSmoke: smoke
					? {
							runId: String(smoke.run_id),
							status: String(smoke.status),
							startedAt: String(smoke.started_at),
							startedAtLabel: `${fmtDateTime(smoke.started_at)} UTC`,
							accepted:
								smoke.status === "done" && accepted.has(String(smoke.run_id)),
						}
					: undefined,
			};
		});
	const selectedDataset = datasets.some(
		(dataset) => dataset.ref === preferredDataset,
	)
		? preferredDataset
		: datasets[0]?.ref;
	return probeLauncherHtml({
		probeId,
		back,
		selectedDataset,
		datasets,
		unavailableReason: !definition
			? "This historical probe is not in the current registry; new runs are unavailable"
			: !probeHash
				? "The current probe_hash is unavailable; new runs are disabled"
				: undefined,
	});
}

async function probePage(
	client: Client,
	probeId: string,
	runsLimit = 12,
	chrome: {
		prefs: Prefs;
		selfUrl: string;
		tab?: "runs" | "review" | "definition" | "versions";
		kind?: string;
		status?: string;
	} = {
		prefs: DEFAULT_PREFS,
		selfUrl: "/",
	},
	probes?: Map<string, { definition: import("./runtime").ProbeDefinition }>,
	actions?: UiRunController,
): Promise<string> {
	const [runs, hashes, definition, verdicts, golden] = await Promise.all([
		client.execute({
			sql: `${RUN_SELECT} WHERE r.probe_id = ? ORDER BY r.started_at DESC LIMIT 200`,
			args: [probeId],
		}),
		client.execute({
			sql: `SELECT probe_hash, COUNT(*) AS runs, MAX(started_at) AS last_used
			      FROM runs WHERE probe_id = ? GROUP BY probe_hash
			      ORDER BY last_used DESC`,
			args: [probeId],
		}),
		client.execute({
			sql: `SELECT hash, version, content_json, graph_json FROM definitions
			      WHERE id = ? AND kind = 'probe' ORDER BY created_at DESC LIMIT 1`,
			args: [probeId],
		}),
		client.execute({
			sql: `SELECT v.target_kind, v.target_key, v.verdict, v.rationale,
			         v.created_at, v.run_id
			      FROM verdicts v JOIN runs r ON v.run_id = r.run_id
			      WHERE r.probe_id = ? ORDER BY v.created_at DESC LIMIT 100`,
			args: [probeId],
		}),
		client.execute({
			sql: `SELECT gs.golden_id, gs.name, gs.version, gs.status, gs.created_at,
			         COUNT(gi.item_key) AS total_items,
			         SUM(CASE WHEN r.probe_id = ? THEN 1 ELSE 0 END) AS probe_items
			      FROM golden_sets gs
			      LEFT JOIN golden_items gi ON gi.golden_id = gs.golden_id
			      LEFT JOIN verdicts v ON gi.source_verdict_id = v.verdict_id
			      LEFT JOIN runs r ON v.run_id = r.run_id
			      GROUP BY gs.golden_id ORDER BY gs.created_at DESC`,
			args: [probeId],
		}),
	]);
	const launcher = await probeLauncher(
		client,
		probeId,
		chrome.selfUrl,
		probes,
		runs.rows[0]?.dataset_ref ? String(runs.rows[0].dataset_ref) : undefined,
	);
	if (runs.rows.length === 0) {
		return page(
			`probe ${probeId}`,
			`<div class="probe-page"><header class="probe-header"><div><h1>${esc(probeId)}</h1></div><div class="probe-header-actions">${launcher}</div></header><p class="kv">No runs.</p></div>`,
			false,
			chrome,
		);
	}
	const live = runs.rows.some(
		(row) => runPresentation(String(row.status)).live,
	);
	const activeTab = chrome.tab ?? "runs";
	const activeKind =
		chrome.kind &&
		(isOneOf(RUN_KINDS, chrome.kind) ||
			runs.rows.some((row) => String(row.kind) === chrome.kind)) &&
		runs.rows.some((row) => row.kind === chrome.kind)
			? chrome.kind
			: undefined;
	const activeStatus = runs.rows.some((row) => row.status === chrome.status)
		? chrome.status
		: undefined;
	const filteredRuns = runs.rows.filter(
		(row) =>
			(!activeKind || row.kind === activeKind) &&
			(!activeStatus || row.status === activeStatus),
	);
	const previousRuns = new Map<string, Record<string, unknown>>();
	for (const [index, run] of runs.rows.entries()) {
		const previous = runs.rows[index + 1];
		if (previous) previousRuns.set(String(run.run_id), previous);
	}
	const summaryRuns = runs.rows.slice(0, runsLimit);
	const columnRuns = filteredRuns.slice(0, runsLimit);
	const dataRunMap = new Map<string, Record<string, unknown>>();
	for (const run of [...summaryRuns, ...columnRuns, ...runs.rows.slice(0, 2)]) {
		dataRunMap.set(String(run.run_id), run);
		const previous = previousRuns.get(String(run.run_id));
		if (previous) dataRunMap.set(String(previous.run_id), previous);
	}
	const runIds = [...dataRunMap.keys()];
	const placeholders = runIds.map(() => "?").join(",");
	const probeHref = (
		over: Partial<
			Record<"tab" | "kind" | "status" | "runs", string | undefined>
		> = {},
	): string => {
		const next = {
			tab: activeTab,
			kind: activeKind,
			status: activeStatus,
			runs: runsLimit === 12 ? undefined : String(runsLimit),
			...over,
		};
		const params = new URLSearchParams();
		if (next.tab && next.tab !== "runs") params.set("tab", next.tab);
		if (next.kind) params.set("kind", next.kind);
		if (next.status) params.set("status", next.status);
		if (next.runs) params.set("runs", next.runs);
		const query = params.toString();
		return `/probes/${encodeURIComponent(probeId)}${query ? `?${query}` : ""}`;
	};
	const [
		metricRows,
		checkRows,
		noteRows,
		stepRows,
		usageRows,
		contractMetricsMap,
	] =
		runIds.length > 0
			? await Promise.all([
					client.execute({
						sql: `SELECT run_id, name, value_json FROM metrics WHERE run_id IN (${placeholders}) ORDER BY rowid`,
						args: runIds,
					}),
					client.execute({
						sql: `SELECT run_id, name, status FROM checks WHERE run_id IN (${placeholders})`,
						args: runIds,
					}),
					client.execute({
						sql: `SELECT run_id, text, created_at FROM run_notes WHERE run_id IN (${placeholders}) ORDER BY created_at`,
						args: runIds,
					}),
					client.execute({
						sql: `SELECT run_id, step_id, status FROM steps WHERE run_id IN (${placeholders}) ORDER BY started_at`,
						args: runIds,
					}),
					client.execute({
						sql: `SELECT run_id, usage_json FROM attempts WHERE run_id IN (${placeholders}) AND usage_json IS NOT NULL`,
						args: runIds,
					}),
					loadContractMetricsMap(client, [...dataRunMap.values()]),
				])
			: [
					{ rows: [] },
					{ rows: [] },
					{ rows: [] },
					{ rows: [] },
					{ rows: [] },
					new Map<string, MetricContract[]>(),
				];
	const columnData: ColumnData = {
		metrics: new Map(),
		checks: new Map(),
		notes: new Map(),
		steps: new Map(),
		costs: new Map(),
		contractMetrics: contractMetricsMap,
	};
	for (const row of metricRows.rows) {
		const map = columnData.metrics.get(String(row.run_id)) ?? new Map();
		map.set(String(row.name), tryParse(row.value_json));
		columnData.metrics.set(String(row.run_id), map);
	}
	for (const row of checkRows.rows) {
		const map = columnData.checks.get(String(row.run_id)) ?? new Map();
		map.set(String(row.name), String(row.status));
		columnData.checks.set(String(row.run_id), map);
	}
	for (const row of noteRows.rows) {
		// created_at ASC -> latest note wins.
		columnData.notes.set(String(row.run_id), String(row.text));
	}
	for (const row of stepRows.rows) {
		const map = columnData.steps.get(String(row.run_id)) ?? new Map();
		map.set(String(row.step_id), {
			status: String(row.status),
			input: tryParse(row.input_json),
			output: tryParse(row.output_json),
		});
		columnData.steps.set(String(row.run_id), map);
	}
	for (const row of usageRows.rows) {
		const cost = costOfUsage(row.usage_json);
		if (cost) {
			columnData.costs.set(
				String(row.run_id),
				(columnData.costs.get(String(row.run_id)) ?? 0) + cost.total,
			);
		}
	}
	const latestCost = summaryRuns.reduce(
		(sum, run) => sum + (columnData.costs.get(String(run.run_id)) ?? 0),
		0,
	);
	const done = runs.rows.filter(
		(row) => runPresentation(String(row.status)).tone === "success",
	).length;
	const latestRun = runs.rows[0];
	const latestId = String(latestRun.run_id);
	const latestStats = tryParse(latestRun.stats_json) as
		| { attempts?: { total?: number; ok?: number } }
		| undefined;
	const latestHeadline = headlineForRunMetrics(
		columnData.metrics.get(latestId),
		columnData.contractMetrics?.get(String(latestRun.probe_hash ?? "")),
	);
	const previousRunRow = runs.rows[1];
	const previousHeadline = previousRunRow
		? headlineForRunMetrics(
				columnData.metrics.get(String(previousRunRow.run_id)),
				columnData.contractMetrics?.get(
					String(previousRunRow.probe_hash ?? latestRun.probe_hash ?? ""),
				),
			)
		: undefined;
	const latestPrimaryDelta =
		latestHeadline.value !== undefined &&
		previousHeadline?.value !== undefined &&
		previousHeadline.source === latestHeadline.source
			? latestHeadline.value - previousHeadline.value
			: undefined;
	const latestAttempts = latestStats?.attempts;
	const latestCheckMap = columnData.checks.get(latestId);
	const latestCheckStatuses = latestCheckMap
		? [...latestCheckMap.values()]
		: [];
	const latestFailedChecks = latestCheckStatuses.filter(
		(status) => status === "failed",
	).length;
	const latestCheckSummary =
		latestCheckStatuses.length === 0
			? ""
			: latestFailedChecks > 0
				? `${latestFailedChecks} failed`
				: "all passed";
	const latestCheckToneStatus =
		latestCheckStatuses.length === 0
			? undefined
			: latestFailedChecks > 0
				? "failed"
				: latestCheckStatuses.every((status) => status === "skipped")
					? "skipped"
					: "passed";
	const latestChecksTone = latestCheckToneStatus
		? `is-${domainBadgeTone(latestCheckToneStatus, CHECK_STATUSES)}`
		: "";
	const latestVerdict = [
		latestHeadline.value === undefined
			? `${latestHeadline.label} —`
			: `${fmtNumber(latestHeadline.value)} ${latestHeadline.label}${latestPrimaryDelta !== undefined && latestPrimaryDelta !== 0 ? `, ${fmtSignedNumber(latestPrimaryDelta)} vs previous` : ""}`,
		latestAttempts
			? `${latestAttempts.ok ?? 0}/${latestAttempts.total ?? 0} attempts`
			: "attempts —",
		latestCheckSummary ? `checks ${latestCheckSummary}` : "",
	]
		.filter(Boolean)
		.join(" · ");
	const lastTwo = runs.rows
		.filter((row) => runPresentation(String(row.status)).tone === "success")
		.slice(0, 2);
	const compareLatest =
		lastTwo.length === 2
			? `<a class="du-btn du-btn-primary du-btn-sm" href="/compare?a=${encodeURIComponent(String(lastTwo[1].run_id))}&b=${encodeURIComponent(String(lastTwo[0].run_id))}">Compare latest</a>`
			: '<span class="du-btn du-btn-sm du-btn-disabled" aria-disabled="true" title="Two successful runs are required">Compare latest</span>';
	const rowsHtml = renderRunRows(columnRuns, columnData, filteredRuns.length, {
		previousRuns,
		actions,
		back: chrome.selfUrl,
		showAllUrl: probeHref({
			tab: "runs",
			runs: String(filteredRuns.length),
		}),
	});
	const workflowHtml = renderRunWorkflowHeatmap(columnRuns, columnData);
	const observedKinds = new Set(runs.rows.map((row) => String(row.kind)));
	const observedStatuses = new Set(runs.rows.map((row) => String(row.status)));
	const kinds = [
		...RUN_KINDS.filter((kind) => observedKinds.has(kind)),
		...[...observedKinds].filter((kind) => !isOneOf(RUN_KINDS, kind)),
	].sort();
	const statuses = [
		...RUN_STATUSES.filter((status) => observedStatuses.has(status)),
		...[...observedStatuses].filter((status) => !isOneOf(RUN_STATUSES, status)),
	].sort();
	const filterButton = (
		type: "kind" | "status",
		value: string | undefined,
		label: string,
	): string => {
		const active = (type === "kind" ? activeKind : activeStatus) === value;
		return `<a href="${esc(probeHref({ tab: "runs", [type]: value }))}" class="du-btn du-btn-xs du-btn-outline${active ? " du-btn-active" : ""}" aria-pressed="${active}">${esc(label)}</a>`;
	};
	const filtersHtml = `<div class="probe-run-filters"><span class="probe-filter-label">kind</span><span class="du-join">${filterButton("kind", undefined, "all")}${kinds.map((kind) => filterButton("kind", kind, kind)).join("")}</span><span class="probe-filter-label">status</span><span class="du-join">${filterButton("status", undefined, "all")}${statuses.map((status) => filterButton("status", status, status)).join("")}</span></div>`;
	// Version diffs: what changed relative to the previous (older) version.
	const defContents = new Map<string, Record<string, unknown>>();
	if (hashes.rows.length > 1) {
		const contentRows = await client.execute({
			sql: "SELECT hash, content_json FROM definitions WHERE id = ? AND kind = 'probe'",
			args: [probeId],
		});
		for (const row of contentRows.rows) {
			const content = tryParse(row.content_json);
			if (content && typeof content === "object") {
				defContents.set(String(row.hash), content as Record<string, unknown>);
			}
		}
	}
	const nodeIdsOf = (
		content: Record<string, unknown> | undefined,
	): string[] => {
		const graph = content?.graph as
			| { nodes?: Array<{ id?: unknown }> }
			| undefined;
		return (graph?.nodes ?? []).map((node) => String(node.id ?? ""));
	};
	const versionDiff = (
		prev: Record<string, unknown> | undefined,
		curr: Record<string, unknown> | undefined,
	): string => {
		if (!prev || !curr) return "—";
		const parts: string[] = [];
		if (String(prev.version) !== String(curr.version)) {
			parts.push(`v${String(prev.version)}→${String(curr.version)}`);
		}
		const prevNodes = nodeIdsOf(prev);
		const currNodes = nodeIdsOf(curr);
		const added = currNodes.filter((id) => !prevNodes.includes(id));
		const removed = prevNodes.filter((id) => !currNodes.includes(id));
		if (added.length > 0) parts.push(`+steps: ${added.join(", ")}`);
		if (removed.length > 0) parts.push(`−steps: ${removed.join(", ")}`);
		const changedKeys = Object.keys(curr).filter(
			(key) =>
				!["version", "graph", "description", "id"].includes(key) &&
				JSON.stringify(prev[key]) !== JSON.stringify(curr[key]),
		);
		if (changedKeys.length > 0)
			parts.push(`changed: ${changedKeys.join(", ")}`);
		return parts.length > 0
			? parts.join("; ")
			: "cosmetic changes (content hash)";
	};
	const versionsHtml = `<div class="probe-version-list">${hashes.rows
		.map((row, index) => {
			const hash = String(row.probe_hash);
			const curr = defContents.get(hash);
			const prevRow = hashes.rows[index + 1];
			const prev = prevRow
				? defContents.get(String(prevRow.probe_hash))
				: undefined;
			const diff = prevRow ? versionDiff(prev, curr) : "first version";
			const changeBadges = diff
				.split("; ")
				.map(
					(change) =>
						`<span class="du-badge du-badge-sm du-badge-neutral">${esc(change)}</span>`,
				)
				.join("");
			return `<article class="probe-version${index === 0 ? " is-current" : ""}">
<div class="probe-version-head"><a class="mono" href="#ver-${esc(hash)}" title="Open version diff for ${esc(hash)}">${esc(short(hash))}</a>${index === 0 ? '<span class="du-badge du-badge-sm du-badge-info">current</span>' : ""}<span class="probe-version-runs">${esc(row.runs)} runs</span></div>
<div class="probe-version-date"><time datetime="${esc(row.last_used)}" title="${esc(row.last_used)} UTC">${esc(`${fmtDate(row.last_used)}, ${fmtTime(row.last_used)}`)} UTC</time></div>
<div class="probe-version-changes">${changeBadges}</div>
</article>`;
		})
		.join("\n")}</div>`;

	// Probe definition: description, version, workflow I/O, agents/inferences, graph.
	const defContent = tryParse(definition.rows[0]?.content_json) as
		| DefinitionContent
		| undefined;
	const defGraph = tryParse(definition.rows[0]?.graph_json) as
		| { nodes?: GraphNode[] }
		| undefined;
	const definitionHtml = !definition.rows[0]
		? '<div class="du-alert du-alert-info">Definition is not registered.</div>'
		: activeTab === "definition"
			? await renderProbeDefinition({
					client,
					probeId,
					content: defContent,
					graph: defGraph,
					registered: probes?.get(probeId)?.definition,
					fallbackHash: String(latestRun.probe_hash),
					storedHash: String(definition.rows[0].hash ?? ""),
					storedVersion: definition.rows[0].version,
					runs: runs.rows,
					goldenRows: golden.rows,
					prefs: chrome.prefs,
				})
			: "";

	const verdictsHtml = `<table class="du-table du-table-sm">
<tr><th>verdict</th><th>target</th><th>rationale</th><th>run</th><th>created</th></tr>
${verdicts.rows
	.map(
		(row) => `<tr>
<td>${badge(String(row.verdict))}</td>
<td class="mono">${esc(row.target_kind)}:${esc(row.target_key)}</td>
<td title="${esc(String(row.rationale ?? ""))}">${esc(String(row.rationale ?? "").slice(0, 160))}${String(row.rationale ?? "").length > 160 ? "…" : ""}</td>
<td class="mono"><a href="/runs/${row.run_id}">${short(String(row.run_id))}</a></td>
<td class="ts">${esc(row.created_at)}</td>
</tr>`,
	)
	.join("\n")}
</table>`;

	// Only sets built from verdicts of THIS probe (probe context).
	const goldenRows = golden.rows.filter((row) => Number(row.probe_items) > 0);
	const goldenHtml = `<table class="du-table du-table-sm">
<tr><th>golden set</th><th>status</th><th class="num">total items</th><th class="num">from this probe</th><th>created</th></tr>
${goldenRows
	.map(
		(row) => `<tr>
<td><a href="/golden/${row.golden_id}"><strong>${esc(row.name)}</strong></a> <span class="kv">v${esc(row.version)}</span></td>
<td>${badge(String(row.status))}</td>
<td class="num">${esc(row.total_items)}</td>
<td class="num">${esc(row.probe_items ?? 0)}</td>
<td class="ts">${esc(row.created_at)}</td>
</tr>`,
	)
	.join("\n")}
</table>`;
	const reviewHtml =
		verdicts.rows.length === 0 && goldenRows.length === 0
			? '<div class="du-alert du-alert-info">No review data yet. Verdicts and golden sets appear after golden queue → ingest.</div>'
			: `${verdicts.rows.length > 0 ? `<h3 class="subsec">Verdicts</h3>${verdictsHtml}` : ""}${goldenRows.length > 0 ? `<h3 class="subsec">Golden</h3>${goldenHtml}` : ""}`;
	const tabs = (
		[
			["runs", "Runs"],
			["review", "Review"],
			["definition", "Definition"],
			["versions", "Versions"],
		] as const
	)
		.map(
			([value, label]) =>
				`<a href="${esc(probeHref({ tab: value }))}" class="du-tab${activeTab === value ? " du-tab-active" : ""}" role="tab" aria-selected="${activeTab === value}">${label}</a>`,
		)
		.join("");
	const tabContent =
		activeTab === "review"
			? `<section class="probe-tab-panel" role="tabpanel"><h2 class="probe-section-title">Review <span class="sec-sub">Verdicts + Golden</span></h2>${reviewHtml}</section>`
			: activeTab === "definition"
				? `<section class="probe-tab-panel" role="tabpanel"><h2 class="probe-section-title">Definition</h2>${definitionHtml}</section>`
				: activeTab === "versions"
					? `<section class="probe-tab-panel" role="tabpanel"><h2 class="probe-section-title">Versions</h2>${versionsHtml}</section>`
					: `<section class="probe-tab-panel" role="tabpanel"><div class="probe-runs-heading"><h2 class="probe-section-title">Runs</h2><span class="run-row-muted">${filteredRuns.length} matching</span></div>${filtersHtml}${rowsHtml}<div class="probe-workflow-wrap">${workflowHtml}</div></section>`;
	const latestModel = String(latestRun.model_requested ?? "—");
	const latestDataset = String(latestRun.dataset_ref ?? "—");
	const body = `<div class="probe-page">
<nav class="du-breadcrumbs probe-breadcrumb" aria-label="Breadcrumb"><ul><li><a href="/">Probes</a></li><li aria-current="page">${esc(probeId)}</li></ul></nav>
<header class="probe-header"><div><h1>${esc(probeId)}</h1><div class="probe-subtitle"><span class="mono" title="${esc(latestModel)}">${esc(lastPathSegment(latestModel))}</span><span aria-hidden="true">·</span><span class="mono" title="${esc(latestDataset)}">${esc(lastPathSegment(latestDataset))}</span><span aria-hidden="true">·</span><span class="mono" title="${esc(latestRun.probe_hash)}">${esc(short(String(latestRun.probe_hash)))}</span></div></div><div class="probe-header-actions">${launcher}${compareLatest}</div></header>
<div class="du-stats du-stats-horizontal summary-strip probe-kpis">
<div class="du-stat"><div class="du-stat-title">successful runs</div><div class="du-stat-value">${done}/${runs.rows.length}</div><div class="du-stat-desc">successful / total</div></div>
<div class="du-stat"><div class="du-stat-title">Latest</div><div class="du-stat-value probe-latest-value">${badge(String(latestRun.status))}<a href="/runs/${encodeURIComponent(latestId)}" class="mono" title="${esc(latestId)}">${esc(short(latestId))}</a></div><div class="du-stat-desc" title="${esc(latestRun.started_at)} UTC">${esc(relativeTime(latestRun.started_at))}</div></div>
<div class="du-stat"><div class="du-stat-title">versions</div><div class="du-stat-value">${hashes.rows.length}</div><div class="du-stat-desc">definition hashes</div></div>
<div class="du-stat" title="Provider-reported cost for the latest shown runs"><div class="du-stat-title">cost</div><div class="du-stat-value">${latestCost > 0 ? fmtCost(latestCost) : "—"}</div><div class="du-stat-desc">latest ${summaryRuns.length} runs</div></div>
</div>
<div class="probe-latest-verdict ${latestChecksTone}"><strong>Latest:</strong> ${esc(latestVerdict)}</div>
<div class="du-tabs du-tabs-lift probe-tabs" role="tablist" aria-label="Probe sections">${tabs}</div>
${tabContent}
</div>`;
	return page(`probe ${probeId}`, body, live, chrome);
}

function kvTable(pairs: Array<[string, string]>): string {
	return `<table>${pairs
		.map(
			([key, value]) =>
				`<tr><th style="width:220px">${esc(key)}</th><td>${value}</td></tr>`,
		)
		.join("\n")}</table>`;
}

interface RepairIssue {
	code: string;
	path: string;
	message: string;
}

interface RepairRoundInfo {
	round: number;
	className: string;
	issuesCount: number;
	issuesTop: RepairIssue[];
}

interface TransportRetryInfo {
	className: string;
	attempt?: number;
	maxRetries?: number;
	retryBudget?: "bounded" | "until_success";
}

interface AttemptRoundInfo {
	repair?: RepairRoundInfo;
	retries: TransportRetryInfo[];
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function optionalPositiveInteger(value: unknown): number | undefined {
	const number = Number(value);
	return Number.isInteger(number) && number > 0 ? number : undefined;
}

function repairIssuesOfEvent(value: unknown): RepairIssue[] {
	if (!Array.isArray(value)) return [];
	return value.map((issue) => {
		const record = recordOf(issue) ?? {};
		return {
			code: String(record.code ?? "unknown"),
			path: String(record.path ?? "$"),
			message: String(record.message ?? ""),
		};
	});
}

/**
 * Match llm_retry events with journaled attempts. Model-layer retries happen
 * INSIDE the current generation, whereas repair round N starts generation N+1.
 * Therefore payload.attempt must not be confused with attempts.attempt_seq:
 * the former is the retry counter inside the model call, while the latter is
 * the sequential journal attempt number within the run.
 */
function attemptRoundInfoById(
	attempts: ReadonlyArray<Record<string, unknown>>,
	events: ReadonlyArray<Record<string, unknown>>,
): Map<string, AttemptRoundInfo> {
	const attemptKey = (stage: unknown, itemKey: unknown): string =>
		`${stage ?? ""}${itemKey ?? ""}`;
	const attemptsByKey = new Map<string, Array<Record<string, unknown>>>();
	for (const attempt of attempts) {
		const key = attemptKey(attempt.stage, attempt.item_key);
		const group = attemptsByKey.get(key) ?? [];
		group.push(attempt);
		attemptsByKey.set(key, group);
	}
	const eventsByKey = new Map<
		string,
		Array<{ payload: Record<string, unknown> }>
	>();
	for (const row of events) {
		if (row.type !== "llm_retry") continue;
		const payload = recordOf(tryParse(row.payload_json));
		if (!payload) continue;
		const key = attemptKey(payload.stage, payload.itemKey);
		const group = eventsByKey.get(key) ?? [];
		group.push({ payload });
		eventsByKey.set(key, group);
	}
	const result = new Map<string, AttemptRoundInfo>();
	const infoFor = (attempt: Record<string, unknown>): AttemptRoundInfo => {
		const id = String(attempt.attempt_id);
		const info = result.get(id) ?? { retries: [] };
		result.set(id, info);
		return info;
	};
	for (const [key, retryEvents] of eventsByKey) {
		const group = attemptsByKey.get(key);
		if (!group) continue;
		let generationIndex = 0;
		for (const { payload } of retryEvents) {
			const details = recordOf(payload.details);
			if (details?.repair === true) {
				const round =
					optionalPositiveInteger(details.round) ?? generationIndex + 1;
				generationIndex = Math.max(generationIndex, round);
				const target = group[round];
				if (!target) continue;
				const issuesTop = repairIssuesOfEvent(details.issuesTop);
				const issuesCount = Number(details.issuesCount);
				infoFor(target).repair = {
					round,
					className: String(payload.class ?? "unknown"),
					issuesCount:
						Number.isFinite(issuesCount) && issuesCount >= 0
							? Math.trunc(issuesCount)
							: issuesTop.length,
					issuesTop,
				};
				continue;
			}
			const target = group[generationIndex];
			if (!target) continue;
			infoFor(target).retries.push({
				className: String(payload.class ?? "unknown"),
				attempt: optionalPositiveInteger(payload.attempt),
				maxRetries: optionalPositiveInteger(payload.maxRetries),
				retryBudget:
					payload.retryBudget === "bounded" ||
					payload.retryBudget === "until_success"
						? payload.retryBudget
						: undefined,
			});
		}
	}
	return result;
}

function attemptRoundBadges(info: AttemptRoundInfo | undefined): string {
	if (!info) return "";
	const repair = info.repair;
	const retryClasses = [
		...new Set(info.retries.map((retry) => retry.className)),
	];
	const retryTitle = info.retries
		.map(
			(retry) =>
				`${retry.className}: model-layer retry ${retry.attempt ?? "?"}${retry.retryBudget === "until_success" ? " · until success" : retry.maxRetries !== undefined ? ` of ${retry.maxRetries}` : ""}`,
		)
		.join("\n");
	return `${info.retries.length > 0 ? `<span class="du-badge du-badge-sm du-badge-warning attempt-round-badge" title="${esc(retryTitle)}">retry${info.retries.length > 1 ? ` ×${info.retries.length}` : ""} · ${esc(retryClasses.join("/"))}</span>` : ""}${repair ? ` <span class="du-badge du-badge-sm du-badge-info attempt-round-badge">repair round ${repair.round} · ${esc(repair.className)}</span> <span class="attempt-issues-count mono">${repair.issuesCount.toLocaleString()} ${repair.issuesCount === 1 ? "issue" : "issues"}</span>` : ""}`;
}

function repairFeedbackPromptOf(prompt: unknown): string | undefined {
	if (prompt == null) return undefined;
	const text = String(prompt);
	const sectionStart = text.indexOf("## Repair feedback");
	const markerStart = text.indexOf("Previous output rejected");
	const start =
		sectionStart >= 0 ? sectionStart : markerStart >= 0 ? markerStart : -1;
	return start >= 0 ? text.slice(start) : undefined;
}

function renderRepairFeedback(
	repair: RepairRoundInfo,
	prompt: unknown,
	instance: string,
	open: boolean,
	cap: number,
): string {
	const explanation =
		"validator rejected the previous output; the model received this list and its previous answer to fix";
	const groups = new Map<
		string,
		{
			code: string;
			count: number;
			examples: Map<string, { path: string; message: string; count: number }>;
		}
	>();
	for (const issue of repair.issuesTop) {
		const group = groups.get(issue.code) ?? {
			code: issue.code,
			count: 0,
			examples: new Map(),
		};
		group.count += 1;
		const exampleKey = JSON.stringify([issue.path, issue.message]);
		const example = group.examples.get(exampleKey) ?? {
			path: issue.path,
			message: issue.message,
			count: 0,
		};
		example.count += 1;
		group.examples.set(exampleKey, example);
		groups.set(issue.code, group);
	}
	const groupsHtml = [...groups.values()]
		.map(
			(group) =>
				`<section class="repair-issue-group"><div class="repair-issue-group-head"><span class="repair-issue-code mono">${esc(group.code)}</span><span class="kv">${group.count} shown</span></div><ul class="repair-issue-list">${[
					...group.examples.values(),
				]
					.map(
						(example) =>
							`<li><div class="repair-issue-path mono">${esc(example.path)}${example.count > 1 ? ` <span class="repair-issue-count">×${example.count}</span>` : ""}</div><div class="repair-issue-message">${esc(example.message)}</div></li>`,
					)
					.join("")}</ul></section>`,
		)
		.join("");
	const feedbackPrompt = repairFeedbackPromptOf(prompt);
	return `<section class="repair-feedback" data-repair-round="${repair.round}" aria-labelledby="${instance}-repair-title">
<div class="repair-feedback-head"><h3 id="${instance}-repair-title">Repair feedback <span class="kv">round ${repair.round} · ${esc(repair.className)}</span></h3><span class="repair-feedback-help" tabindex="0" title="${esc(explanation)}" aria-label="${esc(explanation)}">what the model received</span></div>
<p class="repair-feedback-summary"><strong>${repair.issuesCount.toLocaleString()} validator ${repair.issuesCount === 1 ? "issue" : "issues"}</strong> · ${repair.issuesTop.length} recorded ${repair.issuesTop.length === 1 ? "example" : "examples"}, grouped by code.</p>
${groupsHtml || '<p class="kv">No issue examples were recorded in this event.</p>'}
${feedbackPrompt ? detailsBlock("Repair feedback prompt", pre(feedbackPrompt, cap), open) : ""}
</section>`;
}

/** Single attempt (prompt/messages/io/raw/parsed/usage/cost) — shared renderer
 * for the run page and step drawer fragments. The "full view" button uses the
 * shared data-drawer-url mechanism (absolute URL, so it works identically on
 * /runs/:id and on the probe page). */
function renderAttemptHtml(
	attempt: Record<string, unknown>,
	runId: string,
	allowedSets: Record<string, string[]> | undefined,
	render: {
		jsonMode: "raw" | "tree";
		openAll: boolean;
		idPrefix: string;
		cap?: number;
		fullView?: boolean;
		schemas?: { input?: unknown; output?: unknown };
	},
	roundInfo?: AttemptRoundInfo,
): string {
	const status = String(attempt.status);
	const CAP = render.cap ?? 30_000;
	const instance = `${render.idPrefix}-${String(attempt.attempt_id)}`.replace(
		/[^a-zA-Z0-9_-]/g,
		"_",
	);
	// Heavy fields: preview with explicit truncation notice + link to full view.
	const dbLocal = (summary: string, content: string, open = false): string =>
		detailsBlock(summary, content, render.openAll || open);
	const jbLocal = (value: unknown, maxLength = 200_000): string =>
		jsonBlock(value, maxLength, render.jsonMode);
	const attemptContent = (
		label: string,
		text: unknown,
		isJson: boolean,
		field: string,
	): string => {
		if (text == null) return "";
		const raw = String(text);
		const truncated = raw.length > CAP;
		const fullLink = truncated
			? ` · <a href="/runs/${runId}/attempt/${attempt.attempt_id}/${field}">full →</a>`
			: "";
		return `<div class="attempt-field"><div class="attempt-field-meta">${esc(label)} · ${raw.length.toLocaleString()} chars${fullLink}</div>${isJson ? jbLocal(tryParse(text), CAP) : pre(raw, CAP)}</div>`;
	};
	const allowedHtml = allowedSets
		? `<div class="attempt-field"><div class="attempt-field-meta">Allowed sets · ${Object.values(allowedSets).reduce((sum, values) => sum + values.length, 0)} values</div>${jbLocal(allowedSets, 60_000)}</div>`
		: "";
	const panels = [
		{
			key: "input",
			label: "Input",
			content: [
				attemptContent("Input", attempt.input_json, true, "input"),
				schemaDetails(
					"input schema",
					render.schemas?.input,
					render.jsonMode,
					false,
					allowedSets,
				),
				attemptContent(
					"Model messages",
					attempt.model_messages,
					true,
					"model_messages",
				),
				allowedHtml,
			]
				.filter(Boolean)
				.join("\n"),
		},
		{
			key: "prompt",
			label: "Prompt",
			content: attemptContent("Prompt", attempt.prompt, false, "prompt"),
		},
		{
			key: "raw",
			label: "Raw output",
			content: attemptContent(
				"Raw output",
				attempt.raw_output,
				false,
				"raw_output",
			),
		},
		{
			key: "parsed",
			label: "Parsed",
			content: [
				attemptContent(
					"Parsed output",
					attempt.parsed_output,
					true,
					"parsed_output",
				),
				schemaDetails(
					"output schema",
					render.schemas?.output,
					render.jsonMode,
					false,
					allowedSets,
				),
			]
				.filter(Boolean)
				.join("\n"),
		},
	];
	const defaultPanel = panels.find((panel) => panel.content)?.key ?? "input";
	const attemptTabs = panels.some((panel) => panel.content)
		? `<div class="du-tabs du-tabs-box attempt-tabs">${panels
				.map(
					(panel) =>
						`<div class="attempt-tab"><input class="attempt-tab-input" type="radio" id="${instance}-${panel.key}" name="${instance}-tab"${panel.key === defaultPanel && panel.content ? " checked" : ""}${panel.content ? "" : " disabled"}><label class="du-tab attempt-tab-label${panel.content ? "" : " is-disabled"}" for="${instance}-${panel.key}"${panel.content ? "" : ' title="No payload recorded"'}>${panel.label}</label><div class="attempt-tab-panel">${panel.content}</div></div>`,
				)
				.join("")}</div>`
		: '<p class="empty-box">No attempt payload recorded.</p>';
	const errors: string[] = [];
	if (attempt.error != null)
		errors.push(`<pre class="diff-del">${esc(attempt.error)}</pre>`);
	// Typed error details (unified registry): class, statusCode, url,
	// responseBody, and cause chain for debugging rather than a single line.
	const errDetails = tryParse(attempt.error_details_json) as
		| {
				class?: string;
				retryable?: boolean;
				statusCode?: number;
				url?: string;
				responseBody?: string;
				causeChain?: string[];
		  }
		| undefined;
	if (errDetails?.class) {
		const meta = [
			errDetails.statusCode !== undefined
				? `HTTP ${errDetails.statusCode}`
				: "",
			errDetails.retryable !== undefined
				? errDetails.retryable
					? "retryable"
					: "not retryable"
				: "",
			errDetails.url ?? "",
		]
			.filter(Boolean)
			.join(" · ");
		errors.push(
			`<div class="att-error-details"><span class="du-badge du-badge-sm du-badge-error mono">${esc(errDetails.class)}</span> <span class="kv">${esc(meta)}</span>${
				errDetails.responseBody
					? dbLocal(
							`responseBody (${errDetails.responseBody.length.toLocaleString()} chars)`,
							pre(errDetails.responseBody, 200_000),
						)
					: ""
			}${
				errDetails.causeChain && errDetails.causeChain.length > 1
					? dbLocal(
							`cause chain (${errDetails.causeChain.length})`,
							pre(errDetails.causeChain.join("\n"), 60_000),
						)
					: ""
			}</div>`,
		);
	}
	const usage = tryParse(attempt.usage_json) as
		| { inputTokens?: number; outputTokens?: number }
		| undefined;
	const cost = costOfUsage(attempt.usage_json);
	const repairFeedback = roundInfo?.repair
		? renderRepairFeedback(
				roundInfo.repair,
				attempt.prompt,
				instance,
				render.openAll,
				CAP,
			)
		: "";
	return `<div class="attempt ${esc(status)}">
<div class="att-head"><strong class="mono">#${esc(attempt.attempt_seq)}</strong> ${badge(status)} ${attemptRoundBadges(roundInfo)}
<span class="kv att-meta">${esc(attempt.stage ?? "")} ${esc(attempt.item_key ?? "")} · ${esc(attempt.agent_name ?? "")} · <span class="mono">${esc(attempt.model_observed ?? attempt.model_requested ?? "?")}</span>${attempt.duration_ms != null ? ` · <span class="mono">${(Number(attempt.duration_ms) / 1000).toFixed(1)}s</span>` : ""}${usage ? ` · <span class="mono">${(usage.inputTokens ?? 0).toLocaleString()}→${(usage.outputTokens ?? 0).toLocaleString()}</span> tok` : ""}${cost ? ` · <span class="mono">${fmtCost(cost.total)}</span>` : ""}${attempt.finish_reason ? ` · ${esc(attempt.finish_reason)}` : ""}</span>
${render.fullView === false ? "" : `<button type="button" class="du-btn du-btn-xs du-btn-ghost" data-drawer-url="/runs/${runId}/attempt/${esc(attempt.attempt_id)}/fragment" data-drawer-title="Attempt ${esc(attempt.attempt_id)}">full view ⇱</button>`}</div>
${repairFeedback}
${errors.join("\n")}
${attemptTabs}
</div>`;
}

/** Compact run pages keep every attempt navigable without shipping its payload. */
function renderAttemptCompactHtml(
	attempt: Record<string, unknown>,
	runId: string,
	roundInfo?: AttemptRoundInfo,
): string {
	const status = String(attempt.status);
	const usage = tryParse(attempt.usage_json) as
		| { inputTokens?: number; outputTokens?: number }
		| undefined;
	const cost = costOfUsage(attempt.usage_json);
	return `<div class="attempt attempt-compact ${esc(status)}">
<div class="att-head"><strong class="mono">#${esc(attempt.attempt_seq)}</strong> ${badge(status)} ${attemptRoundBadges(roundInfo)}
<span class="kv att-meta">${esc(attempt.stage ?? "")} ${esc(attempt.item_key ?? "")} · ${esc(attempt.agent_name ?? "")} · <span class="mono">${esc(attempt.model_observed ?? attempt.model_requested ?? "?")}</span>${attempt.duration_ms != null ? ` · <span class="mono">${(Number(attempt.duration_ms) / 1000).toFixed(1)}s</span>` : ""}${usage ? ` · <span class="mono">${(usage.inputTokens ?? 0).toLocaleString()}→${(usage.outputTokens ?? 0).toLocaleString()}</span> tok` : ""}${cost ? ` · <span class="mono">${fmtCost(cost.total)}</span>` : ""}${attempt.finish_reason ? ` · ${esc(attempt.finish_reason)}` : ""}</span>
<button type="button" class="du-btn du-btn-xs du-btn-ghost" data-drawer-url="/runs/${runId}/attempt/${esc(attempt.attempt_id)}/fragment" data-drawer-title="Attempt ${esc(attempt.attempt_id)}">full view ⇱</button></div>
</div>`;
}

/** Step anchor ID (shared across run page, matrix page, and drawer fragments). */
function stepAnchor(stepId: string): string {
	return `step-${stepId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

function runStepStatus(status: string): string {
	return `<span class="run-step-status" title="${esc(status)}">${badge(status)}</span>`;
}

/** Matrix group page (stability run): aggregate + table of N runs + check flips
 * for visual comparison across runs of one version. */
/** Verdict over a stability report: level + reason + next action. Heuristic
 * documented directly on the page (no hidden magic). */
function stabilityVerdict(input: {
	passAtM: number;
	done: number;
	error: number;
	weakestField?: { field: string; mean: number };
	hasGolden: boolean;
}): { level: string; cls: string; reason: string; action: string } {
	if (input.error > 0 && input.done < 5) {
		return {
			level: "not assessed",
			cls: "warning",
			reason: `too few done runs (${input.done}) with infrastructure failures (${input.error}) — metrics are based on incomplete data`,
			action:
				"fix infrastructure first (retries/provider), then assess semantic stability",
		};
	}
	const level =
		input.passAtM >= 0.8 ? "high" : input.passAtM >= 0.4 ? "partial" : "low";
	const cls =
		input.passAtM >= 0.8
			? "success"
			: input.passAtM >= 0.4
				? "warning"
				: "error";
	const reason = input.weakestField
		? `main variance is in field “${input.weakestField.field}” (${input.weakestField.mean.toFixed(2)})`
		: "based on all fields";
	const action =
		input.passAtM >= 0.8
			? "stability is acceptable; you can expand the dataset"
			: input.hasGolden
				? "review flaky golden items: these blind spots need a stronger prompt or a corrected golden set"
				: "iterate on the prompt using the top flaky items, then rerun the same group";
	return { level, cls, reason, action };
}

function matrixRepLabel(run: Record<string, unknown>, index: number): string {
	const variant = tryParse(run.variant_json) as
		| { rep?: string | number }
		| undefined;
	return variant?.rep !== undefined && String(variant.rep) !== ""
		? `rep ${variant.rep}`
		: `#${index + 1}`;
}

function matrixTerm(text: string, explanation: string): string {
	// One tooltip per term: the styled daisyUI bubble only. A `title` here
	// would stack the browser-native tooltip on top of it.
	return `<span class="matrix-term du-tooltip du-tooltip-bottom" data-tip="${esc(explanation)}" tabindex="0">${esc(text)}</span>`;
}

// Drawer variant: .aq-drawer-body suppresses daisyUI bubbles (their invisible
// boxes would inflate the drawer scroller), so the drawer keeps the native
// title tooltip instead — still exactly one tooltip per term.
function matrixTermNative(text: string, explanation: string): string {
	return `<span class="matrix-term" title="${esc(explanation)}" tabindex="0">${esc(text)}</span>`;
}

/** Extract the mechanism kind and threshold from a persisted presence entry
 * type, a declared FieldComparison, or nothing — no per-field literals. */
function matrixFieldKindThreshold(
	declaration: unknown,
	fallbackThreshold: number | undefined,
): { kind: string | undefined; threshold: number | undefined } {
	if (typeof declaration === "string") {
		return { kind: declaration, threshold: fallbackThreshold };
	}
	if (typeof declaration === "function") {
		return { kind: "custom", threshold: fallbackThreshold };
	}
	if (declaration !== null && typeof declaration === "object") {
		if ("matcher" in declaration || "extractor" in declaration) {
			const resolved = resolveFieldRule(
				declaration as import("./stability").FieldComparison,
			);
			return {
				kind: typeof resolved.type === "function" ? "custom" : resolved.type,
				threshold: resolved.threshold,
			};
		}
		const record = declaration as { type?: unknown; threshold?: unknown };
		const kind =
			typeof record.type === "string"
				? record.type
				: typeof record.type === "function"
					? "custom"
					: undefined;
		return {
			kind,
			threshold:
				typeof record.threshold === "number"
					? record.threshold
					: fallbackThreshold,
		};
	}
	return { kind: undefined, threshold: fallbackThreshold };
}

/** Plain-language reading of a field rule, derived from the mechanism kind
 * and the resolved threshold — the reader does not need to know the
 * comparison algorithm. */
function matrixRulePlain(
	kind: string | undefined,
	threshold: number | undefined,
): string {
	switch (kind) {
		case "exact":
			return "values must match exactly";
		case "normalized":
			return "values must match after lowercasing and cleanup";
		case "set":
			return threshold === undefined
				? "lists must overlap enough"
				: `lists must overlap by at least ${matrixPercent(threshold)}`;
		case "embedding":
			return threshold === undefined
				? "values must mean nearly the same"
				: `values must mean nearly the same (similarity ≥ ${threshold})`;
		case "custom":
			return threshold === undefined
				? "a custom similarity check must pass"
				: `a custom similarity check must score ≥ ${threshold}`;
		case "features":
			return "every extracted feature of the value must pass its own check (feature-based match)";
		default:
			return "the comparison rule is not recorded";
	}
}

/** Rich plain text for a composite ("features") field: one clause per
 * extracted feature, derived from the resolved declaration — no literals. */
function matrixRuleFeaturesPlain(
	features: ReadonlyArray<{
		feature: string;
		extract: unknown;
		type: unknown;
		threshold?: number;
	}>,
): string {
	if (features.length === 0) return matrixRulePlain("features", undefined);
	const parts = features.map((feature) => {
		const extractName =
			typeof feature.extract === "function"
				? resolveFeatureExtractor(
						feature.extract as (value: unknown) => unknown,
					).name
				: String(feature.extract ?? feature.feature);
		const kind =
			typeof feature.type === "function"
				? "custom"
				: typeof feature.type === "string"
					? feature.type
					: undefined;
		return `${extractName} → ${matrixRulePlain(kind, feature.threshold)}`;
	});
	return `all features must pass: ${parts.join(" · ")}`;
}

/** Rule display for cards/headers: rich per-feature text when the composite
 * declaration is at hand; the generic gloss plus the technical string (which
 * already lists the features) when only the "features" kind persisted. */
function matrixRuleDisplay(
	declaration: unknown,
	kind: string | undefined,
	threshold: number | undefined,
	technical: string | undefined,
): string {
	if (kind !== "features") return matrixRulePlain(kind, threshold);
	if (declaration !== null && typeof declaration === "object") {
		const resolved = resolveFieldRule(
			declaration as import("./stability").FieldComparison,
		);
		if (resolved.features !== undefined && resolved.features.length > 0) {
			return matrixRuleFeaturesPlain(resolved.features);
		}
	}
	return technical
		? `${matrixRulePlain("features", threshold)} · ${technical}`
		: matrixRulePlain("features", threshold);
}

/** Short form of the same rule for compact rows; the full plain phrase lives
 * in the element's tooltip. */
function matrixRuleShort(
	kind: string | undefined,
	threshold: number | undefined,
): string {
	switch (kind) {
		case "exact":
			return "exact match";
		case "normalized":
			return "match after cleanup";
		case "set":
			return threshold === undefined
				? "list overlap"
				: `overlap ≥ ${matrixPercent(threshold)}`;
		case "embedding":
			return threshold === undefined
				? "similar meaning"
				: `similar meaning ≥ ${threshold}`;
		case "custom":
			return threshold === undefined ? "custom check" : `custom ≥ ${threshold}`;
		case "features":
			return "feature-based AND";
		default:
			return "rule n/a";
	}
}

function matrixPercent(value: number): string {
	return `${(value * 100).toFixed(1)}%`;
}

function matrixPresencePercent(value: number): string {
	return `${Math.round(value * 100)}%`;
}

function matrixFieldPresenceExplanation(entry: FieldPresenceEntry): string {
	const { kind, threshold } = matrixFieldKindThreshold(
		entry.type,
		entry.threshold,
	);
	return `${entry.present} of ${entry.runs} item×run checks passed (${matrixPresencePercent(entry.rate)}). Each check asks one completed run for an item whose ${entry.field} passes the rule: ${matrixRulePlain(kind, threshold)}. Fields are checked independently, so the whole item does not need to match.`;
}

function matrixFieldLabel(field: string): string {
	const words = field
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.trim();
	return words.length === 0
		? field
		: `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

function matrixScoreBar(score: number, threshold?: number): string {
	const boundedScore = Math.max(0, Math.min(1, score));
	const boundedThreshold =
		threshold === undefined ? undefined : Math.max(0, Math.min(1, threshold));
	const below =
		boundedThreshold !== undefined && boundedScore < boundedThreshold;
	const label = `similarity ${score.toFixed(3)} out of 1${boundedThreshold === undefined ? "" : ` · needs at least ${boundedThreshold} to pass`}`;
	const thresholdMark =
		boundedThreshold === undefined
			? ""
			: `<line class="score-bar-threshold" x1="${1 + 98 * boundedThreshold}" y1="0" x2="${1 + 98 * boundedThreshold}" y2="14"><title>Passing threshold ${boundedThreshold}</title></line>`;
	const thresholdLabel =
		boundedThreshold === undefined
			? ""
			: matrixTerm(
					`pass ≥ ${boundedThreshold}`,
					"Minimum field similarity required to count as a match.",
				);
	// The threshold term stays OUTSIDE the titled .score-bar span: a nested
	// hover would otherwise raise the parent's native tooltip next to the
	// term's own daisyUI bubble (two tooltips at once).
	return `<span class="score-bar-wrap"><span class="score-bar ${below ? "is-below" : "is-success"}" title="${esc(label)}"><svg width="104" height="14" viewBox="0 0 102 14" aria-hidden="true"><rect class="score-bar-track" x="1" y="5" width="98" height="5" rx="2.5"></rect><rect class="score-bar-fill" x="1" y="5" width="${98 * boundedScore}" height="5" rx="2.5"></rect>${thresholdMark}</svg><span class="mono">${score.toFixed(3)}</span></span>${thresholdLabel}</span>`;
}

function matrixMeter(
	value: number,
	tone: "success" | "warning" | "error" | "info" | "neutral",
	label: string,
	threshold?: number,
): string {
	const bounded = Math.max(0, Math.min(1, value));
	const boundedThreshold =
		threshold === undefined ? undefined : Math.max(0, Math.min(1, threshold));
	const thresholdMark =
		boundedThreshold === undefined
			? ""
			: `<line class="matrix-meter-threshold" x1="${boundedThreshold * 100}" y1="0" x2="${boundedThreshold * 100}" y2="8"><title>Matching threshold ${boundedThreshold}</title></line>`;
	return `<svg class="matrix-meter is-${tone}" viewBox="0 0 100 8" preserveAspectRatio="none" role="img" aria-label="${esc(label)}"><rect class="matrix-meter-track" x="0" y="0" width="100" height="8" rx="3"></rect><rect class="matrix-meter-fill" x="0" y="0" width="${bounded * 100}" height="8" rx="3"></rect>${thresholdMark}</svg>`;
}

const PARTITION_STATUS_PRESENTATION: Record<
	PartitionReportStatus,
	{ tone: "success" | "neutral" | "error"; explanation: string }
> = {
	ok: {
		tone: "success",
		explanation: "Partition metrics were computed from the persisted report.",
	},
	not_applicable: {
		tone: "neutral",
		explanation:
			"Partition comparison is not applicable for the declared universe or completed-run count.",
	},
	measurement_error: {
		tone: "error",
		explanation:
			"Partition measurement is explicitly invalid; no ARI is shown for this report.",
	},
};

// ---------- partition membership (moved / missing headline sections) ----------

/** Display model for the two owner questions (2026-11-24): which matched
 * entities sit in different groups across runs, and which are missing. */
interface PartitionMovedEntry {
	entityId: string;
	/** Representative item fields — the object render in tables. */
	fields?: Record<string, unknown>;
	/** One row per distinct group value, with the runs that assigned it. */
	variants: Array<{ cluster: string; runIndexes: number[] }>;
}

interface PartitionMissingEntry {
	entityId: string;
	/** Representative item fields — the object render in tables. */
	fields?: Record<string, unknown>;
	presentCount: number;
	absentIndexes: number[];
}

function partitionMembershipModel(
	report: Extract<PartitionReport, { status: "ok" }>,
): {
	moved: PartitionMovedEntry[];
	missing: PartitionMissingEntry[];
} | null {
	const memberships = report.memberships;
	if (!memberships) return null;
	const moved: PartitionMovedEntry[] = [];
	const missing: PartitionMissingEntry[] = [];
	for (const entry of memberships) {
		const byCluster = new Map<string, number[]>();
		const absentIndexes: number[] = [];
		entry.clusters.forEach((cluster, runIndex) => {
			if (cluster === null) {
				absentIndexes.push(runIndex);
				return;
			}
			const list = byCluster.get(cluster) ?? [];
			list.push(runIndex);
			byCluster.set(cluster, list);
		});
		if (absentIndexes.length > 0) {
			missing.push({
				entityId: entry.entityId,
				...(entry.fields ? { fields: entry.fields } : {}),
				presentCount: entry.clusters.length - absentIndexes.length,
				absentIndexes,
			});
		}
		if (byCluster.size > 1) {
			const variants = [...byCluster.entries()]
				.map(([cluster, runIndexes]) => ({ cluster, runIndexes }))
				.sort(
					(a, b) =>
						b.runIndexes.length - a.runIndexes.length ||
						a.cluster.localeCompare(b.cluster),
				);
			moved.push({
				entityId: entry.entityId,
				...(entry.fields ? { fields: entry.fields } : {}),
				variants,
			});
		}
	}
	moved.sort(
		(a, b) =>
			b.variants.length - a.variants.length ||
			a.entityId.localeCompare(b.entityId),
	);
	missing.sort(
		(a, b) =>
			a.presentCount - b.presentCount || a.entityId.localeCompare(b.entityId),
	);
	return { moved, missing };
}

/** Shared render of an item's fields as name + value parts — the same
 * presentation as the golden/fields tables (owner 2026-11-24: entities in
 * partition tables render as structured objects rather than raw composite IDs). */
function itemFieldPartsHtml(
	fields: Record<string, unknown>,
	options: { onlyFields?: readonly string[] } = {},
): string {
	const names = options.onlyFields ?? Object.keys(fields);
	return names
		.map((field) => {
			const text = runGoldenFieldValueText(fields[field]);
			return `<span class="run-golden-value-part">${names.length > 1 ? `<span class="kv">${esc(field)}</span> ` : ""}<span class="mono">${esc(text)}</span></span>`;
		})
		.join("");
}

/** Entity cell in partition tables: item display label plus the shared
 * object render of the representative fields. */
function partitionEntityObjectHtml(
	labelHtml: string,
	fields: Record<string, unknown> | undefined,
): string {
	if (!fields) return labelHtml;
	return `<div class="partition-entity"><div class="partition-entity-label">${labelHtml}</div><div class="partition-entity-fields"><span class="run-golden-value-parts">${itemFieldPartsHtml(fields)}</span></div></div>`;
}

function partitionStatusBadge(report: PartitionReport): string {
	const presentation = isOneOf(PARTITION_REPORT_STATUSES, report.status)
		? PARTITION_STATUS_PRESENTATION[report.status]
		: {
				tone: "neutral" as const,
				explanation: "Unknown partition report status.",
			};
	return `<span class="du-tooltip du-tooltip-bottom" data-tip="${esc(presentation.explanation)}" tabindex="0"><span class="du-badge du-badge-sm du-badge-${presentation.tone}">${esc(report.status.replaceAll("_", " "))}</span></span>`;
}

function fmtAri(value: number): string {
	return value.toFixed(3);
}

function ariTone(value: number): "error" | "warning" | "success" {
	return value < 0 ? "error" : value < 0.5 ? "warning" : "success";
}

function ariBucket(value: number): number {
	if (value < 0) return 0;
	if (value < 0.2) return 1;
	if (value < 0.4) return 2;
	if (value < 0.6) return 3;
	if (value < 0.8) return 4;
	if (value < 0.95) return 5;
	return 6;
}

function partitionAriMeter(value: number): string {
	const min = -0.2;
	const max = 1;
	const bounded = Math.max(min, Math.min(max, value));
	const zero = ((0 - min) / (max - min)) * 100;
	const point = ((bounded - min) / (max - min)) * 100;
	const fillX = Math.min(zero, point);
	const fillWidth = Math.abs(point - zero);
	return `<svg class="partition-ari-meter is-${ariTone(value)}" viewBox="0 0 100 12" preserveAspectRatio="none" role="img" aria-label="ARI ${esc(fmtAri(value))}; 0 is chance-level agreement"><rect class="partition-ari-track" x="0" y="4" width="100" height="5" rx="2.5"></rect><line class="partition-ari-zero" x1="${zero}" y1="1" x2="${zero}" y2="11"></line><rect class="partition-ari-fill" x="${fillX}" y="4" width="${fillWidth}" height="5" rx="2.5"></rect></svg>`;
}

function partitionKpiHtml(matrixId: string, report: PartitionReport): string {
	const label = matrixTerm(
		"Partition agreement",
		"How similarly items group together across runs (adjusted Rand index, label-free): 1 means every run forms identical groups, 0 means chance-level agreement, negative means worse than chance.",
	);
	if (report.status === "not_applicable") {
		const reason =
			report.reason === "empty_universe"
				? "The probe declared an empty universe."
				: `Need at least 2 completed runs; have ${report.runIds.length}.`;
		return `<section class="matrix-kpi"><div class="matrix-kpi-label">${label}</div><div class="matrix-kpi-value">${partitionStatusBadge(report)}</div><div class="matrix-kpi-secondary">${esc(reason)} Universe: ${report.universeSize}.</div></section>`;
	}
	if (report.status === "measurement_error") {
		const first = report.errors[0];
		return `<section class="matrix-kpi"><div class="matrix-kpi-label">${label}</div><div class="matrix-kpi-value">${partitionStatusBadge(report)}</div><div class="matrix-kpi-secondary">${report.errors.length} errors — partition data cannot be trusted.${first ? ` First: <span class="mono">${esc(first.code)}</span>${first.runId ? ` in run <span class="mono">${esc(short(first.runId))}</span>` : ""}.` : ""} <a href="/matrix/${encodeURIComponent(matrixId)}?tab=partition">Details →</a></div></section>`;
	}
	const degenerate =
		report.degeneratePairs > 0
			? ` · <span class="du-badge du-badge-sm du-badge-warning" title="All-singleton or single-cluster partition on one side; ARI is 0 or 1 there by construction.">${report.degeneratePairs} degenerate pairs</span>`
			: "";
	return `<section class="matrix-kpi"><div class="matrix-kpi-label">${label}</div><div class="matrix-kpi-value"><span class="mono">${esc(fmtAri(report.ari.mean))}</span> <span>mean ARI</span></div>${partitionAriMeter(report.ari.mean)}<div class="matrix-kpi-secondary">${matrixTerm(`F1 ${esc(fmtAri(report.f1.mean))}`, `Pairwise F1 over co-membership pairs: how precisely and completely runs group the same entities together. Range ${esc(fmtAri(report.f1.min))}–${esc(fmtAri(report.f1.max))}.`)} · ARI range ${esc(fmtAri(report.ari.min))}–${esc(fmtAri(report.ari.max))} · ${report.exactPairs}/${report.pairCount} pairs identical${degenerate}</div><div class="matrix-kpi-link"><a href="/matrix/${encodeURIComponent(matrixId)}?tab=partition">Open partition view →</a></div></section>`;
}

function partitionRunLabel(
	runId: string,
	runs: Array<Record<string, unknown>>,
): string {
	const index = runs.findIndex((run) => String(run.run_id) === runId);
	const run = runs[index];
	return run ? matrixRepLabel(run, index) : short(runId);
}

function partitionPairTitle(
	pair: PartitionPairReport,
	runs: Array<Record<string, unknown>>,
): string {
	return `${partitionRunLabel(pair.aRunId, runs)} × ${partitionRunLabel(pair.bRunId, runs)}`;
}

function partitionPanelHtml(
	matrixId: string,
	report: PartitionReport,
	runs: Array<Record<string, unknown>>,
	showAllErrors: boolean,
): string {
	if (report.status === "not_applicable") {
		const reason =
			report.reason === "empty_universe"
				? "The probe declared an empty universe."
				: `Need at least 2 completed runs; have ${report.runIds.length}.`;
		return `<section class="matrix-tab-panel" role="tabpanel"><div class="matrix-panel-heading"><div><h2>Partition</h2><p>Pairwise adjusted Rand index between completed runs.</p></div>${partitionStatusBadge(report)}</div><div class="du-alert du-alert-info">${esc(reason)} Universe: ${report.universeSize}.</div></section>`;
	}
	if (report.status === "measurement_error") {
		const visible = showAllErrors ? report.errors : report.errors.slice(0, 20);
		const rows = visible
			.map((error) => {
				const tone = isOneOf(PARTITION_ERROR_CODES, error.code)
					? "error"
					: "neutral";
				return `<tr><td><span class="du-badge du-badge-sm du-badge-${tone} mono">${esc(error.code)}</span></td><td>${error.runId ? `<a class="mono" href="/runs/${encodeURIComponent(error.runId)}">${esc(short(error.runId))}</a>` : '<span class="kv">—</span>'}</td><td class="mono">${esc(error.entityId ?? "—")}</td><td>${esc(error.message)}</td></tr>`;
			})
			.join("");
		return `<section class="matrix-tab-panel" role="tabpanel"><div class="matrix-panel-heading"><div><h2>Partition</h2><p>Measurement errors are explicit; ARI is intentionally absent.</p></div>${partitionStatusBadge(report)}</div><div class="matrix-issues-wrap"><table class="du-table du-table-sm matrix-issues-table"><thead><tr><th>Code</th><th>Run</th><th>Entity</th><th>Message</th></tr></thead><tbody>${rows}</tbody></table></div>${report.errors.length > visible.length ? `<p><a href="/matrix/${encodeURIComponent(matrixId)}?tab=partition&all=1">Show all ${report.errors.length} errors</a></p>` : ""}</section>`;
	}
	const sortedPairs = [...report.pairs].sort((a, b) => a.ari - b.ari);
	const worstPairs = sortedPairs.slice(0, 5);
	const renderPairRows = (pairs: typeof sortedPairs): string =>
		pairs
			.map((pair) => {
				const fragmentUrl = `/matrix/${encodeURIComponent(matrixId)}/pair/${encodeURIComponent(pair.aRunId)}/${encodeURIComponent(pair.bRunId)}/fragment`;
				const title = partitionPairTitle(pair, runs);
				return `<tr><td>${esc(title)}</td><td class="mono">${esc(fmtAri(pair.ari))}</td><td>${pair.intersectionSize} shared entities</td><td>${pair.degenerate ? '<span class="du-badge du-badge-sm du-badge-warning">degenerate</span>' : '<span class="kv">—</span>'}</td><td><a href="${esc(fragmentUrl)}" data-drawer-url="${esc(fragmentUrl)}" data-drawer-title="Pair ${esc(title)}">Open →</a></td></tr>`;
			})
			.join("");
	const worstRows = renderPairRows(worstPairs);
	const allPairsDisclosure =
		sortedPairs.length > 5
			? detailsBlock(
					`Show all ${sortedPairs.length} pairs`,
					`<div class="matrix-issues-wrap"><table class="du-table du-table-sm matrix-issues-table"><thead><tr><th>Pair</th><th>ARI</th><th>Shared entities</th><th>State</th><th></th></tr></thead><tbody>${renderPairRows(sortedPairs)}</tbody></table></div>`,
				)
			: "";
	const heatmapRows = report.heatmap.runIds
		.map((rowRunId, rowIndex) => {
			const cells = report.heatmap.runIds
				.map((columnRunId, columnIndex) => {
					const value = report.heatmap.values[rowIndex]?.[columnIndex] ?? 0;
					const self = rowIndex === columnIndex;
					const pair = report.pairs.find(
						(candidate) =>
							(candidate.aRunId === rowRunId &&
								candidate.bRunId === columnRunId) ||
							(candidate.aRunId === columnRunId &&
								candidate.bRunId === rowRunId),
					);
					const rowLabel = partitionRunLabel(rowRunId, runs);
					const columnLabel = partitionRunLabel(columnRunId, runs);
					const tooltip = self
						? `${rowLabel} · self`
						: `${rowLabel} × ${columnLabel} · ARI ${fmtAri(value)}${pair?.degenerate ? " · degenerate partition on one side" : ""}`;
					if (self) {
						return `<td><span class="matrix-ari-cell is-self" title="${esc(tooltip)}" aria-label="${esc(tooltip)}"></span></td>`;
					}
					const fragmentUrl = `/matrix/${encodeURIComponent(matrixId)}/pair/${encodeURIComponent(rowRunId)}/${encodeURIComponent(columnRunId)}/fragment`;
					return `<td><a class="matrix-ari-cell ari-b${ariBucket(value)}${pair?.degenerate ? " is-degenerate" : ""}" href="${esc(fragmentUrl)}" data-drawer-url="${esc(fragmentUrl)}" data-drawer-title="Pair ${esc(rowLabel)} × ${esc(columnLabel)}" title="${esc(tooltip)}" aria-label="${esc(tooltip)}">${report.heatmap.runIds.length <= 12 ? esc(value.toFixed(2)) : ""}</a></td>`;
				})
				.join("");
			return `<tr><th scope="row">${esc(partitionRunLabel(rowRunId, runs))}</th>${cells}</tr>`;
		})
		.join("\n");
	const runRows = report.runs
		.map(
			(run) =>
				`<tr><td><a class="mono" href="/runs/${encodeURIComponent(run.runId)}">${esc(short(run.runId))}</a> <span class="kv">${esc(partitionRunLabel(run.runId, runs))}</span></td><td class="mono">${run.itemCount}</td><td class="mono">${run.clusterCount}</td><td>${run.degenerate ? '<span class="du-badge du-badge-sm du-badge-warning">degenerate</span>' : '<span class="kv">—</span>'}</td></tr>`,
		)
		.join("");
	// Crisp many-to-one resolutions: several items of one run claimed the same
	// aligned entity and were folded deterministically (argmax + tie-breaks).
	const entityLink = (entityId: string): string => {
		const fragmentUrl = `/matrix/${encodeURIComponent(matrixId)}/entity/${encodeURIComponent(entityId)}/fragment`;
		return `<a class="mono" href="${esc(fragmentUrl)}" data-drawer-url="${esc(fragmentUrl)}" data-drawer-title="Entity ${esc(entityId)}">${esc(entityId)}</a>`;
	};
	const resolutions = report.resolutions ?? [];
	const resolutionsRows = resolutions
		.map((event) => {
			const candidates = event.candidates
				.map(
					(candidate, index) =>
						`<div class="run-golden-missing-item"><span class="mono">${esc(candidate.clusterValue)}</span><span class="kv">${index === 0 ? "chosen · " : ""}score ${candidate.score.toFixed(3)}</span></div>`,
				)
				.join("");
			return `<tr><td><a class="mono" href="/runs/${encodeURIComponent(event.runId)}">${esc(short(event.runId))}</a> <span class="kv">${esc(partitionRunLabel(event.runId, runs))}</span></td><td>${partitionEntityObjectHtml(entityLink(event.entityId), report.entities.find((entity) => entity.entityId === event.entityId)?.fields)}</td><td><span class="mono">${esc(event.chosen)}</span></td><td>${detailsBlock(`${event.candidates.length} candidates`, `<div class="run-golden-missing-list">${candidates}</div>`)}</td></tr>`;
		})
		.join("");
	const resolutionsHtml =
		resolutions.length === 0
			? ""
			: detailsBlock(
					`Crisp resolutions · ${resolutions.length} — several items of one run claimed the same entity and were folded deterministically (winner first)`,
					`<p class="kv">Rule: ${esc(resolutions[0]?.rule ?? "argmax score")}</p><div class="matrix-issues-wrap"><table class="du-table du-table-sm matrix-issues-table"><thead><tr><th>Run</th><th>Entity</th><th>Assigned</th><th>Candidates</th></tr></thead><tbody>${resolutionsRows}</tbody></table></div>`,
				);
	// Headline sections (owner 2026-11-24): which entities match across runs
	// yet land in different groups, and which entities are missing. Derived from
	// persisted per-run memberships; older snapshots show an explicit recompute hint.
	const membership = partitionMembershipModel(report);
	const runLabelAt = (runIndex: number): string =>
		partitionRunLabel(report.runIds[runIndex] ?? "", runs);
	const membershipFallback = `<div class="du-alert du-alert-info">This snapshot was computed before per-run group membership was persisted, so the moved/missing sections cannot be derived. Recompute the stability matrix to populate them.</div>`;
	const movedHtml = !membership
		? membershipFallback
		: membership.moved.length === 0
			? '<p class="kv">Every entity keeps the same group in every run it appears in.</p>'
			: `<div class="matrix-issues-wrap"><table class="du-table du-table-sm matrix-issues-table partition-moved-table"><thead><tr><th>Entity</th><th>Group by run</th></tr></thead><tbody>${membership.moved
					.map(
						(entry) =>
							`<tr><td class="partition-moved-entity">${partitionEntityObjectHtml(entityLink(entry.entityId), entry.fields)}</td><td><div class="partition-group-variants">${entry.variants
								.map(
									(variant) =>
										`<div class="partition-group-variant"><span class="partition-group-name mono">${esc(variant.cluster)}</span><span class="partition-group-runs"><span class="kv">×${variant.runIndexes.length}</span> ${variant.runIndexes
											.map(
												(runIndex) =>
													`<span class="partition-run-chip">${esc(runLabelAt(runIndex))}</span>`,
											)
											.join("")}</span></div>`,
								)
								.join("")}</div></td></tr>`,
					)
					.join("")}</tbody></table></div>`;
	const missingHtml = !membership
		? ""
		: membership.missing.length === 0
			? '<p class="kv">Every entity is present in every run.</p>'
			: `<div class="matrix-issues-wrap"><table class="du-table du-table-sm matrix-issues-table partition-missing-table"><thead><tr><th>Entity</th><th>Present</th><th>Missing from</th></tr></thead><tbody>${membership.missing
					.map(
						(entry) =>
							`<tr><td class="partition-moved-entity">${partitionEntityObjectHtml(entityLink(entry.entityId), entry.fields)}</td><td class="mono num">${entry.presentCount}/${report.runIds.length}</td><td>${entry.absentIndexes
								.map(
									(runIndex) =>
										`<span class="partition-run-chip is-absent">${esc(runLabelAt(runIndex))}</span>`,
								)
								.join("")}</td></tr>`,
					)
					.join("")}</tbody></table></div>`;
	const movedSection = `<div class="matrix-panel-heading"><div><h3>Matched entities in different groups${membership ? ` · ${membership.moved.length}` : ""}</h3><p>Entities that matched across runs but were assigned to a different group (partition cluster value) in some runs — the regrouping behind the ARI score.</p></div></div>${movedHtml}`;
	const missingSection = membership
		? `<div class="matrix-panel-heading"><div><h3>Missing from runs${membership ? ` · ${membership.missing.length}` : ""}</h3><p>Entities absent from at least one run — they have no group there and score as singleton positions.</p></div></div>${missingHtml}`
		: "";
	return `<section class="matrix-tab-panel" role="tabpanel"><div class="matrix-panel-heading"><div><h2>Partition</h2><p>Pairwise adjusted Rand index between completed runs. Labels are local and anonymous — only entity co-membership is compared.</p></div>${partitionStatusBadge(report)}</div><p class="kv">ARI mean ${esc(fmtAri(report.ari.mean))} · min ${esc(fmtAri(report.ari.min))} · max ${esc(fmtAri(report.ari.max))} · F1 mean ${esc(fmtAri(report.f1.mean))} · min ${esc(fmtAri(report.f1.min))} · max ${esc(fmtAri(report.f1.max))} · exact ${report.exactPairs}/${report.pairCount} · degenerate ${report.degeneratePairs} · ${report.runIds.length} runs · universe ${report.universeSize} · <a href="/matrix/${encodeURIComponent(matrixId)}/fields?view=clusters">All entities →</a></p>${movedSection}${missingSection}<div class="matrix-panel-heading"><div><h3>Worst pairs</h3><p>Showing ${worstPairs.length} of ${sortedPairs.length} · Lowest ARI first; every row opens pair detail.</p></div></div><div class="matrix-issues-wrap"><table class="du-table du-table-sm matrix-issues-table"><thead><tr><th>Pair</th><th>ARI</th><th>Shared entities</th><th>State</th><th></th></tr></thead><tbody>${worstRows}</tbody></table></div>${allPairsDisclosure}${resolutionsHtml}${detailsBlock(`Run shapes · ${report.runs.length} runs`, `<div class="matrix-issues-wrap"><table class="du-table du-table-sm"><thead><tr><th>Run</th><th>Items</th><th>Clusters</th><th>State</th></tr></thead><tbody>${runRows}</tbody></table></div>`)}<div class="matrix-panel-heading"><div><h3>Run × run heatmap</h3><p>Diagonal is self; click any pair for the stored detail.</p></div></div><div class="matrix-ari-heatmap-wrap"><table class="matrix-ari-heatmap"><thead><tr><th></th>${report.heatmap.runIds.map((runId) => `<th scope="col" title="${esc(runId)}">${esc(partitionRunLabel(runId, runs))}</th>`).join("")}</tr></thead><tbody>${heatmapRows}</tbody></table></div><p class="matrix-ari-legend">legend: &lt;0 worse than chance · 0–0.2 · 0.2–0.4 · 0.4–0.6 · 0.6–0.8 · 0.8–0.95 · ≥0.95 · hatched = degenerate · solid = self</p></section>`;
}

function partitionEntityChips(
	entities: readonly string[],
	sign: "+" | "−",
): string {
	return entities.length === 0
		? '<span class="kv">—</span>'
		: entities
				.map(
					(entity) =>
						`<span class="matrix-entity-diff-chip is-${sign === "+" ? "added" : "removed"}">${sign}${esc(entity)}</span>`,
				)
				.join(" ");
}

function partitionPairFragmentHtml(
	matrixId: string,
	report: PartitionReport,
	pair: PartitionPairReport,
	runs: Array<Record<string, unknown>>,
): string {
	if (report.status !== "ok") {
		return '<div class="du-alert du-alert-info">No computed pair detail is stored for this partition report.</div>';
	}
	const title = partitionPairTitle(pair, runs);
	const entities = report.entities.filter(
		(entity) =>
			entity.worstPair.aRunId === pair.aRunId &&
			entity.worstPair.bRunId === pair.bRunId,
	);
	const rows = entities
		.map((entity) => {
			const fragmentUrl = `/matrix/${encodeURIComponent(matrixId)}/entity/${encodeURIComponent(entity.entityId)}/fragment`;
			return `<tr><td class="mono"><a href="${esc(fragmentUrl)}" data-drawer-url="${esc(fragmentUrl)}" data-drawer-title="Entity ${esc(entity.entityId)}">${esc(entity.entityId)}</a></td><td class="mono">${entity.worstPair.jaccard.toFixed(3)}</td><td>${partitionEntityChips(entity.worstPair.added, "+")}</td><td>${partitionEntityChips(entity.worstPair.removed, "−")}</td></tr>`;
		})
		.join("");
	const rank =
		[...report.pairs]
			.sort((a, b) => a.ari - b.ari)
			.findIndex(
				(candidate) =>
					candidate.aRunId === pair.aRunId && candidate.bRunId === pair.bRunId,
			) + 1;
	// Direct answer for this pair: which entities sit in different groups
	// (or are absent) between the two runs — from persisted memberships.
	let correspondenceHtml = `<p class="kv">Cluster correspondence (split/merged/reorganized) is not stored in this snapshot; recompute the matrix to derive it.</p>`;
	const memberships = report.memberships;
	if (memberships) {
		const aIndex = report.runIds.indexOf(pair.aRunId);
		const bIndex = report.runIds.indexOf(pair.bRunId);
		const changed = memberships
			.map((entry) => ({
				entityId: entry.entityId,
				...(entry.fields ? { fields: entry.fields } : {}),
				a: aIndex >= 0 ? (entry.clusters[aIndex] ?? null) : null,
				b: bIndex >= 0 ? (entry.clusters[bIndex] ?? null) : null,
			}))
			.filter((entry) => entry.a !== entry.b)
			.sort((left, right) => left.entityId.localeCompare(right.entityId));
		const side = (cluster: string | null): string =>
			cluster === null
				? '<span class="partition-absent">absent</span>'
				: `<span class="mono">${esc(cluster)}</span>`;
		correspondenceHtml =
			changed.length === 0
				? '<p class="kv">Every shared entity keeps the same group in both runs of this pair.</p>'
				: `<h2 class="page-section">Different groups in this pair · ${changed.length}</h2><table class="du-table du-table-sm"><thead><tr><th>Entity</th><th>Group in ${esc(partitionRunLabel(pair.aRunId, runs))}</th><th>Group in ${esc(partitionRunLabel(pair.bRunId, runs))}</th></tr></thead><tbody>${changed
						.map((entry) => {
							const fragmentUrl = `/matrix/${encodeURIComponent(matrixId)}/entity/${encodeURIComponent(entry.entityId)}/fragment`;
							const label = `<a class="mono" href="${esc(fragmentUrl)}" data-drawer-url="${esc(fragmentUrl)}" data-drawer-title="Entity ${esc(entry.entityId)}">${esc(entry.entityId)}</a>`;
							return `<tr><td class="partition-moved-entity">${partitionEntityObjectHtml(label, entry.fields)}</td><td>${side(entry.a)}</td><td>${side(entry.b)}</td></tr>`;
						})
						.join("")}</tbody></table>`;
	}
	return `<h2 class="page-section" data-drawer-heading>Pair ${esc(title)} <span class="mono">${esc(fmtAri(pair.ari))}</span>${pair.degenerate ? ' <span class="du-badge du-badge-sm du-badge-warning">degenerate</span>' : ""}</h2><p class="kv">runs <a href="/runs/${encodeURIComponent(pair.aRunId)}">${esc(short(pair.aRunId))}</a> ↔ <a href="/runs/${encodeURIComponent(pair.bRunId)}">${esc(short(pair.bRunId))}</a> · ${pair.intersectionSize} shared entities · rank ${rank} worst of ${report.pairCount}</p>${correspondenceHtml}<h2 class="page-section">Entities most unstable in this pair</h2>${rows ? `<table class="du-table du-table-sm"><thead><tr><th>Entity</th><th>J</th><th>Added</th><th>Removed</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="du-alert du-alert-info">No entity has this pair as its worst pair; per-cluster movement detail is not stored in the snapshot.</div>'}`;
}

function partitionEntityFragmentHtml(
	matrixId: string,
	report: PartitionReport,
	entity: PartitionEntityReport,
): string {
	if (report.status !== "ok") {
		return '<div class="du-alert du-alert-info">No computed entity detail is stored for this partition report.</div>';
	}
	const pairUrl = `/matrix/${encodeURIComponent(matrixId)}/pair/${encodeURIComponent(entity.worstPair.aRunId)}/${encodeURIComponent(entity.worstPair.bRunId)}/fragment`;
	// Per-run group of this entity (owner 2026-11-24): the direct answer to
	// "which group does it sit in, in each run" — absent runs are explicit.
	const membership = report.memberships?.find(
		(entry) => entry.entityId === entity.entityId,
	);
	const membershipHtml = membership
		? `<h2 class="page-section">Group by run</h2><div class="partition-group-variants">${report.runIds
				.map((runId, runIndex) => {
					const cluster = membership.clusters[runIndex] ?? null;
					return `<div class="partition-group-variant"><span class="partition-run-chip">${esc(short(runId))}</span>${cluster === null ? '<span class="partition-absent">absent</span>' : `<span class="partition-group-name mono">${esc(cluster)}</span>`}</div>`;
				})
				.join("")}</div>`
		: "";
	const fieldsHtml = entity.fields
		? `<div class="partition-entity-fields partition-entity-fields-standalone"><span class="run-golden-value-parts">${itemFieldPartsHtml(entity.fields)}</span></div>`
		: "";
	return `<h2 class="page-section" data-drawer-heading>Entity <span class="mono">${esc(entity.entityId)}</span></h2>${fieldsHtml}<p class="kv">mean J ${entity.meanJaccard.toFixed(3)} · min J ${entity.minJaccard.toFixed(3)} · neighborhood ${entity.exactNeighborhoodAllRuns ? "exact across runs" : "not exact across runs"}</p>${membershipHtml}<p>Worst pair: <a href="${esc(pairUrl)}" data-drawer-url="${esc(pairUrl)}" data-drawer-title="Pair detail">${esc(short(entity.worstPair.aRunId))} ↔ ${esc(short(entity.worstPair.bRunId))}</a> · J ${entity.worstPair.jaccard.toFixed(3)}</p><h2 class="page-section">Worst-pair neighborhood diff</h2><p><span class="kv">Added:</span> ${partitionEntityChips(entity.worstPair.added, "+")}</p><p><span class="kv">Removed:</span> ${partitionEntityChips(entity.worstPair.removed, "−")}</p><p><a href="/matrix/${encodeURIComponent(matrixId)}/fields?view=values&q=${encodeURIComponent(entity.entityId)}">Open in Raw values →</a></p>`;
}

function renderMatrixRunCharts(
	runs: Array<Record<string, unknown>>,
	data: ColumnData,
): string {
	const labels = runs.map((run, index) => matrixRepLabel(run, index));
	const headlines = runs.map((run) =>
		headlineForRunMetrics(
			data.metrics.get(String(run.run_id)),
			data.contractMetrics?.get(String(run.probe_hash ?? "")),
		),
	);
	const metricLabel =
		headlines.find((entry) => entry.value !== undefined)?.label ??
		headlines[0]?.label ??
		"metric";
	const chartTitle = `${metricLabel.charAt(0).toUpperCase()}${metricLabel.slice(1)}`;
	const primaryValues = headlines.map((entry) => entry.value);
	const knownPrimaryValues = primaryValues.filter(
		(value): value is number => value !== undefined,
	);
	let primarySvg = `<div class="du-alert du-alert-info">No ${esc(metricLabel)} metrics recorded.</div>`;
	if (knownPrimaryValues.length > 0) {
		const width = 640;
		const height = 154;
		const left = 42;
		const right = 620;
		const top = 22;
		const bottom = 108;
		const rawMin = Math.min(...knownPrimaryValues);
		const rawMax = Math.max(...knownPrimaryValues);
		const padding =
			rawMax === rawMin ? 1 : Math.max(1, (rawMax - rawMin) * 0.12);
		const min = Math.max(0, rawMin - padding);
		const max = rawMax + padding;
		const range = max - min || 1;
		const x = (index: number) =>
			left + ((right - left) * index) / Math.max(1, runs.length - 1);
		const y = (value: number) =>
			bottom - ((value - min) / range) * (bottom - top);
		const points = primaryValues
			.map((value, index) =>
				value === undefined
					? undefined
					: { value, index, x: x(index), y: y(value) },
			)
			.filter(
				(
					point,
				): point is { value: number; index: number; x: number; y: number } =>
					point !== undefined,
			);
		const line = points.map((point) => `${point.x},${point.y}`).join(" ");
		const dots = points
			.map((point) => {
				const run = runs[point.index];
				const id = String(run?.run_id ?? "");
				const label = `${labels[point.index]} · ${fmtNumber(point.value)} ${metricLabel}`;
				return `<a href="/runs/${encodeURIComponent(id)}" aria-label="${esc(label)}"><circle class="matrix-chart-point" cx="${point.x}" cy="${point.y}" r="4"><title>${esc(label)}</title></circle><text class="matrix-chart-value" x="${point.x}" y="${point.y - 9}" text-anchor="middle">${esc(fmtNumber(point.value))}</text></a>`;
			})
			.join("");
		const xLabels = labels
			.map(
				(label, index) =>
					`<text class="matrix-chart-axis-label" x="${x(index)}" y="130" text-anchor="middle">${esc(label.replace("rep ", ""))}</text>`,
			)
			.join("");
		primarySvg = `<svg class="matrix-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(chartTitle)} by repetition"><line class="matrix-chart-axis" x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}"></line><text class="matrix-chart-axis-label" x="4" y="${y(rawMax) + 3}">${esc(fmtNumber(rawMax))}</text><text class="matrix-chart-axis-label" x="4" y="${y(rawMin) + 3}">${esc(fmtNumber(rawMin))}</text><polyline class="matrix-chart-line" points="${line}"></polyline>${dots}${xLabels}<text class="matrix-chart-axis-title" x="${left}" y="149">repetition</text></svg>`;
	}

	const durationValues = runs.map((run) => {
		if (!run.started_at || !run.finished_at) return undefined;
		const value =
			(new Date(String(run.finished_at)).getTime() -
				new Date(String(run.started_at)).getTime()) /
			1000;
		return Number.isFinite(value) && value >= 0 ? value : undefined;
	});
	const knownDurations = durationValues.filter(
		(value): value is number => value !== undefined,
	);
	let durationSvg =
		'<div class="du-alert du-alert-info">No duration data recorded.</div>';
	if (knownDurations.length > 0) {
		const width = 420;
		const height = 154;
		const left = 34;
		const right = 404;
		const top = 22;
		const bottom = 108;
		const max = Math.max(...knownDurations, 1);
		const average =
			knownDurations.reduce((sum, value) => sum + value, 0) /
			knownDurations.length;
		const slot = (right - left) / runs.length;
		const bars = durationValues
			.map((value, index) => {
				if (value === undefined) return "";
				const barHeight = Math.max(8, ((bottom - top) * value) / max);
				const x = left + slot * index + slot * 0.2;
				const y = bottom - barHeight;
				const outlier =
					knownDurations.length > 1 && value === max && value > average * 1.5;
				const label = `${labels[index]} · ${value.toFixed(1)}s${outlier ? " · duration outlier" : ""}`;
				return `<a href="/runs/${encodeURIComponent(String(runs[index]?.run_id ?? ""))}" aria-label="${esc(label)}"><rect class="matrix-duration-track" x="${x}" y="${top}" width="${slot * 0.6}" height="${bottom - top}" rx="3"></rect><rect class="matrix-duration-bar${outlier ? " is-warning" : ""}" x="${x}" y="${y}" width="${slot * 0.6}" height="${barHeight}" rx="3"><title>${esc(label)}</title></rect><text class="matrix-chart-value" x="${x + slot * 0.3}" y="${Math.max(12, y - 6)}" text-anchor="middle">${Math.round(value)}s</text></a>`;
			})
			.join("");
		const xLabels = labels
			.map(
				(label, index) =>
					`<text class="matrix-chart-axis-label" x="${left + slot * index + slot * 0.5}" y="130" text-anchor="middle">${esc(label.replace("rep ", ""))}</text>`,
			)
			.join("");
		durationSvg = `<svg class="matrix-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Run duration by repetition"><line class="matrix-chart-axis" x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}"></line><text class="matrix-chart-axis-label" x="2" y="${top + 3}">${Math.round(max)}s</text><text class="matrix-chart-axis-label" x="2" y="${bottom + 3}">0s</text>${bars}${xLabels}<text class="matrix-chart-axis-title" x="${left}" y="149">repetition</text></svg>`;
	}
	const costValues = runs.map((run) => data.costs.get(String(run.run_id)));
	const knownCosts = costValues.filter(
		(value): value is number => value !== undefined && value > 0,
	);
	let costSvg =
		'<div class="du-alert du-alert-info">No cost data recorded.</div>';
	let costTotal = "";
	if (knownCosts.length > 0) {
		const width = 420;
		const height = 154;
		const left = 44;
		const right = 404;
		const top = 22;
		const bottom = 108;
		const max = Math.max(...knownCosts);
		const total = knownCosts.reduce((sum, value) => sum + value, 0);
		costTotal = `<span class="kv">${esc(fmtCost(total))} total</span>`;
		const average = total / knownCosts.length;
		const slot = (right - left) / runs.length;
		const bars = costValues
			.map((value, index) => {
				if (value === undefined || value <= 0) return "";
				const barHeight = Math.max(8, ((bottom - top) * value) / max);
				const x = left + slot * index + slot * 0.2;
				const y = bottom - barHeight;
				const outlier =
					knownCosts.length > 1 && value === max && value > average * 1.5;
				const label = `${labels[index]} · ${fmtCost(value)}${outlier ? " · cost outlier" : ""}`;
				// Money labels are ~48 units wide; below that slot width they
				// overlap, so values live in the bar tooltip and the card total.
				const valueLabel =
					slot >= 48
						? `<text class="matrix-chart-value" x="${x + slot * 0.3}" y="${Math.max(12, y - 6)}" text-anchor="middle">${esc(fmtCost(value))}</text>`
						: "";
				return `<a href="/runs/${encodeURIComponent(String(runs[index]?.run_id ?? ""))}" aria-label="${esc(label)}"><rect class="matrix-duration-track" x="${x}" y="${top}" width="${slot * 0.6}" height="${bottom - top}" rx="3"></rect><rect class="matrix-duration-bar${outlier ? " is-warning" : ""}" x="${x}" y="${y}" width="${slot * 0.6}" height="${barHeight}" rx="3"><title>${esc(label)}</title></rect>${valueLabel}</a>`;
			})
			.join("");
		const xLabels = labels
			.map(
				(label, index) =>
					`<text class="matrix-chart-axis-label" x="${left + slot * index + slot * 0.5}" y="130" text-anchor="middle">${esc(label.replace("rep ", ""))}</text>`,
			)
			.join("");
		costSvg = `<svg class="matrix-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Run cost by repetition"><line class="matrix-chart-axis" x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}"></line><text class="matrix-chart-axis-label" x="2" y="${top + 3}">${esc(fmtCost(max))}</text><text class="matrix-chart-axis-label" x="2" y="${bottom + 3}">$0</text>${bars}${xLabels}<text class="matrix-chart-axis-title" x="${left}" y="149">repetition</text></svg>`;
	}
	return `<div class="matrix-chart-grid"><section class="matrix-chart-card"><h3>${esc(chartTitle)} by run</h3>${primarySvg}</section><section class="matrix-chart-card"><h3>Duration by run</h3>${durationSvg}</section><section class="matrix-chart-card"><h3>Cost by run ${costTotal}</h3>${costSvg}</section></div>`;
}

const REPORT_STATE_PRESENTATION: Record<
	(typeof STABILITY_REPORT_STATES)[number],
	{
		label: string;
		tone: "success" | "warning" | "neutral";
		explanation: string;
	}
> = {
	fresh: {
		label: "Fresh",
		tone: "success",
		explanation:
			"Saved report. Stored metrics match the current probe comparison rules, run artifacts, embedding model and golden version. Loading this page makes no embedding calls.",
	},
	stale: {
		label: "Stale",
		tone: "warning",
		explanation:
			"The saved report is shown, but the probe rules, runs, embedding model or golden version changed. Recompute to update the stored metrics.",
	},
	not_computed: {
		label: "Not computed",
		tone: "neutral",
		explanation:
			"No saved report is stored yet. Recompute explicitly; opening a page never starts embedding work.",
	},
};

/** Persisted-report state badge + optional explicit recompute action — the
 * shared mechanics of matrix and run-golden reports (owner 2026-11-24). The
 * recompute is deterministic (no LLM run), so no owner confirmation. */
function reportStateInner(options: {
	state: string;
	computedAt?: string;
	/** POST target of the explicit recompute action; omitted → badge only. */
	recomputeUrl?: string;
	/** Hidden form fields posted alongside the recompute action. */
	recomputeFields?: Record<string, string>;
}): string {
	const presentation = isOneOf(STABILITY_REPORT_STATES, options.state)
		? REPORT_STATE_PRESENTATION[options.state]
		: {
				label: options.state,
				tone: "neutral" as const,
				explanation: "Unknown stored report state.",
			};
	const tooltip = `${presentation.explanation}${options.computedAt ? ` Computed ${fmtDateTime(options.computedAt)}.` : ""}`;
	const badgeTone =
		presentation.tone === "success"
			? "du-badge-success du-badge-outline"
			: `du-badge-${presentation.tone}`;
	const badge = `<span class="du-tooltip du-tooltip-bottom" data-tip="${esc(tooltip)}" aria-label="${esc(tooltip)}" tabindex="0"><span class="du-badge du-badge-sm ${badgeTone}">${esc(presentation.label)}</span></span>`;
	const timestamp = options.computedAt
		? `<span class="kv">computed <time datetime="${esc(options.computedAt)}">${esc(fmtDateTime(options.computedAt))}</time></span>`
		: "";
	const action =
		options.recomputeUrl && options.state !== "fresh"
			? `<form method="post" action="${esc(options.recomputeUrl)}">${Object.entries(
					options.recomputeFields ?? {},
				)
					.map(
						([key, value]) =>
							`<input type="hidden" name="${esc(key)}" value="${esc(value)}">`,
					)
					.join(
						"",
					)}<button class="du-btn du-btn-xs du-btn-ghost matrix-report-recompute" type="submit">Recompute</button></form>`
			: "";
	return `${badge}${timestamp ? ` · ${timestamp}` : ""}${action ? ` · ${action}` : ""}`;
}

/** Standalone state strip (run golden tab): badge [+ timestamp + recompute]. */
function reportStateHtml(options: {
	state: string;
	computedAt?: string;
	recomputeUrl?: string;
	recomputeFields?: Record<string, string>;
}): string {
	return `<div class="matrix-report-state">${reportStateInner(options)}</div>`;
}

function matrixReportStateHtml(
	matrixId: string,
	state: string,
	computedAt?: string,
): string {
	return `<div class="matrix-report-state"> · ${reportStateInner({
		state,
		computedAt,
		recomputeUrl: `/matrix/${encodeURIComponent(matrixId)}/recompute`,
	})}</div>`;
}

function matrixHeaderActions(
	runs: Array<Record<string, unknown>>,
	actions: UiRunController | undefined,
	back: string,
): string {
	if (!actions) return "";
	const running = runs.filter(
		(run) => runPresentation(String(run.status)).live,
	);
	const failed = runs.filter((run) => String(run.status) === "error");
	const parts: string[] = [];
	if (running.length > 0) {
		const controllable = running.every((run) => {
			const control = actions.view(run);
			return control.ownership === "ui" && control.alive;
		});
		const tip = controllable
			? `Stop every UI-owned running process in this matrix (${running.length} runs)`
			: "Stop all is unavailable: at least one running run is external or has no live UI-owned process";
		parts.push(
			`<form method="post" action="/ui-actions/stop"><input type="hidden" name="runId" value="${esc(running[0].run_id)}"><input type="hidden" name="matrix" value="true"><input type="hidden" name="back" value="${esc(back)}"><span class="du-tooltip du-tooltip-bottom" data-tip="${esc(tip)}" tabindex="0"><button type="submit" class="du-btn du-btn-sm du-btn-outline"${controllable ? "" : " disabled"}>■ Stop all running</button></span></form>`,
		);
	}
	if (failed.length > 0) {
		const tip = `Resume all ${failed.length} error runs in this matrix`;
		parts.push(
			`<form method="post" action="/ui-actions/resume"><input type="hidden" name="runId" value="${esc(failed[0].run_id)}"><input type="hidden" name="matrix" value="true"><input type="hidden" name="back" value="${esc(back)}"><span class="du-tooltip du-tooltip-bottom" data-tip="${esc(tip)}" tabindex="0"><button type="submit" class="du-btn du-btn-sm du-btn-outline">↻ Resume failed</button></span></form>`,
		);
	}
	return parts.length > 0
		? `<div class="matrix-header-actions">${parts.join("")}</div>`
		: "";
}

async function matrixPage(
	client: Client,
	matrixId: string,
	chrome: {
		prefs: Prefs;
		selfUrl: string;
		tab?: "issues" | "runs" | "fields" | "partition" | "workflow";
		issue?: "all" | IssueKind;
		sort?: "presence" | "score" | "name";
		all?: boolean;
	},
	probes?: Map<string, { definition: import("./runtime").ProbeDefinition }>,
	config?: AqvenConfig,
	actions?: UiRunController,
): Promise<string> {
	const runs = await client.execute({
		sql: `${RUN_SELECT} WHERE r.matrix_id = ? ORDER BY r.started_at`,
		args: [matrixId],
	});
	if (runs.rows.length === 0) {
		return page(
			"matrix",
			`<h1>Matrix ${esc(matrixId)}</h1><p class="kv">No runs.</p>`,
			false,
			chrome,
		);
	}
	const headerActions = matrixHeaderActions(runs.rows, actions, chrome.selfUrl);
	const reportState = await readStabilityReport(matrixId, {
		client,
		probes,
		config,
	});
	if (reportState.state === "not_computed") {
		return page(
			`matrix ${matrixId}`,
			`<div class="matrix-page"><header class="matrix-header"><div class="matrix-header-main"><h1>Stability run</h1><div class="matrix-id"><span class="mono">${esc(matrixId)}</span>${matrixReportStateHtml(matrixId, reportState.state)}</div></div><div class="matrix-header-meta"><strong>${runs.rows.length} runs</strong>${headerActions}<a href="/probes/${encodeURIComponent(String(runs.rows[0]?.probe_id ?? ""))}">Open probe →</a></div></header><div class="du-alert du-alert-info matrix-verdict"><div><strong>Stability metrics have not been computed.</strong><p>Run the recompute action once, or use <span class="mono">aqven stability recompute ${esc(matrixId)}</span>. Page loads only read the persistent store.</p></div></div></div>`,
			runs.rows.some((run) => runPresentation(String(run.status)).live),
			chrome,
		);
	}
	const storedReport = reportState.stored;
	const snapshot = storedReport.payload;
	const reportStateHtml = matrixReportStateHtml(
		matrixId,
		reportState.state,
		storedReport.computedAt,
	);
	const runIds = runs.rows.map((row) => String(row.run_id));
	const placeholders = runIds.map(() => "?").join(",");
	const [checkRows, usageRows, retryRows] = await Promise.all([
		client.execute({
			sql: `SELECT run_id, name, status FROM checks WHERE run_id IN (${placeholders})`,
			args: runIds,
		}),
		client.execute({
			sql: `SELECT run_id, usage_json FROM attempts WHERE run_id IN (${placeholders})`,
			args: runIds,
		}),
		client.execute({
			sql: `SELECT run_id, COUNT(*) AS n FROM run_events WHERE type = 'llm_retry' AND run_id IN (${placeholders}) GROUP BY run_id`,
			args: runIds,
		}),
	]);
	const costByRun = new Map<string, number>();
	for (const row of usageRows.rows) {
		const cost = costOfUsage(row.usage_json);
		if (cost) {
			costByRun.set(
				String(row.run_id),
				(costByRun.get(String(row.run_id)) ?? 0) + cost.total,
			);
		}
	}
	const retriesByRun = new Map(
		retryRows.rows.map((row) => [String(row.run_id), Number(row.n)]),
	);
	// Columns for the iterations table (same mechanics as the probe page).
	const [metricRowsM, noteRowsM, stepRowsM, contractMetricsM] =
		await Promise.all([
			client.execute({
				sql: `SELECT run_id, name, value_json FROM metrics WHERE run_id IN (${placeholders}) ORDER BY rowid`,
				args: runIds,
			}),
			client.execute({
				sql: `SELECT run_id, text, created_at FROM run_notes WHERE run_id IN (${placeholders}) ORDER BY created_at`,
				args: runIds,
			}),
			client.execute({
				sql: `SELECT run_id, step_id, status, input_json, output_json FROM steps WHERE run_id IN (${placeholders})`,
				args: runIds,
			}),
			loadContractMetricsMap(client, runs.rows),
		]);
	const columnData: ColumnData = {
		metrics: new Map(),
		checks: new Map(),
		notes: new Map(),
		steps: new Map(),
		costs: new Map(),
		contractMetrics: contractMetricsM,
	};
	for (const row of metricRowsM.rows) {
		const map = columnData.metrics.get(String(row.run_id)) ?? new Map();
		map.set(String(row.name), tryParse(row.value_json));
		columnData.metrics.set(String(row.run_id), map);
	}
	for (const row of checkRows.rows) {
		const map = columnData.checks.get(String(row.run_id)) ?? new Map();
		map.set(String(row.name), String(row.status));
		columnData.checks.set(String(row.run_id), map);
	}
	for (const row of noteRowsM.rows) {
		columnData.notes.set(String(row.run_id), String(row.text));
	}
	for (const row of stepRowsM.rows) {
		const map = columnData.steps.get(String(row.run_id)) ?? new Map();
		map.set(String(row.step_id), {
			status: String(row.status),
			input: tryParse(row.input_json),
			output: tryParse(row.output_json),
		});
		columnData.steps.set(String(row.run_id), map);
	}
	for (const row of usageRows.rows) {
		const cost = costOfUsage(row.usage_json);
		if (cost) {
			columnData.costs.set(
				String(row.run_id),
				(columnData.costs.get(String(row.run_id)) ?? 0) + cost.total,
			);
		}
	}

	const probeId = String(runs.rows[0]?.probe_id ?? "");
	// Composite ("features") field declarations from the probe spec — the
	// stored snapshot persists only the "features" kind, the per-feature rules
	// resolve from the declaration itself (no literals).
	const matrixCompareRules = (() => {
		const spec = probes?.get(probeId)?.definition.stability;
		return spec ? resolveCompareRules(spec) : undefined;
	})();
	const itemsByRun = new Map<string, StabilityItem[]>(
		Object.entries(snapshot.itemsByRun),
	);
	const goldenItems = snapshot.goldenItems;
	const allRunItems = [...itemsByRun.values()].flat();
	const groupItemIds = new Set(allRunItems.map((item) => item.id));
	const displayRuns = [...runs.rows].reverse();
	const previousRuns = new Map<string, Record<string, unknown>>();
	for (const [index, run] of displayRuns.entries()) {
		const previous = displayRuns[index + 1];
		if (previous) previousRuns.set(String(run.run_id), previous);
	}
	const activeTab = chrome.tab ?? "issues";
	const activeIssue = chrome.issue ?? "all";
	const activeSort = chrome.sort ?? "presence";
	const matrixHref = (
		over: {
			tab?: "issues" | "runs" | "fields" | "partition" | "workflow";
			issue?: "all" | IssueKind;
			sort?: "presence" | "score" | "name";
			all?: boolean;
		} = {},
	): string => {
		const next = {
			tab: activeTab,
			issue: activeIssue,
			sort: activeSort,
			all: chrome.all === true,
			...over,
		};
		const params = new URLSearchParams();
		if (next.tab !== "issues") params.set("tab", next.tab);
		if (next.issue !== "all") params.set("issue", next.issue);
		if (next.sort !== "presence") params.set("sort", next.sort);
		if (next.all) params.set("all", "1");
		const query = params.toString();
		return `/matrix/${encodeURIComponent(matrixId)}${query ? `?${query}` : ""}`;
	};
	const statusCounts = new Map<string, number>();
	for (const run of runs.rows) {
		const status = String(run.status);
		statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
	}
	const doneCount = runs.rows.filter(
		(run) => runPresentation(String(run.status)).tone === "success",
	).length;
	const statusSummary =
		doneCount === runs.rows.length
			? "all done"
			: [...statusCounts.entries()]
					.map(([status, count]) => `${count} ${status}`)
					.join(" · ");
	const durations = runs.rows
		.map((row) =>
			row.finished_at
				? (new Date(String(row.finished_at)).getTime() -
						new Date(String(row.started_at)).getTime()) /
					1000
				: undefined,
		)
		.filter((d): d is number => d !== undefined);
	const totalCost = [...costByRun.values()].reduce((a, b) => a + b, 0);
	const totalRetries = [...retriesByRun.values()].reduce((a, b) => a + b, 0);
	const datasetRefs = [
		...new Set(
			runs.rows
				.map((run) => String(run.dataset_ref ?? ""))
				.filter((ref) => ref.length > 0),
		),
	];
	const modelRefs = [
		...new Set(
			runs.rows
				.map((run) => String(run.model_requested ?? ""))
				.filter((ref) => ref.length > 0),
		),
	];

	const report = snapshot.report;
	const partitionReport = report.partitionReport;
	const goldenReport = snapshot.goldenReport;
	const runsById = new Map(runs.rows.map((run) => [String(run.run_id), run]));
	const enrichedIssues = snapshot.itemAnalysis
		.filter((item) =>
			item.kind === "blind"
				? (goldenReport?.flaky.some((golden) => golden.id === item.id) ?? false)
				: item.present > 0 && item.present < item.runs,
		)
		.map((item) => ({
			...item,
			cells: item.cells.map((cell) => {
				const run = runsById.get(cell.runId);
				if (!run)
					throw new RuntimeValidationError(
						`Stored report references missing run ${cell.runId}`,
					);
				return {
					...cell,
					run,
					rep: matrixRepLabel(run, runs.rows.indexOf(run)),
				};
			}),
		}));
	const filteredIssues = enrichedIssues
		.filter((issue) => activeIssue === "all" || issue.kind === activeIssue)
		.sort((a, b) => {
			if (activeSort === "name") return a.text.localeCompare(b.text);
			if (activeSort === "score") {
				return (
					(a.nearestScore ?? Number.POSITIVE_INFINITY) -
						(b.nearestScore ?? Number.POSITIVE_INFINITY) ||
					a.present - b.present ||
					a.text.localeCompare(b.text)
				);
			}
			return (
				a.present - b.present ||
				(a.nearestScore ?? Number.POSITIVE_INFINITY) -
					(b.nearestScore ?? Number.POSITIVE_INFINITY) ||
				a.text.localeCompare(b.text)
			);
		});
	const visibleIssues = chrome.all
		? filteredIssues
		: filteredIssues.slice(0, 10);
	const issueFilterButton = (value: "all" | IssueKind, label: string): string =>
		`<a href="${esc(matrixHref({ tab: "issues", issue: value }))}" class="du-btn du-btn-xs du-join-item${activeIssue === value ? " du-btn-active" : ""}" aria-pressed="${activeIssue === value}">${esc(label)}</a>`;
	const issueSortButton = (
		value: "presence" | "score" | "name",
		label: string,
	): string =>
		`<a href="${esc(matrixHref({ tab: "issues", sort: value }))}" class="du-btn du-btn-xs du-join-item${activeSort === value ? " du-btn-active" : ""}" aria-pressed="${activeSort === value}">${esc(label)}</a>`;
	const issueRows = visibleIssues
		.map((issue) => {
			const fragmentUrl = `/matrix/${encodeURIComponent(matrixId)}/item/${encodeURIComponent(issue.id)}/fragment`;
			const presenceCells = issue.cells
				.map((cell) => {
					const runId = String(cell.run.run_id);
					const tooltip = `${cell.rep} · ${fmtDateTime(cell.run.started_at)} · ${cell.state} · run ${runId}`;
					const errorClass =
						runPresentation(String(cell.run.status)).tone === "error"
							? " presence-error"
							: "";
					return `<a class="matrix-presence-cell presence-${cell.state}${errorClass}" href="/runs/${encodeURIComponent(runId)}" title="${esc(tooltip)}" aria-label="${esc(tooltip)}"></a>`;
				})
				.join("");
			const typeLabel = issue.kind === "blind" ? "blind spot" : "flaky";
			const typeExplanation =
				issue.kind === "blind"
					? "A reference (golden) item missing from at least one run."
					: "An item found in some runs only; presence is below 100%.";
			const problemField = issue.problemField
				? matrixTerm(
						matrixFieldLabel(issue.problemField),
						`Field ${issue.problemField} has the lowest similarity in the nearest mismatch.`,
					)
				: '<span class="du-badge du-badge-sm du-badge-neutral">unknown</span>';
			const presenceLabel = matrixTerm(
				`${issue.present} of ${issue.runs}`,
				`${issue.present} of ${issue.runs} completed runs produced this item. Each cell below is one run.`,
			);
			return `<tr><td class="matrix-issue-item"><a href="${esc(fragmentUrl)}" data-drawer-url="${esc(fragmentUrl)}" data-drawer-title="Item: ${esc(issue.text)}" title="${esc(issue.text)}">${esc(issue.text.slice(0, 100))}</a></td><td><span class="du-tooltip du-tooltip-bottom" data-tip="${esc(typeExplanation)}" tabindex="0"><span class="du-badge du-badge-sm ${issue.kind === "blind" ? "du-badge-warning" : "du-badge-info"}">${typeLabel}</span></span></td><td><div class="matrix-presence"><span class="mono">${presenceLabel}</span><div class="matrix-presence-strip" aria-label="Presence by run">${presenceCells}</div></div></td><td>${problemField}</td><td>${issue.nearestScore === undefined ? '<span class="kv">—</span>' : matrixScoreBar(issue.nearestScore, issue.threshold)}</td></tr>`;
		})
		.join("\n");
	const activeSortLabel = {
		presence: "Lowest presence first",
		score: "Lowest nearest score first",
		name: "Name A–Z",
	}[activeSort];
	const issuesPanelHtml = `<section class="matrix-tab-panel" role="tabpanel" id="issues"><div class="matrix-panel-heading"><div><h2>Issues</h2><p>${filteredIssues.length} issues in this filter · ${goldenReport?.flaky.length ?? 0} reference items missing in some runs · ${report.flakyCount} items not found in every run</p></div><span class="kv">${activeSortLabel}</span></div><div class="matrix-issue-toolbar"><div><span>Filter</span><span class="du-join">${issueFilterButton("all", "All")}${issueFilterButton("blind", "Blind spots")}${issueFilterButton("flaky", "Flaky")}</span></div><div><span>Sort</span><span class="du-join">${issueSortButton("presence", "Lowest presence")}${issueSortButton("score", "Lowest score")}${issueSortButton("name", "Name")}</span></div><a class="du-btn du-btn-xs du-btn-outline" href="${esc(matrixHref({ tab: "issues", all: !chrome.all }))}">${chrome.all ? "Show first 10" : `Show all (${filteredIssues.length})`}</a></div>${issueRows ? `<div class="matrix-issues-wrap"><table class="du-table du-table-sm matrix-issues-table"><thead><tr><th>Item</th><th>Issue type</th><th>${matrixTerm("Runs containing item", "How many completed runs produced this item; all runs means fully repeatable.")}</th><th>${matrixTerm("Likely mismatch", "The field with the lowest score when this item is compared with its nearest candidate.")}</th><th>${matrixTerm("Closest candidate", "How similar the closest candidate is in a run where this item is missing; 100% means identical.")}</th></tr></thead><tbody>${issueRows}</tbody></table></div>` : '<div class="du-alert du-alert-info">No issues match this filter.</div>'}</section>`;

	const rawIdentity = probes?.get(storedReport.probeId)?.definition.stability
		?.identity;
	const matrixIdentityField =
		typeof rawIdentity === "string" ? rawIdentity : undefined;
	const embeddingModel = snapshot.display.embeddingModel;
	const allItemsByRunHtml = displayRuns
		.map((run, index) => {
			const items = itemsByRun.get(String(run.run_id)) ?? [];
			const olderRun = displayRuns[index + 1];
			const olderItems = olderRun
				? itemsByRun.get(String(olderRun.run_id))
				: undefined;
			const olderIds = olderItems
				? new Set(olderItems.map((item) => item.id))
				: undefined;
			return detailsBlock(
				`${matrixRepLabel(run, displayRuns.length - index - 1)} · ${items.length} items`,
				renderStabilityItems(
					items,
					olderIds,
					groupItemIds.size,
					matrixIdentityField,
				),
			);
		})
		.join("\n");
	const fieldStability = [...(report.fieldStability ?? [])].sort(
		(a, b) => a.mean - b.mean,
	);
	const weakest = fieldStability[0];
	const strongest = fieldStability.at(-1);
	const fieldsPanelHtml = `<section class="matrix-tab-panel" role="tabpanel"><div class="matrix-panel-heading"><div><h2>Fields</h2><p>Mean similarity of the best matching pairs; the marker is the field's matching threshold. P is the per-field presence rate.</p></div></div><div class="matrix-fields">${
		fieldStability.length > 0
			? fieldStability
					.map((field) => {
						const anchor = `matrix-field-${field.field.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
						const presence = report.fieldPresence?.find(
							(entry) => entry.field === field.field,
						);
						const isWeakest = weakest?.field === field.field;
						const fieldThreshold =
							presence?.threshold ??
							snapshot.display.fieldThresholds[field.field] ??
							1;
						const { kind: fieldKind } = matrixFieldKindThreshold(
							presence?.type ?? field.type,
							fieldThreshold,
						);
						const fieldPlainRule = matrixRuleDisplay(
							matrixCompareRules?.[field.field] ?? field.type,
							fieldKind,
							fieldThreshold,
							snapshot.display.fieldRules[field.field],
						);
						const technicalRule =
							snapshot.display.fieldDescriptions[field.field] ??
							String(field.type ?? "unknown");
						const presenceLabel = presence
							? matrixTerm(
									`${matrixPresencePercent(presence.rate)} of checks`,
									matrixFieldPresenceExplanation(presence),
								)
							: '<span class="kv">no checks</span>';
						return `<article class="matrix-field${isWeakest ? " is-weakest" : ""}" id="${esc(anchor)}"><div class="matrix-field-head"><div><h3>${matrixTerm(matrixFieldLabel(field.field), `Field ${field.field}: on average, two runs produce values that agree ${matrixPercent(field.mean)}; 100% means always identical.`)}${isWeakest ? '<span class="du-badge du-badge-sm du-badge-warning">weakest field</span>' : ""}</h3></div><span class="matrix-field-presence${isWeakest ? " is-weakest" : ""}">${presenceLabel}</span></div><div class="matrix-field-bar-label">${matrixTerm(`${field.mean.toFixed(3)} average agreement`, `On average, two runs produce ${field.field} values that agree ${matrixPercent(field.mean)}; 100% means always identical.`)}</div>${matrixMeter(field.mean, isWeakest ? "warning" : "info", `${field.field}: mean similarity ${matrixPercent(field.mean)}; matching threshold ${fieldThreshold}`, fieldThreshold)}<p class="matrix-field-rule">${matrixTerm(fieldPlainRule, `Field rule: ${technicalRule}`)}</p>${detailsBlock(`All items by run · ${runs.rows.length} runs`, `<div class="matrix-field-runs">${allItemsByRunHtml}</div>`)}</article>`;
					})
					.join("\n")
			: '<div class="du-alert du-alert-info">No declarative comparison fields configured.</div>'
	}</div></section>`;

	const verdict = stabilityVerdict({
		passAtM: report.passAtM,
		done: report.infra.done,
		error: report.infra.error,
		weakestField: weakest,
		hasGolden: goldenItems.length > 0,
	});
	const fieldAnchor = weakest
		? `#matrix-field-${weakest.field.replace(/[^a-zA-Z0-9_-]/g, "_")}`
		: "";
	const verdictTitle =
		verdict.level === "not assessed"
			? "Stability not assessed"
			: `${verdict.level.charAt(0).toUpperCase()}${verdict.level.slice(1)} stability`;
	const flakySentence = matrixTerm(
		`${report.flakyCount} of ${report.itemsTotal} items appear in some runs only`,
		"An item is flaky when it is found in some completed runs, but not all of them (presence below 100%).",
	);
	const weakestSentence = weakest
		? matrixTerm(
				`Weakest field: ${weakest.field} (matches ${Math.round(weakest.mean * 100)}% of the time)`,
				`Field stability: average pairwise similarity of the ${weakest.field} value between runs. 100% means the field is always identical; lower values mean more variance.`,
			)
		: "";
	const weakestPresence = weakest
		? report.fieldPresence?.find((entry) => entry.field === weakest.field)
		: undefined;
	const weakestPresenceSentence =
		weakest && weakestPresence
			? matrixTerm(
					`${weakest.field} matches in ${weakestPresence.rate < 1 ? "only " : ""}${matrixPresencePercent(weakestPresence.rate)} of item × run checks`,
					matrixFieldPresenceExplanation(weakestPresence),
				)
			: "";
	const goldenSentence = goldenReport
		? matrixTerm(
				`Golden repeatability: ${Math.round(goldenReport.allRunsRate * 100)}% of reference items found in every run`,
				"Share of reference (golden) items found in EVERY run. 100% means full repeatability against the reference set.",
			)
		: "";
	const verdictSentence =
		verdict.level === "not assessed"
			? `<strong>${esc(verdictTitle)}:</strong> ${esc(verdict.reason)}.`
			: `<strong>${esc(verdictTitle)}:</strong> ${flakySentence}.${weakestSentence ? ` ${weakestSentence}${weakestPresenceSentence ? ` (${weakestPresenceSentence})` : ""}.` : ""}${goldenSentence ? ` ${goldenSentence}.` : ""}`;
	const verdictIcon =
		verdict.cls === "success" ? "✓" : verdict.cls === "error" ? "!" : "⚠";
	const verdictHtml = `<div class="du-alert du-alert-${verdict.cls} matrix-verdict" role="alert"><span class="matrix-verdict-icon" aria-hidden="true">${verdictIcon}</span><div class="matrix-verdict-content"><div class="matrix-verdict-sentence">${verdictSentence}</div><nav aria-label="Stability review actions">${goldenReport ? `<a href="${esc(matrixHref({ tab: "issues", issue: "blind" }))}#issues">Review blind spots</a>` : ""}<a href="${esc(matrixHref({ tab: "fields" }))}${fieldAnchor}">Inspect ${esc(weakest?.field ?? "field")} mismatches</a></nav></div></div>`;
	const ratioTone = (value: number): "success" | "warning" | "error" =>
		value >= 0.8 ? "success" : value >= 0.4 ? "warning" : "error";
	const flakyRatio =
		report.itemsTotal === 0 ? 0 : report.flakyCount / report.itemsTotal;
	const itemsTone =
		report.flakyCount === 0
			? "success"
			: flakyRatio >= 0.5
				? "error"
				: "warning";
	const goldenExplanation = goldenReport
		? `Share of reference (golden) items found in every run. 100% means full repeatability against the reference set. Coverage ranges from the worst run to the best run: ${matrixPercent(goldenReport.minCoverage)}–${matrixPercent(goldenReport.maxCoverage)}.`
		: "";
	const groupExplanation = `Share of items repeated across all ${report.infra.done} runs. 100% means every completed run produced the same item set.${report.meanPairwiseSimilarity === null ? "" : ` Two runs are ${matrixPercent(report.meanPairwiseSimilarity)} similar on average.`} Gap to full-group agreement: ${(report.gap * 100).toFixed(1)} points (single-item presence minus full-group repeatability; lower is better).`;
	const kpiCount = (goldenReport ? 1 : 0) + 2 + (partitionReport ? 1 : 0);
	const goldenKpi = goldenReport
		? `<section class="matrix-kpi"><div class="matrix-kpi-label">${matrixTerm("Golden repeatability", goldenExplanation)}</div><div class="matrix-kpi-value">${matrixTerm(matrixPercent(goldenReport.allRunsRate), goldenExplanation)} <span>of reference items found in every run</span></div>${matrixMeter(goldenReport.allRunsRate, ratioTone(goldenReport.allRunsRate), `Golden repeatability ${matrixPercent(goldenReport.allRunsRate)}`)}<div class="matrix-kpi-secondary">An average run finds ${matrixPercent(goldenReport.meanCoverage)} of the reference set</div></section>`
		: "";
	const groupKpi = `<section class="matrix-kpi"><div class="matrix-kpi-label">${matrixTerm("Full-group repeatability", groupExplanation)}</div><div class="matrix-kpi-value">${matrixTerm(matrixPercent(report.passAtM), groupExplanation)} <span>of items appear in every run</span></div>${matrixMeter(report.passAtM, ratioTone(report.passAtM), `Full-group repeatability ${matrixPercent(report.passAtM)}`)}<div class="matrix-kpi-secondary">An average item appears in ${matrixPercent(report.passAt1)} of runs</div></section>`;
	const flakyKpi = `<section class="matrix-kpi"><div class="matrix-kpi-label">${matrixTerm("Flaky items", "Items found in some completed runs only; presence is below 100%.")}</div><div class="matrix-kpi-value">${matrixTerm(`${report.flakyCount} of ${report.itemsTotal}`, "Items found in some completed runs only, out of all distinct items observed.")} <span>not in every run</span></div>${matrixMeter(flakyRatio, itemsTone, `${report.flakyCount} of ${report.itemsTotal} items are not found in every run`)}<div class="matrix-kpi-secondary">${report.stableCount} appear in every run · ${report.neverCount} never appeared</div></section>`;
	const kpisHtml = `<div class="matrix-kpis cols-${kpiCount}">${goldenKpi}${groupKpi}${flakyKpi}${partitionReport ? partitionKpiHtml(matrixId, partitionReport) : ""}</div>`;

	const itemSetup = snapshot.display.itemSetup;
	const matchingRules = `<details class="du-collapse du-collapse-arrow matrix-matching-rules"><summary class="du-collapse-title">Matching rules</summary><div class="du-collapse-content"><p>item = <span class="mono">${esc(itemSetup.item)}</span></p><p>id = <span class="mono">${esc(itemSetup.id)}</span></p><p>${esc(snapshot.display.comparisonRule)}</p><dl class="matrix-side-list">${Object.entries(
		snapshot.display.fieldDescriptions,
	)
		.map(
			([field, description]) =>
				`<div><dt>${esc(field)}</dt><dd>${esc(description)}</dd></div>`,
		)
		.join("")}</dl></div></details>`;
	const goldenBinding = snapshot.display.goldenBinding;
	const goldenReference = goldenBinding?.file
		? `<a href="/datasets?path=${encodeURIComponent(goldenBinding.file)}" title="${esc(goldenBinding.file)}"><span class="mono">${esc(lastPathSegment(goldenBinding.file))}</span></a>`
		: goldenBinding?.set
			? `<a href="/golden/${encodeURIComponent(goldenBinding.set)}">${esc(goldenBinding.set)}</a>`
			: "—";
	const diagnosis = weakest
		? `<div class="matrix-diagnosis"><span class="matrix-diagnosis-label">${matrixTerm("Weakest matching field", "The comparison field with the lowest average agreement between runs; investigate it first.")}</span><a href="${esc(matrixHref({ tab: "fields" }))}${fieldAnchor}">${matrixTerm(`${matrixFieldLabel(weakest.field)} · ${matrixPercent(weakest.mean)} average agreement`, `On average, two runs produce ${weakest.field} values that agree ${matrixPercent(weakest.mean)}; 100% means always identical.`)}</a>${strongest && strongest.field !== weakest.field ? `<p>${matrixTerm(`Strongest field: ${matrixFieldLabel(strongest.field)} (${matrixPercent(strongest.mean)} average agreement)`, "The most repeatable comparison field in this group.")}. Inspect the weaker field first.</p>` : ""}</div>`
		: '<p class="kv">No field-level variance data is available.</p>';
	const perFieldStability = fieldStability.length
		? `<div class="matrix-side-fields"><div class="matrix-side-fields-heading"><h3>Per-field stability</h3><span class="kv">presence + similarity</span></div><div class="matrix-side-fields-list">${fieldStability
				.map((field) => {
					const presence = report.fieldPresence?.find(
						(entry) => entry.field === field.field,
					);
					const isWeakest = weakest?.field === field.field;
					const threshold =
						presence?.threshold ??
						snapshot.display.fieldThresholds[field.field] ??
						1;
					const anchor = `matrix-field-${field.field.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
					const { kind } = matrixFieldKindThreshold(
						presence?.type ?? field.type,
						threshold,
					);
					const ruleTip = `Technical: ${snapshot.display.fieldRules[field.field] ?? "not recorded"}.`;
					const agreementTip = `On average, two runs produce ${field.field} values that agree ${matrixPercent(field.mean)}; 100% means always identical.`;
					const presenceLabel = presence
						? matrixTerm(
								`${matrixPresencePercent(presence.rate)} of checks`,
								matrixFieldPresenceExplanation(presence),
							)
						: '<span class="kv">no checks</span>';
					const sideRuleText = matrixRuleDisplay(
						matrixCompareRules?.[field.field] ?? field.type,
						kind,
						threshold,
						snapshot.display.fieldRules[field.field],
					);
					return `<article class="matrix-side-field${isWeakest ? " is-weakest" : ""}"><div class="matrix-side-field-head"><a href="${esc(matrixHref({ tab: "fields" }))}#${esc(anchor)}">${esc(matrixFieldLabel(field.field))}</a>${isWeakest ? '<span class="matrix-side-field-weakest">weakest</span>' : ""}<strong class="matrix-side-field-presence">${presenceLabel}</strong></div><div class="matrix-side-field-agreement-label">${matrixTerm(`${matrixPercent(field.mean)} average agreement`, agreementTip)}</div>${matrixMeter(field.mean, isWeakest ? "warning" : "info", `${field.field}: mean similarity ${matrixPercent(field.mean)}; matching threshold ${threshold}`, threshold)}<div class="matrix-side-field-rule">${matrixTerm(sideRuleText, ruleTip)}</div></article>`;
				})
				.join("")}</div></div>`
		: "";
	const durationTotal = durations.reduce((sum, value) => sum + value, 0);
	const sidePanelHtml = `<aside class="matrix-side-panel"><section><h2>Diagnosis</h2>${diagnosis}${perFieldStability}</section><dl class="matrix-side-list"><div><dt>golden</dt><dd>${goldenReference}</dd></div><div><dt>model</dt><dd>${modelRefs.length > 0 ? modelRefs.map((model) => `<span class="mono" title="${esc(model)}">${esc(lastPathSegment(model))}</span>`).join("<br>") : "—"}</dd></div><div><dt>dataset</dt><dd>${datasetRefs.length > 0 ? datasetRefs.map(datasetLink).join("<br>") : "—"}</dd></div><div><dt>duration</dt><dd>${durations.length > 0 ? `${fmtNumber(durationTotal)}s total · avg ${fmtNumber(durationTotal / durations.length)}s` : "—"}</dd></div><div><dt>cost</dt><dd>${totalCost > 0 ? fmtCost(totalCost) : "—"}</dd></div><div><dt>retries</dt><dd>${totalRetries}</dd></div></dl>${matchingRules}</aside>`;

	const repDots = runs.rows
		.map((run, index) => {
			const id = String(run.run_id);
			const rep = matrixRepLabel(run, index);
			const tone = runPresentation(String(run.status)).tone;
			const label = `${rep} · ${run.status} · ${fmtDateTime(run.started_at)} · run ${id}`;
			return `<a class="matrix-rep-dot is-${tone}" href="/runs/${encodeURIComponent(id)}" title="${esc(label)}" aria-label="${esc(label)}"><span aria-hidden="true">${esc(rep.replace("rep ", ""))}</span></a>`;
		})
		.join("");
	const runsPanelHtml = `<section class="matrix-tab-panel" role="tabpanel"><div class="matrix-panel-heading"><div><h2>Runs</h2><p>${runs.rows.length} repetitions in chronological order</p></div></div><div class="matrix-rep-strip" aria-label="Runs by repetition">${repDots}</div>${renderMatrixRunCharts(runs.rows, columnData)}<div class="matrix-run-list">${renderRunRows(displayRuns, columnData, runs.rows.length, { previousRuns, actions, back: chrome.selfUrl })}</div></section>`;
	const workflowPanelHtml = `<section class="matrix-tab-panel" role="tabpanel"><div class="matrix-panel-heading"><div><h2>Workflow</h2><p>Step status by repetition. Open a dot for its recorded input and output.</p></div></div>${renderRunWorkflowHeatmap(runs.rows, columnData, { open: true })}</section>`;
	const tabEntries = [
		["issues", "Issues"],
		["runs", "Runs"],
		["fields", "Fields"],
		["workflow", "Workflow"],
	] as Array<
		readonly ["issues" | "runs" | "fields" | "partition" | "workflow", string]
	>;
	if (partitionReport) {
		tabEntries.splice(3, 0, ["partition", "Partition"]);
	}
	const tabs = tabEntries
		.map(
			([value, label]) =>
				`<a href="${esc(matrixHref({ tab: value }))}" class="du-tab${activeTab === value ? " du-tab-active" : ""}" role="tab" aria-selected="${activeTab === value}">${label}</a>`,
		)
		.join("");
	const tabContent =
		activeTab === "runs"
			? runsPanelHtml
			: activeTab === "fields"
				? fieldsPanelHtml
				: activeTab === "partition" && partitionReport
					? partitionPanelHtml(
							matrixId,
							partitionReport,
							runs.rows,
							chrome.all === true,
						)
					: activeTab === "workflow"
						? workflowPanelHtml
						: issuesPanelHtml;
	const latestRun = runs.rows.at(-1);
	const startedAt = latestRun?.started_at;
	const body = `<div class="matrix-page">
<nav class="du-breadcrumbs matrix-breadcrumb" aria-label="Breadcrumb"><ul><li><a href="/probes/${encodeURIComponent(probeId)}">${esc(probeId)}</a></li><li aria-current="page">stability</li></ul></nav>
<header class="matrix-header"><div class="matrix-header-main"><h1>Stability run · ${esc(`${fmtDate(startedAt)}, ${fmtTime(startedAt)}`)}</h1><div class="matrix-id"><span class="mono">${esc(matrixId)}</span>${reportStateHtml}</div></div><div class="matrix-header-meta"><strong>${runs.rows.length} runs · ${esc(statusSummary)}</strong>${headerActions}<a href="/probes/${encodeURIComponent(probeId)}">Open probe →</a></div></header>
${verdictHtml}
${kpisHtml}
<div class="matrix-workspace"><main class="matrix-main"><div class="du-tabs du-tabs-lift matrix-tabs" role="tablist" aria-label="Stability sections">${tabs}<a href="/matrix/${encodeURIComponent(matrixId)}/fields" class="du-tab" role="tab" aria-selected="false">Data by run</a></div>${tabContent}</main>${sidePanelHtml}</div>
</div>`;
	return page(
		`matrix ${matrixId}`,
		body,
		runs.rows.some((run) => runPresentation(String(run.status)).live),
		chrome,
	);
}

async function matrixFieldsDataPage(
	matrixId: string,
	chrome: { prefs: Prefs; selfUrl: string },
	filters: {
		fields?: string;
		state: "all" | "flaky" | "stable";
		estate?: "all" | "unstable" | "exact";
		csort?: "mean" | "min" | "entity";
		q?: string;
		view?: "items" | "values" | "clusters";
		groupBy?: "none" | "strict";
	},
	lifecycleContext: LifecycleContext,
): Promise<string> {
	const { client } = lifecycleContext;
	const runs = await client.execute({
		sql: `${RUN_SELECT} WHERE r.matrix_id = ? ORDER BY r.started_at`,
		args: [matrixId],
	});
	const matrixUrl = `/matrix/${encodeURIComponent(matrixId)}`;
	if (runs.rows.length === 0) {
		return page(
			`matrix fields ${matrixId}`,
			`<h1>Fields data by run</h1><p class="kv">No runs in this matrix.</p><p><a href="${matrixUrl}">← Stability matrix</a></p>`,
			false,
			chrome,
		);
	}
	const reportState = await readStabilityReport(matrixId, lifecycleContext);
	if (reportState.state === "not_computed") {
		const liveCount = runs.rows.filter(
			(run) => runPresentation(String(run.status)).live,
		).length;
		const progress =
			liveCount > 0
				? `<p class="kv">Run in progress: ${liveCount} ${liveCount === 1 ? "run is" : "runs are"} still executing. The report will appear once the matrix finishes — this page refreshes automatically.</p>`
				: `<p class="kv">Recompute the matrix report first.</p>`;
		return page(
			`matrix fields ${matrixId}`,
			`<h1>Fields data by run</h1><div class="du-alert du-alert-info">Item analysis is not computed.${progress}</div><p><a href="${matrixUrl}">← Stability matrix</a></p>`,
			liveCount > 0,
			chrome,
		);
	}
	const snapshot = reportState.stored.payload;
	const compareFields = Object.keys(snapshot.display.fieldRules);
	const requestedFields = new Set(
		(filters.fields ?? "")
			.split(",")
			.map((field) => field.trim())
			.filter(Boolean),
	);
	const matchingFields = compareFields.filter((field) =>
		requestedFields.has(field),
	);
	const selectedFields =
		requestedFields.size === 0 || matchingFields.length === 0
			? compareFields
			: matchingFields;
	const allFieldsSelected = selectedFields.length === compareFields.length;
	const partitionReport = snapshot.report.partitionReport;
	const activeView =
		filters.view === "values"
			? "values"
			: filters.view === "clusters" && partitionReport
				? "clusters"
				: "items";
	const activeGroupBy = filters.groupBy === "strict" ? "strict" : "none";
	const activeEntityState = filters.estate ?? "all";
	const activeClusterSort = filters.csort ?? "mean";
	const activeState = filters.state;
	const query = filters.q?.trim() ?? "";
	const normalizedQuery = query.toLocaleLowerCase();
	const partitionEntities =
		partitionReport?.status === "ok" ? partitionReport.entities : [];
	const entityCounts = {
		all: partitionEntities.length,
		unstable: partitionEntities.filter(
			(entity) => !entity.exactNeighborhoodAllRuns,
		).length,
		exact: partitionEntities.filter((entity) => entity.exactNeighborhoodAllRuns)
			.length,
	};
	const visiblePartitionEntities = partitionEntities
		.filter((entity) => {
			if (activeEntityState === "unstable" && entity.exactNeighborhoodAllRuns)
				return false;
			if (activeEntityState === "exact" && !entity.exactNeighborhoodAllRuns)
				return false;
			if (!normalizedQuery) return true;
			return [
				entity.entityId,
				...entity.worstPair.added,
				...entity.worstPair.removed,
			]
				.join("\n")
				.toLocaleLowerCase()
				.includes(normalizedQuery);
		})
		.sort((a, b) => {
			if (activeClusterSort === "entity")
				return a.entityId.localeCompare(b.entityId);
			if (activeClusterSort === "min") return a.minJaccard - b.minJaccard;
			return a.meanJaccard - b.meanJaccard;
		});
	const fullValueText = (value: unknown): string => {
		if (value === undefined || value === null || value === "") return "";
		return typeof value === "string"
			? value
			: (JSON.stringify(value) ?? String(value));
	};
	const valueKey = (value: unknown): string =>
		JSON.stringify(value) ?? String(value);
	const runsById = new Map(runs.rows.map((run) => [String(run.run_id), run]));
	const items = snapshot.itemAnalysis
		.map((item) => {
			const state: "flaky" | "stable" =
				item.runs > 0 && item.present === item.runs ? "stable" : "flaky";
			const cells = item.cells.map((cell) => {
				if (!runsById.has(cell.runId)) {
					throw new RuntimeValidationError(
						`Stored report references missing run ${cell.runId}`,
					);
				}
				return cell;
			});
			return { ...item, state, cells };
		})
		.sort(
			(a, b) =>
				a.text.localeCompare(b.text, undefined, {
					numeric: true,
					sensitivity: "base",
				}) || a.id.localeCompare(b.id),
		);
	const stateCounts = {
		all: items.length,
		flaky: items.filter((item) => item.state === "flaky").length,
		stable: items.filter((item) => item.state === "stable").length,
	};
	const visibleItems = items.filter((item) => {
		if (activeState !== "all" && item.state !== activeState) return false;
		if (!normalizedQuery) return true;
		const searchParts = [item.text, item.id];
		for (const field of selectedFields) {
			searchParts.push(fullValueText(item.target.fields?.[field]));
			for (const cell of item.cells) {
				const sourceItem =
					cell.state === "present"
						? cell.item
						: cell.state === "absent"
							? cell.best?.item
							: undefined;
				searchParts.push(fullValueText(sourceItem?.fields?.[field]));
			}
		}
		return searchParts.join("\n").toLocaleLowerCase().includes(normalizedQuery);
	});
	const fieldRulesByField = new Map(
		(snapshot.report.fieldPresence ?? []).map((entry) => [entry.field, entry]),
	);
	const clusterTone = (clusterId: string): number => {
		let hash = 0;
		for (let index = 0; index < clusterId.length; index++) {
			hash = (hash * 31 + clusterId.charCodeAt(index)) >>> 0;
		}
		return hash % 6;
	};
	const fieldMatcher = (field: string) => {
		const persisted = fieldRulesByField.get(field);
		const threshold =
			persisted?.threshold ?? snapshot.display.fieldThresholds[field] ?? 1;
		const type =
			typeof persisted?.type === "string" ? persisted.type : undefined;
		const comparison =
			type === "features"
				? "normalized"
				: type
					? { type, threshold }
					: "normalized";
		const derived = deriveFromCompare({ [field]: comparison });
		const rule =
			snapshot.display.fieldRules[field] ??
			(type ? `${type} ≥ ${threshold}` : "unknown comparison rule");
		const usesRenderProxy =
			type === "embedding" || type === "features" || type === undefined;
		const gate =
			type === "exact"
				? "exact"
				: type === "normalized"
					? "normalized"
					: type
						? `${field} ≥ ${threshold}`
						: "unknown threshold";
		return {
			match: derived.match,
			rule: usesRenderProxy
				? `${rule} · render proxy: normalized equality (scores not persisted)`
				: rule,
			gate,
		};
	};
	const rawFields = selectedFields.map((field) => {
		const { match, rule, gate } = fieldMatcher(field);
		type RawEntry = {
			runId: string;
			itemClusterId: string;
			itemText: string;
			value: unknown;
			text: string;
			source?: "present" | "nearest";
			fieldScore?: number;
		};
		const entries: RawEntry[] = [];
		for (const item of items) {
			for (const cell of item.cells) {
				if (cell.state !== "present" || !cell.item) continue;
				const value = cell.item.fields?.[field];
				const text = fullValueText(value);
				if (!text) continue;
				entries.push({
					runId: cell.runId,
					itemClusterId: item.id,
					itemText: item.text,
					value,
					text,
					...(cell.fieldScores?.[field] !== undefined
						? { fieldScore: cell.fieldScores[field] }
						: {}),
				});
			}
		}
		const groups: Array<{
			id: string;
			rep: StabilityItem;
			runIds: Set<string>;
			entries: RawEntry[];
		}> = [];
		for (const entry of entries) {
			const candidate: StabilityItem = {
				id: entry.text,
				fields: { [field]: entry.value },
			};
			const found = groups.find((group) => match(candidate, group.rep));
			if (found) {
				found.runIds.add(entry.runId);
				found.entries.push(entry);
			} else {
				groups.push({
					id: `${field}:${groups.length + 1}`,
					rep: candidate,
					runIds: new Set([entry.runId]),
					entries: [entry],
				});
			}
		}
		const doneRunCount = Math.max(1, snapshot.report.infra.done);
		const groupedEntries = groups.flatMap((group) =>
			group.entries.map((entry) => {
				const presence = group.runIds.size;
				const heat = Math.min(1, presence / doneRunCount);
				return {
					...entry,
					clusterId: group.id,
					presence,
					presenceTotal: doneRunCount,
					unmatched: presence === 1,
					tone: clusterTone(group.id),
					heat,
				};
			}),
		);
		const columns = runs.rows.map((run) => {
			const runId = String(run.run_id);
			return groupedEntries
				.filter(
					(entry) =>
						entry.runId === runId &&
						(!normalizedQuery ||
							entry.text.toLocaleLowerCase().includes(normalizedQuery)),
				)
				.sort(
					(a, b) =>
						a.text.localeCompare(b.text, undefined, {
							numeric: true,
							sensitivity: "base",
						}) || a.clusterId.localeCompare(b.clusterId),
				);
		});
		return {
			field,
			rule,
			gate,
			columns,
			maxRows: Math.max(0, ...columns.map((column) => column.length)),
			total: columns.reduce((sum, column) => sum + column.length, 0),
			unmatched: columns.reduce(
				(sum, column) => sum + column.filter((value) => value.unmatched).length,
				0,
			),
		};
	});
	const rawValueTotal = rawFields.reduce((sum, field) => sum + field.total, 0);
	const rawUnmatchedTotal = rawFields.reduce(
		(sum, field) => sum + field.unmatched,
		0,
	);
	const doneRunCountForStrict = Math.max(1, snapshot.report.infra.done);
	type StrictRunEntry = {
		runId: string;
		itemClusterId: string;
		itemText: string;
		fieldScores: Record<string, number>;
	};
	const strictEntriesByRun = (
		entries: StrictRunEntry[],
	): Map<string, StrictRunEntry[]> => {
		const byRun = new Map<string, StrictRunEntry[]>();
		for (const entry of entries) {
			const bucket = byRun.get(entry.runId) ?? [];
			bucket.push(entry);
			byRun.set(entry.runId, bucket);
		}
		return byRun;
	};
	const strictGroups = new Map<
		string,
		{
			key: string;
			values: string[];
			label: string;
			clusters: Map<string, string>;
			entries: StrictRunEntry[];
		}
	>();
	for (const item of items) {
		for (const cell of item.cells) {
			if (cell.state !== "present" || !cell.item) continue;
			const values = selectedFields.map((field) =>
				fullValueText(cell.item?.fields?.[field]).trim(),
			);
			if (values.every((value) => value.length === 0)) continue;
			const key = JSON.stringify(values);
			const label = values.map((value) => value || "—").join(" · ");
			const group = strictGroups.get(key) ?? {
				key,
				values,
				label,
				clusters: new Map<string, string>(),
				entries: [],
			};
			group.clusters.set(item.id, item.text);
			group.entries.push({
				runId: cell.runId,
				itemClusterId: item.id,
				itemText: item.text,
				fieldScores: Object.fromEntries(
					selectedFields.flatMap((field) =>
						cell.fieldScores?.[field] !== undefined
							? [[field, cell.fieldScores[field] as number]]
							: [],
					),
				),
			});
			strictGroups.set(key, group);
		}
	}
	const strictValueRows = [...strictGroups.values()]
		.filter((group) => {
			if (!normalizedQuery) return true;
			return [group.label, ...group.values, ...[...group.clusters.values()]]
				.join("\n")
				.toLocaleLowerCase()
				.includes(normalizedQuery);
		})
		.sort((a, b) =>
			a.label.localeCompare(b.label, undefined, {
				numeric: true,
				sensitivity: "base",
			}),
		)
		.map((group) => {
			const runIds = new Set(group.entries.map((entry) => entry.runId));
			const presence = runIds.size;
			const heat = Math.min(1, presence / doneRunCountForStrict);
			return {
				...group,
				presence,
				heat,
				unmatched: presence === 1,
				byRun: strictEntriesByRun(group.entries),
			};
		});
	const goldenIds = new Set(snapshot.goldenItems.map((item) => item.id));
	const analysisById = new Map(items.map((item) => [item.id, item]));
	const hasGoldenReference = snapshot.display.goldenBinding !== undefined;
	const goldenFields = hasGoldenReference
		? rawFields.map((fieldData) => {
				const threshold =
					fieldRulesByField.get(fieldData.field)?.threshold ??
					snapshot.display.fieldThresholds[fieldData.field] ??
					1;
				const rows = snapshot.goldenItems
					.map((golden) => {
						const analysis = analysisById.get(golden.id);
						const cells = runs.rows.map((run) => {
							const runId = String(run.run_id);
							const cell = analysis?.cells.find(
								(candidate) => candidate.runId === runId,
							);
							const fieldScore =
								cell?.fieldScores?.[fieldData.field] ??
								cell?.best?.fieldScores.find(
									(entry) => entry.field === fieldData.field,
								)?.score;
							const passed =
								cell?.state === "present"
									? fieldScore === undefined || fieldScore >= threshold
									: fieldScore !== undefined && fieldScore >= threshold;
							const sourceItem = passed
								? (cell?.item ?? cell?.best?.item)
								: undefined;
							const text = fullValueText(sourceItem?.fields?.[fieldData.field]);
							return text
								? {
										runId,
										text,
										fieldScore,
										source: cell?.item
											? ("present" as const)
											: ("nearest" as const),
									}
								: undefined;
						});
						const passed = cells.filter(Boolean).length;
						const heat = Math.min(
							1,
							passed / Math.max(1, snapshot.report.infra.done),
						);
						return { golden, cells, passed, heat };
					})
					.filter((row) => {
						if (!normalizedQuery) return true;
						return [
							row.golden.text,
							row.golden.id,
							fullValueText(row.golden.fields?.[fieldData.field]),
							...row.cells.map((cell) => cell?.text ?? ""),
						]
							.join("\n")
							.toLocaleLowerCase()
							.includes(normalizedQuery);
					});
				return { fieldData, rows, threshold };
			})
		: [];
	const runOnlyFields = hasGoldenReference
		? rawFields.map((fieldData) => {
				const columns = fieldData.columns.map((column) =>
					column.filter((entry) => !goldenIds.has(entry.itemClusterId)),
				);
				return {
					...fieldData,
					columns,
					maxRows: Math.max(0, ...columns.map((column) => column.length)),
					total: columns.reduce((sum, column) => sum + column.length, 0),
				};
			})
		: [];
	const goldenPassedTotal = goldenFields.reduce(
		(sum, field) =>
			sum + field.rows.reduce((count, row) => count + row.passed, 0),
		0,
	);
	const goldenCellTotal = goldenFields.reduce(
		(sum, field) =>
			sum + field.rows.length * Math.max(1, snapshot.report.infra.done),
		0,
	);
	const runOnlyValueTotal = runOnlyFields.reduce(
		(sum, field) => sum + field.total,
		0,
	);
	const pagePath = `${matrixUrl}/fields`;
	const fieldsDataHref = (
		over: {
			fields?: string[];
			state?: "all" | "flaky" | "stable";
			estate?: "all" | "unstable" | "exact";
			csort?: "mean" | "min" | "entity";
			q?: string;
			view?: "items" | "values" | "clusters";
			groupBy?: "none" | "strict";
		} = {},
	): string => {
		const nextFields = over.fields ?? selectedFields;
		const nextView = over.view ?? activeView;
		const nextGroupBy = over.groupBy ?? activeGroupBy;
		const nextState =
			nextView === "values" || nextView === "clusters"
				? "all"
				: (over.state ?? activeState);
		const nextEntityState = over.estate ?? activeEntityState;
		const nextClusterSort = over.csort ?? activeClusterSort;
		const nextQuery = over.q === undefined ? query : over.q.trim();
		const params = new URLSearchParams();
		if (nextFields.length !== compareFields.length) {
			params.set("fields", nextFields.join(","));
		}
		if (nextView !== "items") params.set("view", nextView);
		if (nextGroupBy === "strict") params.set("groupBy", "strict");
		if (nextState !== "all") params.set("state", nextState);
		if (nextView === "clusters" && nextEntityState !== "all") {
			params.set("estate", nextEntityState);
		}
		if (nextView === "clusters" && nextClusterSort !== "mean") {
			params.set("csort", nextClusterSort);
		}
		if (nextQuery) params.set("q", nextQuery);
		const queryString = params.toString();
		return `${pagePath}${queryString ? `?${queryString}` : ""}`;
	};
	const viewButton = (
		value: "items" | "values" | "clusters",
		label: string,
	): string =>
		`<a href="${esc(fieldsDataHref({ view: value }))}" class="du-btn du-btn-xs du-join-item${activeView === value ? " du-btn-active" : ""}" aria-pressed="${activeView === value}">${esc(label)}</a>`;
	const groupByButton = (value: "none" | "strict", label: string): string =>
		`<a href="${esc(fieldsDataHref({ groupBy: value }))}" class="du-btn du-btn-xs du-join-item${activeGroupBy === value ? " du-btn-active" : ""}" aria-pressed="${activeGroupBy === value}">${esc(label)}</a>`;
	const stateButton = (
		value: "all" | "flaky" | "stable",
		label: string,
	): string =>
		`<a href="${esc(fieldsDataHref({ state: value }))}" class="du-btn du-btn-xs du-join-item${activeState === value ? " du-btn-active" : ""}" aria-pressed="${activeState === value}">${esc(label)} ${stateCounts[value]}</a>`;
	const entityStateButton = (
		value: "all" | "unstable" | "exact",
		label: string,
	): string =>
		`<a href="${esc(fieldsDataHref({ estate: value }))}" class="du-btn du-btn-xs du-join-item${activeEntityState === value ? " du-btn-active" : ""}" aria-pressed="${activeEntityState === value}">${esc(label)} ${entityCounts[value]}</a>`;
	const clusterSortLink = (
		value: "mean" | "min" | "entity",
		label: string,
	): string =>
		`<a href="${esc(fieldsDataHref({ csort: value }))}"${activeClusterSort === value ? ' aria-current="true"' : ""}>${esc(label)}</a>`;
	const fieldButton = (field: string): string => {
		const active = selectedFields.includes(field);
		let nextFields: string[];
		let title: string;
		if (allFieldsSelected) {
			nextFields = [field];
			title = `Show only ${matrixFieldLabel(field)}`;
		} else if (active) {
			nextFields = selectedFields.filter((candidate) => candidate !== field);
			if (nextFields.length === 0) nextFields = compareFields;
			title = `Hide ${matrixFieldLabel(field)}`;
		} else {
			nextFields = compareFields.filter(
				(candidate) =>
					selectedFields.includes(candidate) || candidate === field,
			);
			title = `Add ${matrixFieldLabel(field)}`;
		}
		return `<a href="${esc(fieldsDataHref({ fields: nextFields }))}" class="du-btn du-btn-xs du-join-item${active ? " du-btn-active" : ""}" aria-pressed="${active}" title="${esc(title)}">${esc(matrixFieldLabel(field))}</a>`;
	};
	const fieldFiltersHtml =
		compareFields.length > 1 && activeView !== "clusters"
			? `<div class="matrix-data-filter-row"><span>Fields</span><span class="du-join"><a href="${esc(fieldsDataHref({ fields: compareFields }))}" class="du-btn du-btn-xs du-join-item${allFieldsSelected ? " du-btn-active" : ""}" aria-pressed="${allFieldsSelected}">All</a>${compareFields.map(fieldButton).join("")}</span></div>`
			: "";
	const groupFiltersHtml =
		activeView === "values" && !hasGoldenReference
			? `<div class="matrix-data-filter-row"><span>Group by</span><span class="du-join">${groupByButton("none", "None")}${groupByButton("strict", "Strict")}</span></div>`
			: "";
	const searchHtml = `<form class="matrix-data-search" method="get" action="${esc(pagePath)}">${allFieldsSelected ? "" : `<input type="hidden" name="fields" value="${esc(selectedFields.join(","))}">`}${activeView !== "items" ? `<input type="hidden" name="view" value="${esc(activeView)}">` : ""}${activeGroupBy === "strict" ? '<input type="hidden" name="groupBy" value="strict">' : ""}${activeView === "items" && activeState !== "all" ? `<input type="hidden" name="state" value="${esc(activeState)}">` : ""}${activeView === "clusters" && activeEntityState !== "all" ? `<input type="hidden" name="estate" value="${esc(activeEntityState)}">` : ""}${activeView === "clusters" && activeClusterSort !== "mean" ? `<input type="hidden" name="csort" value="${esc(activeClusterSort)}">` : ""}<label><span class="sr-only">Search selected field values</span><input class="du-input du-input-sm" type="search" name="q" value="${esc(query)}" placeholder="${activeView === "clusters" ? "Search entities and neighbor diffs" : "Search selected field values"}" aria-label="${activeView === "clusters" ? "Search entities and neighbor diffs" : "Search selected field values"}"></label><button class="du-btn du-btn-sm du-btn-outline" type="submit">Search</button>${query ? `<a class="du-btn du-btn-sm du-btn-ghost" href="${esc(fieldsDataHref({ q: "" }))}">Clear</a>` : ""}</form>`;
	const stateFiltersHtml =
		activeView === "items"
			? `<div class="matrix-data-filter-row"><span>State</span><span class="du-join">${stateButton("all", "All")}${stateButton("flaky", "Flaky")}${stateButton("stable", "Stable")}</span></div>`
			: activeView === "clusters"
				? `<div class="matrix-data-filter-row"><span>State</span><span class="du-join">${entityStateButton("all", "All")}${entityStateButton("unstable", "Unstable")}${entityStateButton("exact", "Exact")}</span></div>`
				: "";
	const summaryHtml =
		activeView === "clusters"
			? `${visiblePartitionEntities.length} of ${partitionEntities.length} entities · sorted by ${activeClusterSort === "entity" ? "entity id" : activeClusterSort === "min" ? "minimum Jaccard" : "worst mean Jaccard"} · J = neighborhood overlap between run pairs`
			: activeView === "values"
				? hasGoldenReference
					? `${snapshot.goldenItems.length} golden items · ${goldenPassedTotal}/${goldenCellTotal} field checks passed · ${runOnlyValueTotal} run-only values · <span class="matrix-heat-legend">heat <span class="matrix-heat-scale" aria-hidden="true"></span><span>0 → 1</span><span class="kv">share of runs passing the probe rule against golden</span></span>`
					: activeGroupBy === "strict"
						? `${strictValueRows.length} distinct values · strict grouping · <span class="matrix-heat-legend">heat <span class="matrix-heat-scale" aria-hidden="true"></span><span>0 → 1</span><span class="kv">share of runs having each value</span></span>`
						: `${rawValueTotal} raw values · ${rawUnmatchedTotal} without a match in other runs · <span class="matrix-heat-legend">heat <span class="matrix-heat-scale" aria-hidden="true"></span><span>0 → 1</span><span class="kv">share of runs passing the probe rule</span></span> · <span class="matrix-raw-legend"><span class="matrix-raw-value is-unmatched">highlighted</span><span>= no match in other runs</span></span>${partitionReport?.status === "ok" ? ' · <span class="matrix-raw-legend"><span class="matrix-raw-value is-partition-unstable">left marker</span><span>= cluster membership varies</span></span>' : ""}`
				: esc(
						`${visibleItems.length} of ${items.length} items · ${selectedFields.length} selected fields · differences are measured against the most frequent raw present value per item and field`,
					);
	const controlsHtml = `<section class="matrix-data-controls" aria-label="Value filters"><div class="matrix-data-filter-row"><span>View</span><span class="du-join">${viewButton("items", "By item")}${viewButton("values", "Raw values")}${partitionReport ? viewButton("clusters", "Co-membership") : ""}</span></div>${fieldFiltersHtml}${groupFiltersHtml}${stateFiltersHtml}${searchHtml}<p class="kv">${summaryHtml}</p></section>`;
	const runHeadersHtml = runs.rows
		.map((run, index) => {
			const runId = String(run.run_id);
			const rep = matrixRepLabel(run, index);
			const tooltip = `${rep} · ${run.status} · ${fmtDateTime(run.started_at)} · run ${runId}`;
			return `<th scope="col" class="matrix-data-run"><a href="/runs/${encodeURIComponent(runId)}" title="${esc(tooltip)}">${esc(rep)}</a><span class="kv">${esc(short(runId))}</span></th>`;
		})
		.join("");
	const majorityFor = (
		item: (typeof visibleItems)[number],
		field: string,
	): { key: string; count: number; total: number } | undefined => {
		const counts = new Map<string, number>();
		let total = 0;
		for (const cell of item.cells) {
			if (cell.state !== "present" || !cell.item) continue;
			const value = cell.item.fields?.[field];
			if (!fullValueText(value)) continue;
			const key = valueKey(value);
			counts.set(key, (counts.get(key) ?? 0) + 1);
			total++;
		}
		let majority: { key: string; count: number } | undefined;
		for (const [key, count] of counts) {
			if (!majority || count > majority.count) majority = { key, count };
		}
		return majority ? { ...majority, total } : undefined;
	};
	const valueCell = (
		item: (typeof visibleItems)[number],
		cell: (typeof item.cells)[number],
		field: string,
		majority: { key: string; count: number; total: number } | undefined,
	): string => {
		const nearest = cell.state === "absent" ? cell.best : undefined;
		const sourceItem = cell.state === "present" ? cell.item : nearest?.item;
		if (!sourceItem) {
			return `<td data-run-id="${esc(cell.runId)}"><span class="kv">—</span></td>`;
		}
		const value = sourceItem.fields?.[field];
		const fullText = fullValueText(value);
		if (!fullText) {
			return `<td data-run-id="${esc(cell.runId)}"><span class="kv">—</span></td>`;
		}
		const compactText =
			fullText.length > 60 ? `${fullText.slice(0, 60)}…` : fullText;
		const differs = majority !== undefined && valueKey(value) !== majority.key;
		const tooltip = [
			nearest
				? `Nearest candidate · score ${nearest.score.toFixed(3)}`
				: "Matched item",
			`Value: ${fullText}`,
			...(majority
				? [`Majority: ${majority.count}/${majority.total} present values`]
				: []),
			...(differs ? ["Differs from majority"] : []),
		].join("\n");
		return `<td${differs ? ' class="diff-chg"' : ""} data-run-id="${esc(cell.runId)}"><span class="matrix-data-value${nearest ? " is-nearest" : ""}" title="${esc(tooltip)}">${nearest ? '<span class="matrix-data-nearest" aria-label="Nearest candidate">~</span>' : ""}<span class="mono">${esc(compactText)}</span></span></td>`;
	};
	const fieldTable = (field: string): string => {
		const rowsHtml = visibleItems
			.map((item) => {
				const majority = majorityFor(item, field);
				const cellsByRun = new Map(
					item.cells.map((cell) => [cell.runId, cell]),
				);
				const cells = runs.rows
					.map((run) => {
						const runId = String(run.run_id);
						const cell = cellsByRun.get(runId);
						return cell
							? valueCell(item, cell, field, majority)
							: `<td data-run-id="${esc(runId)}"><span class="kv">—</span></td>`;
					})
					.join("");
				const fragmentUrl = `${matrixUrl}/item/${encodeURIComponent(item.id)}/fragment`;
				const stateTone = item.state === "stable" ? "success" : "info";
				return `<tr data-item-id="${esc(item.id)}" data-state="${item.state}"><th scope="row" class="matrix-data-item"><a href="${esc(fragmentUrl)}" data-drawer-url="${esc(fragmentUrl)}" data-drawer-title="Item: ${esc(item.text)}" title="${esc(item.text)}">${esc(item.text)}</a></th><td class="matrix-data-state"><span class="du-badge du-badge-sm du-badge-${stateTone}">${item.state}</span><span class="kv">${item.present}/${item.runs}</span></td>${cells}</tr>`;
			})
			.join("\n");
		const fieldPresenceEntry = fieldRulesByField.get(field);
		const fieldDataThreshold =
			fieldPresenceEntry?.threshold ??
			snapshot.display.fieldThresholds[field] ??
			1;
		const { kind: fieldDataKind } = matrixFieldKindThreshold(
			fieldPresenceEntry?.type,
			fieldDataThreshold,
		);
		const fieldDataRule =
			snapshot.display.fieldRules[field] ?? "unknown comparison rule";
		return `<section class="matrix-data-field" data-field="${esc(field)}"><div class="matrix-panel-heading"><div><h2>${esc(matrixFieldLabel(field))}</h2><p>${esc(matrixRulePlain(fieldDataKind, fieldDataThreshold))} <span class="kv">${esc(fieldDataRule)}</span></p></div><span class="kv">${visibleItems.length} items</span></div><div class="matrix-data-table-wrap"><table class="du-table du-table-sm matrix-data-table" data-field="${esc(field)}"><thead><tr><th scope="col" class="matrix-data-item">Item</th><th scope="col" class="matrix-data-state">State</th>${runHeadersHtml}</tr></thead><tbody>${rowsHtml}</tbody></table></div></section>`;
	};
	const partitionUnstableIds = new Set(
		partitionEntities
			.filter((entity) => !entity.exactNeighborhoodAllRuns)
			.map((entity) => entity.entityId),
	);
	const rawValueCell = (
		value: (typeof rawFields)[number]["columns"][number][number],
		fieldData: (typeof rawFields)[number],
	): string => {
		const partitionUnstable = partitionUnstableIds.has(value.itemClusterId);
		const formulaLabel = `${value.presence}/${value.presenceTotal} passed · ${fieldData.gate}`;
		const scoreLabel =
			value.fieldScore === undefined ? "—" : value.fieldScore.toFixed(3);
		const tooltip = [
			`Matched field: ${fieldData.field} · present in ${value.presence} ${value.presence === 1 ? "run" : "runs"}`,
			`Cluster item: ${value.itemText}`,
			...(value.source === "nearest"
				? ["Run value source: nearest candidate"]
				: []),
			`Formula: ${formulaLabel}`,
			`Probe rule: ${value.presence}/${value.presenceTotal} completed runs passed`,
			`Heat: ${value.heat.toFixed(3)} · share of runs passing the probe rule`,
			`Score vs representative: ${scoreLabel}`,
			...(value.unmatched ? ["No match in other runs"] : []),
			...(partitionUnstable ? ["Cluster membership varies between runs"] : []),
		].join("\n");
		return `<td><span class="matrix-raw-value${value.unmatched ? " is-unmatched" : ""}${partitionUnstable ? " is-partition-unstable" : ""}" data-cluster-id="${esc(value.clusterId)}" data-cluster-tone="${value.tone}" data-unmatched="${value.unmatched}" data-heat="${value.heat.toFixed(3)}" data-value="${esc(value.text)}" style="--heat:${value.heat.toFixed(3)}; --heat-hue:${(value.heat * 120).toFixed(1)}" title="${esc(tooltip)}"><span class="matrix-raw-value-main mono">${esc(value.text)}</span><span class="matrix-raw-formula">${esc(formulaLabel)}</span></span></td>`;
	};
	const rawValuesTable = (
		fieldData: (typeof rawFields)[number],
		className = "",
	): string => {
		const headers = runs.rows
			.map((run, index) => {
				const runId = String(run.run_id);
				const rep = matrixRepLabel(run, index);
				const count = fieldData.columns[index]?.length ?? 0;
				const tooltip = `${rep} · ${run.status} · ${fmtDateTime(run.started_at)} · run ${runId}`;
				return `<th scope="col" class="matrix-raw-run"><a href="/runs/${encodeURIComponent(runId)}" title="${esc(tooltip)}">${esc(rep)}</a><span class="kv">${count} ${count === 1 ? "value" : "values"}</span></th>`;
			})
			.join("");
		const rowsHtml = Array.from(
			{ length: fieldData.maxRows },
			(_, rowIndex) => {
				const cells = fieldData.columns
					.map((column) => {
						const value = column[rowIndex];
						return value
							? rawValueCell(value, fieldData)
							: '<td class="matrix-raw-empty" aria-label="No value"></td>';
					})
					.join("");
				return `<tr>${cells}</tr>`;
			},
		).join("\n");
		return `<div class="matrix-data-table-wrap"><table class="du-table du-table-sm matrix-data-table matrix-raw-values-table${className}" data-field="${esc(fieldData.field)}"><thead><tr>${headers}</tr></thead><tbody>${rowsHtml}</tbody></table></div>`;
	};
	const rawFieldTable = (fieldData: (typeof rawFields)[number]): string =>
		`<section class="matrix-data-field matrix-raw-field" data-field="${esc(fieldData.field)}"><div class="matrix-panel-heading"><div><h2>${esc(matrixFieldLabel(fieldData.field))}</h2><p>match: ${esc(fieldData.rule)}</p></div><span class="kv">${fieldData.total} values · ${fieldData.unmatched} unmatched</span></div>${rawValuesTable(fieldData)}</section>`;
	const strictValuesTable = (): string => {
		const gate = rawFields.map((field) => field.gate).join(" + ");
		const headers = runs.rows
			.map((run, index) => {
				const runId = String(run.run_id);
				const rep = matrixRepLabel(run, index);
				const tooltip = `${rep} · ${run.status} · ${fmtDateTime(run.started_at)} · run ${runId}`;
				return `<th scope="col" class="matrix-raw-run"><a href="/runs/${encodeURIComponent(runId)}" title="${esc(tooltip)}">${esc(rep)}</a><span class="kv">${esc(short(runId))}</span></th>`;
			})
			.join("");
		const rowsHtml = strictValueRows
			.map((group) => {
				const valueParts = group.values
					.map((value, index) => {
						const field = selectedFields[index] ?? "";
						return `<span class="matrix-strict-value-part">${selectedFields.length > 1 ? `<span class="kv">${esc(field)}</span> ` : ""}<span class="mono">${esc(value || "—")}</span></span>`;
					})
					.join("");
				const clusterCount = group.clusters.size;
				const summary = `${group.presence}/${doneRunCountForStrict} passed · ${gate}`;
				const cells = runs.rows
					.map((run) => {
						const runId = String(run.run_id);
						const entries = group.byRun.get(runId) ?? [];
						if (entries.length === 0) {
							return '<td class="matrix-raw-empty" aria-label="Value absent in this run"></td>';
						}
						const scores = entries.flatMap((entry) =>
							Object.values(entry.fieldScores),
						);
						const bestScore =
							scores.length === 0 ? undefined : Math.max(...scores);
						const tooltip = [
							`Value: ${group.label}`,
							`Items in this run: ${entries.length}`,
							`Distinct item clusters: ${clusterCount}`,
							`Formula: ${summary}`,
							`Heat: ${group.heat.toFixed(3)} · share of runs having this value`,
							`Score vs representative: ${bestScore === undefined ? "—" : bestScore.toFixed(3)}`,
						].join("\n");
						return `<td data-run-id="${esc(runId)}"><span class="matrix-strict-hit${group.unmatched ? " is-unmatched" : ""}" data-count="${entries.length}" data-heat="${group.heat.toFixed(3)}" style="--heat:${group.heat.toFixed(3)}; --heat-hue:${(group.heat * 120).toFixed(1)}" title="${esc(tooltip)}" aria-label="${esc(`${entries.length} matching items in ${matrixRepLabel(run, runs.rows.indexOf(run))}`)}">${entries.length === 1 ? "✓" : `×${entries.length}`}</span></td>`;
					})
					.join("");
				return `<tr data-strict-value="${esc(group.label)}" data-cluster-count="${clusterCount}"><th scope="row" class="matrix-strict-value" title="${esc(group.label)}"><span class="matrix-strict-value-parts">${valueParts}</span>${clusterCount > 1 ? `<span class="matrix-strict-count">${clusterCount} clusters</span>` : ""}<span class="matrix-raw-formula">${esc(summary)}</span></th>${cells}</tr>`;
			})
			.join("\n");
		return `<section class="matrix-data-field matrix-strict-field" data-fields="${esc(selectedFields.join(","))}"><div class="matrix-panel-heading"><div><h2>${esc(rawFields.map((field) => matrixFieldLabel(field.field)).join(" + "))}</h2><p>strict grouping by exact trimmed value${selectedFields.length > 1 ? " tuple" : ""}</p></div><span class="kv">${strictValueRows.length} distinct values</span></div><div class="matrix-data-table-wrap"><table class="du-table du-table-sm matrix-data-table matrix-strict-values-table"><thead><tr><th scope="col" class="matrix-strict-value">Value</th>${headers}</tr></thead><tbody>${rowsHtml || `<tr><td colspan="${runs.rows.length + 1}"><span class="kv">No values match this filter.</span></td></tr>`}</tbody></table></div></section>`;
	};
	const goldenFieldTable = (entry: (typeof goldenFields)[number]): string => {
		const { fieldData, rows } = entry;
		const doneCount = Math.max(1, snapshot.report.infra.done);
		const headers = runs.rows
			.map((run, index) => {
				const runId = String(run.run_id);
				const rep = matrixRepLabel(run, index);
				const tooltip = `${rep} · ${run.status} · ${fmtDateTime(run.started_at)} · run ${runId}`;
				return `<th scope="col" class="matrix-raw-run"><a href="/runs/${encodeURIComponent(runId)}" title="${esc(tooltip)}">${esc(rep)}</a><span class="kv">${esc(short(runId))}</span></th>`;
			})
			.join("");
		const rowsHtml = rows
			.map((row) => {
				const goldenText =
					fullValueText(row.golden.fields?.[fieldData.field]) || "—";
				const cells = row.cells
					.map((cell) => {
						if (!cell) {
							return '<td class="matrix-raw-empty" aria-label="No passing value"></td>';
						}
						const value = {
							runId: cell.runId,
							itemClusterId: row.golden.id,
							itemText: itemText(row.golden),
							value: cell.text,
							text: cell.text,
							source: cell.source,
							fieldScore: cell.fieldScore,
							clusterId: `golden:${fieldData.field}:${row.golden.id}`,
							presence: row.passed,
							presenceTotal: doneCount,
							unmatched: false,
							tone: clusterTone(`golden:${fieldData.field}:${row.golden.id}`),
							heat: row.heat,
						};
						return rawValueCell(value, fieldData);
					})
					.join("");
				const rowSummary = `${row.passed}/${doneCount} passed · ${fieldData.gate}`;
				const rowTooltip = [
					`Golden item: ${row.golden.text}`,
					`Row summary: ${row.passed}/${doneCount} completed runs passed the probe rule against this golden item`,
					`Gate: ${fieldData.gate}`,
					`Heat: ${row.heat.toFixed(3)} · share of runs passing`,
				].join("\n");
				return `<tr data-golden-id="${esc(row.golden.id)}"><th scope="row" class="matrix-raw-golden"><span class="matrix-raw-golden-value" data-heat="${row.heat.toFixed(3)}" style="--heat:${row.heat.toFixed(3)}; --heat-hue:${(row.heat * 120).toFixed(1)}" title="${esc(rowTooltip)}"><span class="matrix-raw-golden-main mono">${esc(goldenText)}</span><span class="matrix-raw-formula">${esc(rowSummary)}</span></span></th>${cells}</tr>`;
			})
			.join("\n");
		const runOnly = runOnlyFields.find(
			(candidate) => candidate.field === fieldData.field,
		);
		return `<section class="matrix-data-field matrix-golden-field" data-field="${esc(fieldData.field)}"><div class="matrix-panel-heading"><div><h2>${esc(matrixFieldLabel(fieldData.field))}</h2><p>match against golden: ${esc(fieldData.rule)}</p></div><span class="kv">${rows.length} golden items · ${rows.reduce((sum, row) => sum + row.passed, 0)}/${rows.length * doneCount} passed</span></div><div class="matrix-data-table-wrap"><table class="du-table du-table-sm matrix-data-table matrix-golden-values-table" data-field="${esc(fieldData.field)}"><thead><tr><th scope="col" class="matrix-raw-golden">golden</th>${headers}</tr></thead><tbody>${rowsHtml || `<tr><td colspan="${runs.rows.length + 1}"><span class="kv">No golden items match this filter.</span></td></tr>`}</tbody></table></div>${runOnly && runOnly.total > 0 ? `<div class="matrix-raw-run-only"><h3>Run-only values</h3><p class="kv">Values from run clusters outside the golden reference.</p>${rawValuesTable(runOnly, " matrix-golden-run-only")}</div>` : ""}</section>`;
	};
	const partitionEntitiesTable = (): string => {
		if (!partitionReport) return "";
		if (partitionReport.status === "not_applicable") {
			return `<div class="du-alert du-alert-info">Partition comparison is not applicable for this report.</div>`;
		}
		if (partitionReport.status === "measurement_error") {
			return `<div class="du-alert du-alert-error">Partition measurement error; inspect the Partition tab for ${partitionReport.errors.length} explicit errors.</div>`;
		}
		const rows = visiblePartitionEntities
			.map((entity) => {
				const entityUrl = `${matrixUrl}/entity/${encodeURIComponent(entity.entityId)}/fragment`;
				const pairUrl = `${matrixUrl}/pair/${encodeURIComponent(entity.worstPair.aRunId)}/${encodeURIComponent(entity.worstPair.bRunId)}/fragment`;
				const pairLabel = `${partitionRunLabel(entity.worstPair.aRunId, runs.rows)} ↔ ${partitionRunLabel(entity.worstPair.bRunId, runs.rows)}`;
				return `<tr><th scope="row" class="matrix-data-item mono">${partitionEntityObjectHtml(`<a href="${esc(entityUrl)}" data-drawer-url="${esc(entityUrl)}" data-drawer-title="Entity ${esc(entity.entityId)}" title="${esc(entity.entityId)}">${esc(entity.entityId)}</a>`, entity.fields)}</th><td>${matrixScoreBar(entity.meanJaccard)}</td><td>${matrixScoreBar(entity.minJaccard)}</td><td>${entity.exactNeighborhoodAllRuns ? '<span class="du-badge du-badge-sm du-badge-success">exact</span>' : '<span class="kv">—</span>'}</td><td><a href="${esc(pairUrl)}" data-drawer-url="${esc(pairUrl)}" data-drawer-title="Pair ${esc(pairLabel)}">${esc(pairLabel)} · J ${entity.worstPair.jaccard.toFixed(2)}</a> ${partitionEntityChips(entity.worstPair.added, "+")} ${partitionEntityChips(entity.worstPair.removed, "−")}</td></tr>`;
			})
			.join("\n");
		return `<section class="matrix-data-field"><div class="matrix-panel-heading"><div><h2>Co-membership</h2><p>Jaccard overlap of each entity's neighbor set across completed runs.</p></div><span class="kv">${visiblePartitionEntities.length} entities</span></div><div class="matrix-data-table-wrap"><table class="du-table du-table-sm matrix-data-table matrix-co-membership-table"><thead><tr><th scope="col" class="matrix-data-item">${clusterSortLink("entity", "Entity")}</th><th>${clusterSortLink("mean", "Mean J")}</th><th>${clusterSortLink("min", "Min J")}</th><th>Exact</th><th>Worst pair</th></tr></thead><tbody>${rows || '<tr><td colspan="5"><span class="kv">No entities match this filter.</span></td></tr>'}</tbody></table></div></section>`;
	};
	const tablesHtml =
		activeView === "clusters"
			? partitionEntitiesTable()
			: compareFields.length === 0
				? '<div class="du-alert du-alert-info">No declarative comparison fields configured.</div>'
				: activeView === "values"
					? rawValueTotal === 0
						? '<div class="du-alert du-alert-info">No values match this filter.</div>'
						: hasGoldenReference
							? goldenFields.map(goldenFieldTable).join("\n")
							: activeGroupBy === "strict"
								? strictValuesTable()
								: rawFields.map(rawFieldTable).join("\n")
					: visibleItems.length === 0
						? '<div class="du-alert du-alert-info">No items match this filter.</div>'
						: selectedFields.map(fieldTable).join("\n");
	const probeId = String(runs.rows[0]?.probe_id ?? reportState.stored.probeId);
	const reportStateHtml = matrixReportStateHtml(
		matrixId,
		reportState.state,
		reportState.stored.computedAt,
	);
	const fieldTabs = [
		["issues", "Issues"],
		["runs", "Runs"],
		["fields", "Fields"],
		["workflow", "Workflow"],
	] as Array<
		readonly ["issues" | "runs" | "fields" | "partition" | "workflow", string]
	>;
	if (partitionReport) fieldTabs.splice(3, 0, ["partition", "Partition"]);
	const tabs = fieldTabs
		.map(([value, label]) => {
			const href = value === "issues" ? matrixUrl : `${matrixUrl}?tab=${value}`;
			return `<a href="${esc(href)}" class="du-tab" role="tab" aria-selected="false">${label}</a>`;
		})
		.join("");
	const body = `<div class="matrix-page matrix-fields-data-page"><nav class="du-breadcrumbs matrix-breadcrumb" aria-label="Breadcrumb"><ul><li><a href="/probes/${encodeURIComponent(probeId)}">${esc(probeId)}</a></li><li><a href="${matrixUrl}">stability</a></li><li aria-current="page">fields data</li></ul></nav><header class="matrix-header"><div class="matrix-header-main"><h1>Fields data by run</h1><div class="matrix-id"><span class="mono">${esc(matrixId)}</span>${reportStateHtml}</div></div><div class="matrix-header-meta"><strong>${runs.rows.length} runs</strong><a href="${matrixUrl}">← Stability matrix</a></div></header><main class="matrix-fields-data-main"><div class="du-tabs du-tabs-lift matrix-tabs" role="tablist" aria-label="Stability sections">${tabs}<a href="${esc(pagePath)}" class="du-tab du-tab-active" role="tab" aria-selected="true">Data by run</a></div><section class="matrix-tab-panel">${controlsHtml}${tablesHtml}</section></main></div>`;
	return page(
		`matrix fields ${matrixId}`,
		body,
		runs.rows.some((run) => runPresentation(String(run.status)).live),
		chrome,
	);
}

const RUN_GOLDEN_EMBEDDING_CACHE_LIMIT = 2000;
const runGoldenEmbeddingCache = new Map<string, Promise<number[]>>();

function cachedRunGoldenEmbedder(
	base: Embedder | undefined,
): Embedder | undefined {
	if (!base) return undefined;
	const model =
		"model" in base ? String(base.model) : contentHash(base.toString());
	const cached = async (texts: string[]): Promise<number[][]> => {
		if (texts.length === 0) return [];
		const prefix = `${model}:`;
		const results = texts.map((text) => {
			const key = `${prefix}${text}`;
			const cached = runGoldenEmbeddingCache.get(key);
			return cached ? { key, cached } : { key, text, cached: undefined };
		});
		const missing = results.filter(
			(entry): entry is { key: string; text: string; cached: undefined } =>
				entry.cached === undefined,
		);
		if (missing.length > 0) {
			const keys = missing.map((entry) => entry.key);
			const batchPromise = base(missing.map((entry) => entry.text)).then(
				(vectors) => {
					if (vectors.length !== missing.length) {
						throw new RuntimeValidationError(
							`embedder returned ${vectors.length} vectors for ${missing.length} texts`,
						);
					}
					return vectors;
				},
			);
			for (const [index, key] of keys.entries()) {
				const vectorPromise = batchPromise.then((vectors) => {
					const vector = vectors[index];
					if (!vector) {
						throw new RuntimeValidationError(
							"embedder returned a missing vector",
						);
					}
					return vector;
				});
				runGoldenEmbeddingCache.set(key, vectorPromise);
				if (runGoldenEmbeddingCache.size > RUN_GOLDEN_EMBEDDING_CACHE_LIMIT) {
					const oldest = runGoldenEmbeddingCache.keys().next().value;
					if (oldest) runGoldenEmbeddingCache.delete(oldest);
				}
			}
			batchPromise.catch(() => {
				for (const key of keys) runGoldenEmbeddingCache.delete(key);
			});
		}
		return Promise.all(
			results.map((entry) => {
				const cached = entry.cached ?? runGoldenEmbeddingCache.get(entry.key);
				if (!cached) {
					throw new RuntimeValidationError("embedding cache entry is missing");
				}
				return cached;
			}),
		);
	};
	// Keep the model label visible to the derive (embeddingModel in the DTO).
	return "model" in base
		? Object.assign(cached, { model: base.model })
		: cached;
}

function runGoldenFieldValueText(value: unknown): string {
	if (value === undefined || value === null) return "—";
	if (typeof value === "string") return value;
	if (Array.isArray(value))
		return value.map((entry) => runGoldenFieldValueText(entry)).join(", ");
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

async function renderRunGolden(
	client: Client,
	run: RunRow,
	probes:
		| Map<string, { definition: import("./runtime").ProbeDefinition }>
		| undefined,
	embedder: Embedder | undefined,
	view: { selfUrl: string; fields?: string[] },
): Promise<{ tab: string; side: string } | ""> {
	const derived = await deriveRunGoldenComparison({
		client,
		runId: run.run_id,
		probeId: run.probe_id,
		probes,
		embedder,
	});
	// Without a golden binding (or a rule to compare with) there is no tab at
	// all — never a disabled control (owner 2026-11-21).
	if (
		derived.status === "no_probe" ||
		derived.status === "no_golden_binding" ||
		derived.status === "no_stability_spec"
	) {
		return "";
	}
	if (derived.status !== "ok") {
		const tone =
			derived.status === "no_embedder"
				? "warning"
				: derived.status === "itemize_error"
					? "error"
					: "info";
		return {
			tab: `<div class="du-alert du-alert-${tone}">${esc(derived.message)}</div>`,
			side: "",
		};
	}
	const cmp = derived.comparison;
	// Persisted report state (owner 2026-11-24): same mechanics as the matrix —
	// Fresh/Stale/Not computed badge + explicit deterministic Recompute action
	// (endpoint from the persisted run-golden lane; never an LLM run). A stale
	// mark means the save is shown because a recompute is impossible right now.
	const reportStateStrip = reportStateHtml({
		state: derived.reportState,
		computedAt: derived.computedAt,
		recomputeUrl: "/ui-actions/run-golden-recompute",
		recomputeFields: {
			runId: run.run_id,
			back: `/runs/${encodeURIComponent(run.run_id)}?tab=golden`,
		},
	});
	// Composite ("features") field declarations from the probe spec — for the
	// rich per-feature rule text on coverage cards (DTO carries only the kind).
	const goldenCompareRules = (() => {
		const spec = probes?.get(run.probe_id)?.definition.stability;
		return spec ? resolveCompareRules(spec) : undefined;
	})();
	// Field chips (?fields=name,group): the table decomposes values per selected
	// field; the per-field cards always cover every declared field. The field
	// list comes from the same derive (spec compare rules) — no literals.
	const allFieldNames = cmp.fields.map((field) => field.field);
	const requestedFields = new Set(view.fields ?? []);
	const selectedFields =
		view.fields === undefined
			? allFieldNames
			: allFieldNames.filter((field) => requestedFields.has(field));
	const effectiveFields =
		selectedFields.length === 0 ? allFieldNames : selectedFields;
	const goldenFieldsQuery = new URLSearchParams(
		view.selfUrl.split("?")[1] ?? "",
	);
	goldenFieldsQuery.set("tab", "golden");
	const fieldsHref = (fields: string[]): string => {
		const query = new URLSearchParams(goldenFieldsQuery);
		if (fields.length === 0 || fields.length === allFieldNames.length)
			query.delete("fields");
		else query.set("fields", fields.join(","));
		const serialized = query.toString();
		return `/runs/${run.run_id}${serialized ? `?${serialized}` : ""}`;
	};
	const fieldChip = (field: string): string => {
		const active = effectiveFields.includes(field);
		const next = active
			? effectiveFields.filter((entry) => entry !== field)
			: [...effectiveFields, field];
		return `<a href="${esc(fieldsHref(next))}" class="du-btn du-btn-xs du-join-item${active ? " du-btn-active" : ""}" aria-pressed="${active}">${esc(matrixFieldLabel(field))}</a>`;
	};
	const fieldChipsRow =
		allFieldNames.length > 1
			? `<div class="matrix-data-filter-row"><span>Fields</span><span class="du-join"><a href="${esc(fieldsHref(allFieldNames))}" class="du-btn du-btn-xs du-join-item${effectiveFields.length === allFieldNames.length ? " du-btn-active" : ""}" aria-pressed="${effectiveFields.length === allFieldNames.length}">All</a>${allFieldNames.map(fieldChip).join("")}</span></div>`
			: "";
	const goldenTargets = probes?.get(run.probe_id)?.definition.golden?.targets;
	const { total } = { total: cmp.totals.golden };
	const { matched, missing } = cmp.totals;
	const runOnlyCount = cmp.totals.runOnlyClusters;
	const linked = cmp.totals.runOnlyLinked;
	const coverageRate = total === 0 ? 0 : matched / total;
	const missingRate = total === 0 ? 0 : missing / total;
	const ratioTone = (
		value: number,
		threshold?: number,
	): "success" | "warning" | "error" => {
		const passMin = threshold ?? 0.99;
		const warnMin = threshold !== undefined ? threshold * 0.8 : 0.8;
		return value >= passMin
			? "success"
			: value >= warnMin
				? "warning"
				: "error";
	};
	const rowIndexByGoldenId = new Map<string, number>();
	cmp.rows.forEach((row, index) => {
		if (!rowIndexByGoldenId.has(row.goldenId))
			rowIndexByGoldenId.set(row.goldenId, index);
	});
	const firstMissingIndex = cmp.rows.findIndex((row) => !row.matched);

	const coverageKpi = `<section class="matrix-kpi"><div class="matrix-kpi-label">${matrixTerm("Golden coverage", "Share of golden reference items found in this run under the full probe rule: every compare field must pass against the same run item.")}</div><div class="matrix-kpi-value"><span class="mono">${matched}/${total}</span> <span>matched</span></div>${matrixMeter(coverageRate, ratioTone(coverageRate, goldenTargets?.recall), `Golden coverage ${matrixPercent(coverageRate)}`)}<div class="matrix-kpi-secondary">${missing} missing · full probe rule${cmp.embeddingModel ? ` · embeddings: ${esc(cmp.embeddingModel)}` : ""}</div></section>`;
	const missingKpi = `<section class="matrix-kpi"><div class="matrix-kpi-label">${matrixTerm("Missing from run", "Golden items with no run item passing the full probe rule. Each missing row shows its nearest run candidate and the fields that failed.")}</div><div class="matrix-kpi-value"><span class="mono">${missing}</span> <span>golden items</span></div>${matrixMeter(missingRate, missing === 0 ? "success" : missingRate > 0.2 ? "error" : "warning", `Missing from run: ${missing} of ${total} golden items`)}<div class="matrix-kpi-secondary">${missing === 0 ? "every golden item is found in this run" : `no run item passes the full rule for them · <a href="#run-golden-row-${firstMissingIndex}">first missing ↓</a>`}</div></section>`;
	const runOnlyKpi = `<section class="matrix-kpi"><div class="matrix-kpi-label">${matrixTerm("Run-only items", "Item clusters found in this run that no golden item fully matches.")}</div><div class="matrix-kpi-value"><span class="mono">${runOnlyCount}</span> <span>clusters</span></div>${matrixMeter(runOnlyCount === 0 ? 0 : linked / runOnlyCount, linked > 0 ? "warning" : "neutral", `${linked} of ${runOnlyCount} run-only clusters are nearest candidates of missing golden rows`)}<div class="matrix-kpi-secondary">${runOnlyCount === 0 ? "every run cluster matches golden" : `${linked} of ${runOnlyCount} are nearest candidates of missing golden rows — likely near-misses, not new items`}</div></section>`;
	const partition = cmp.partition;
	const partitionKpi =
		partition?.status === "ok"
			? `<section class="matrix-kpi"><div class="matrix-kpi-label">${matrixTerm("Cluster agreement", "Adjusted Rand index between this run's partition and the golden partition. 1 means identical co-membership; 0 means no agreement beyond chance.")}</div><div class="matrix-kpi-value"><span class="mono">${partition.ari.toFixed(3)}</span> <span>ARI vs golden</span></div>${matrixMeter(partition.ari, ratioTone(partition.ari, goldenTargets?.ari), `Partition ARI ${partition.ari.toFixed(3)}`)}<div class="matrix-kpi-secondary">${matrixTerm(`F1 ${partition.f1.toFixed(3)}`, "Pairwise F1 over co-membership pairs, run vs golden: how precisely and completely this run groups the same entities together.")} · universe ${partition.universeSize} · run ${partition.runClusters} vs golden ${partition.goldenClusters} clusters</div></section>`
			: "";
	const kpisHtml = `<div class="matrix-kpis cols-${partitionKpi ? 4 : 3}">${coverageKpi}${missingKpi}${runOnlyKpi}${partitionKpi}</div>`;

	const worstMissing = Math.max(0, ...cmp.fields.map((field) => field.missing));
	// Field coverage lives in the run page's right sidebar, ABOVE Metadata
	// (owner 2026-11-24): same card pattern as the matrix per-field stability
	// panel, so it stays visible while the golden items table scrolls.
	const coverageSideHtml =
		cmp.fields.length === 0
			? ""
			: `<div class="matrix-side-fields"><div class="matrix-side-fields-heading"><h3>Field coverage</h3><span class="kv">${matched}/${total} matched</span></div><div class="matrix-side-fields-list">${cmp.fields
					.map((field) => {
						const rate = total === 0 ? 0 : field.passed / total;
						const isWeakest =
							field.missing > 0 && field.missing === worstMissing;
						const missingItems = field.missingGoldenIds
							.map((goldenId) => {
								const rowIndex = rowIndexByGoldenId.get(goldenId);
								const row =
									rowIndex === undefined ? undefined : cmp.rows[rowIndex];
								if (row === undefined || rowIndex === undefined) return "";
								const scoreEntry = row.fieldScores.find(
									(entry) => entry.field === field.field,
								);
								const note =
									row.candidateText === null
										? "no candidate in run"
										: scoreEntry && !scoreEntry.passed
											? `score ${scoreEntry.score.toFixed(3)} < ${scoreEntry.threshold} vs «${row.candidateText}»`
											: `candidate «${row.candidateText}»`;
								return `<a href="#run-golden-row-${rowIndex}" class="run-golden-missing-item"><span class="mono">${esc(row.goldenText)}</span><span class="kv">${esc(note)}</span></a>`;
							})
							.join("");
						const missingBlock =
							field.missing === 0
								? '<p class="matrix-side-field-rule">All golden items pass this field.</p>'
								: detailsBlock(
										`Missing golden items · ${field.missing}`,
										`<div class="run-golden-missing-list">${missingItems}</div>`,
									);
						return `<article class="matrix-side-field${isWeakest ? " is-weakest" : ""}"><div class="matrix-side-field-head"><span class="matrix-side-field-title">${matrixTerm(matrixFieldLabel(field.field), `Field ${field.field}: ${field.passed} of ${total} golden items have a run candidate passing the rule.`)}</span>${isWeakest ? '<span class="matrix-side-field-weakest">weakest</span>' : ""}<strong class="matrix-side-field-presence${isWeakest ? " is-weakest" : ""}">${matrixTerm(`${field.passed}/${total}`, `${field.passed} of ${total} golden items pass the ${field.field} rule; ${field.missing} are missing.`)}</strong></div><div class="matrix-side-field-agreement-label">${matrixTerm(`${matrixPercent(rate)} of golden items pass`, `Of ${total} golden reference items, ${field.passed} have a run candidate whose ${field.field} passes the rule; ${field.missing} do not.`)}</div>${matrixMeter(rate, isWeakest ? "warning" : "info", `${field.field}: ${field.passed}/${total} golden items pass`)}<div class="matrix-side-field-rule">${matrixTerm(matrixRuleDisplay(goldenCompareRules?.[field.field], field.type, field.threshold, undefined), `Field rule as declared: ${field.type} · threshold ${field.threshold}`)}</div>${missingBlock}</article>`;
					})
					.join("\n")}</div></div>`;

	const valueParts = (fields: Record<string, unknown> | null): string =>
		fields === null
			? '<span class="kv">—</span>'
			: itemFieldPartsHtml(fields, { onlyFields: effectiveFields });
	const rowsHtml = cmp.rows
		.map((row, rowIndex) => {
			const fieldChips = row.fieldScores
				.filter((entry) => effectiveFields.includes(entry.field))
				.map((entry) => {
					const isComposite = (() => {
						const declaration = goldenCompareRules?.[entry.field];
						return (
							declaration !== undefined &&
							resolveFieldRule(declaration).type === "features"
						);
					})();
					return `<span class="du-badge du-badge-sm ${entry.passed ? "du-badge-success" : "du-badge-warning"}" title="${esc(`${entry.field}: score ${entry.score.toFixed(3)} · threshold ${entry.threshold}${entry.notApplicable ? " · n/a" : ""}${isComposite ? " · AND-gate over extracted features; score = weakest feature" : ""}`)}">${esc(entry.field)} ${entry.passed ? "✓" : "×"}</span>`;
				})
				.join("");
			const candidatePrefix =
				row.candidateText === null
					? ""
					: row.matched
						? ""
						: row.candidateRunOnlyIndex === null
							? '<span class="matrix-data-nearest" aria-label="Nearest candidate">~</span>'
							: `<a class="matrix-data-nearest-link" href="#run-only-${row.candidateRunOnlyIndex}" title="Nearest candidate · it sits in run-only because the failed fields block the match"><span class="matrix-data-nearest" aria-label="Nearest candidate">~</span></a>`;
			const candidateCell =
				row.candidateText === null
					? '<span class="kv">—</span>'
					: `<span class="matrix-data-value" title="${esc(row.candidateText)}">${candidatePrefix}<span class="run-golden-value-parts">${valueParts(row.candidateFields)}</span></span>${!row.matched && row.candidateRunOnlyIndex !== null ? `<a class="du-badge du-badge-sm du-badge-outline" href="#run-only-${row.candidateRunOnlyIndex}">in run-only ↓</a>` : ""}`;
			const nearestTip =
				row.nearestScore === null
					? ""
					: ` · nearest score ${row.nearestScore.toFixed(3)}`;
			return `<tr id="run-golden-row-${rowIndex}" data-golden-id="${esc(row.goldenId)}"${row.matched ? "" : ' class="is-missing"'}><th scope="row" class="matrix-raw-golden"><span class="matrix-raw-golden-main mono" title="${esc(row.goldenText)}">${esc(row.goldenText)}</span></th><td><span class="run-golden-value-parts">${valueParts(row.goldenFields)}</span></td><td>${candidateCell}</td><td><div class="run-golden-fields">${fieldChips || '<span class="kv">id equality</span>'}</div></td><td><span class="du-badge du-badge-sm ${row.matched ? "du-badge-success" : "du-badge-warning"}" title="${esc(row.matched ? "Full probe rule passed" : `No full match${nearestTip}`)}">${row.matched ? "matched" : "missing"}</span></td></tr>`;
		})
		.join("\n");

	const runOnlyHtml =
		cmp.runOnly.length === 0
			? '<div class="du-alert du-alert-info">No run-only items; every run cluster matches golden.</div>'
			: `<div class="matrix-raw-run-only"><h3>Run-only items</h3><p class="kv">Present in this run but absent from the golden reference. ${linked > 0 ? `${linked} of ${cmp.runOnly.length} are nearest candidates of missing golden rows — check the diagnosis before treating them as new.` : "None is a nearest candidate of a missing golden row — all are genuinely new."}</p><div class="matrix-data-table-wrap"><table class="du-table du-table-sm matrix-data-table"><thead><tr><th>item</th><th>count</th><th>diagnosis</th></tr></thead><tbody>${cmp.runOnly
					.map((cluster, index) => {
						const diagnosis =
							cluster.nearestOf.length === 0
								? '<span class="kv">— genuinely new</span>'
								: cluster.nearestOf
										.map((link) => {
											const rowIndex = rowIndexByGoldenId.get(link.goldenId);
											const failed = link.failedFields
												.map(
													(entry) =>
														`${entry.field} ${entry.score.toFixed(3)} < ${entry.threshold}`,
												)
												.join(" · ");
											const tip = `nearest of missing golden · kernel score ${link.score.toFixed(3)}${failed ? ` · failed: ${failed}` : ""}`;
											const label = `↳ missing «${esc(link.goldenText)}» (${link.score.toFixed(3)})`;
											return rowIndex === undefined
												? `<span class="run-golden-nearest" title="${esc(tip)}">${label}</span>`
												: `<a class="run-golden-nearest" href="#run-golden-row-${rowIndex}" title="${esc(tip)}">${label}</a>`;
										})
										.join("");
						return `<tr id="run-only-${index}"><td class="mono">${esc(cluster.text)}</td><td><span class="du-badge du-badge-sm du-badge-neutral">${cluster.count}</span></td><td>${diagnosis}</td></tr>`;
					})
					.join("\n")}</tbody></table></div></div>`;

	const partitionAlert =
		partition !== null && partition.status !== "ok"
			? `<div class="du-alert du-alert-${partition.status === "measurement_error" ? "error" : "info"}"><strong>Partition vs golden:</strong> ${esc(partition.message)}${partition.status === "measurement_error" ? `<ul class="run-golden-partition-errors">${partition.errors.map((error) => `<li><span class="mono">${esc(error.code)}</span>${error.entityId ? ` <span class="mono">${esc(error.entityId)}</span>` : ""} — ${esc(error.message)}</li>`).join("")}</ul>` : ""}</div>`
			: "";
	const partitionDetail =
		partition?.status === "ok"
			? (() => {
					// Headline answers (owner 2026-11-24): which matched entities
					// sit in a different group vs golden, and which are missing.
					// The co-membership neighbor diff stays as the drill-down.
					const missingInRun = partition.missing.filter(
						(entry) => entry.missingIn === "run",
					).length;
					const missingInGolden = partition.missing.filter(
						(entry) => entry.missingIn === "golden",
					).length;
					const movedTable =
						partition.moved.length === 0
							? '<p class="kv">Every shared entity keeps the same group in run and golden.</p>'
							: `<div class="matrix-data-table-wrap"><table class="du-table du-table-sm matrix-data-table partition-moved-table"><thead><tr><th>Entity</th><th>Group in run</th><th>Group in golden</th></tr></thead><tbody>${partition.moved
									.map(
										(entry) =>
											`<tr><td class="partition-moved-entity">${partitionEntityObjectHtml(`<span class="mono">${esc(entry.entityId)}</span>`, entry.fields)}</td><td><span class="partition-group-name mono">${esc(entry.runCluster)}</span></td><td><span class="partition-group-name mono">${esc(entry.goldenCluster)}</span></td></tr>`,
									)
									.join("")}</tbody></table></div>`;
					const missingTable =
						partition.missing.length === 0
							? '<p class="kv">No missing entities: run and golden cover the same partition universe.</p>'
							: `<div class="matrix-data-table-wrap"><table class="du-table du-table-sm matrix-data-table partition-missing-table"><thead><tr><th>Entity</th><th>Missing in</th><th>Group on the other side</th></tr></thead><tbody>${partition.missing
									.map(
										(entry) =>
											`<tr><td class="partition-moved-entity">${partitionEntityObjectHtml(`<span class="mono">${esc(entry.entityId)}</span>`, entry.fields)}</td><td><span class="du-badge du-badge-sm ${entry.missingIn === "run" ? "du-badge-warning" : "du-badge-neutral"}">${entry.missingIn === "run" ? "run" : "golden"}</span></td><td><span class="mono">${esc(entry.presentCluster)}</span></td></tr>`,
									)
									.join("")}</tbody></table></div>`;
					const worst = partition.entities.filter(
						(entity) => entity.jaccard < 1,
					);
					const worstHtml = worst
						.map(
							(entity) =>
								`<div class="run-golden-missing-item">${partitionEntityObjectHtml(`<span class="mono">${esc(entity.entityId)}</span>`, entity.fields)}<span class="kv">jaccard ${entity.jaccard.toFixed(3)}${entity.goldenOnlyNeighbors.length > 0 ? ` · only in golden: ${esc(entity.goldenOnlyNeighbors.join(", "))}` : ""}${entity.runOnlyNeighbors.length > 0 ? ` · only in run: ${esc(entity.runOnlyNeighbors.join(", "))}` : ""}</span></div>`,
						)
						.join("");
					const drillDown = detailsBlock(
						`Technical drill-down: changed neighbors (co-membership) · ${worst.length}`,
						`<p class="kv">${matrixTerm(`co-membership mean ${partition.meanEntityJaccard.toFixed(3)} / min ${partition.minEntityJaccard.toFixed(3)}`, "Per-entity Jaccard overlap of cluster neighbors, run vs golden: mean and minimum across the universe.")}${partition.degenerate ? " · degenerate partition side (all-singleton or one-cluster)" : ""}</p>${worst.length === 0 ? '<p class="kv">Every entity has identical co-membership in run and golden.</p>' : `<div class="run-golden-missing-list">${worstHtml}</div>`}`,
					);
					return `<div class="matrix-panel-heading"><div><h2>Cluster agreement detail</h2><p>Where this run's grouping differs from the golden partition. Moved and missing entities explain the ARI; the neighbor diff is the technical layer under them.</p></div><span class="kv">${partition.moved.length} moved · ${missingInRun} missing in run · ${missingInGolden} missing in golden</span></div><h3 class="subsec">Matched entities in different groups · ${partition.moved.length}</h3>${movedTable}<h3 class="subsec">Missing entities · ${partition.missing.length}</h3>${missingTable}${drillDown}`;
				})()
			: "";

	// The single-column grid wrapper is load-bearing: .run-tabs sizes its
	// label tracks as max-content, and a spanning tab panel feeds its
	// min-content into them. Without a minmax(0,…) track between the wide
	// tables and the panel, the whole tab grid balloons past the viewport.
	const tab = `<div class="run-golden-layout">${reportStateStrip}${kpisHtml}${partitionAlert}${partitionDetail}<div class="matrix-panel-heading"><div><h2>Golden items</h2><p>Every golden reference item against this run, decomposed per selected field; missing rows show the nearest run candidate with the fields that failed.</p></div><span class="kv">${matched}/${total} matched</span></div>${fieldChipsRow}<div class="matrix-data-table-wrap"><table class="du-table du-table-sm matrix-data-table matrix-golden-values-table"><thead><tr><th scope="col" class="matrix-raw-golden">golden</th><th>golden values</th><th>run values</th><th>field checks</th><th>state</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>${runOnlyHtml}</div>`;
	const side = coverageSideHtml
		? `<aside class="run-golden-side matrix-side-panel">${coverageSideHtml}</aside>`
		: "";
	return { tab, side };
}

async function runPage(
	client: Client,
	run: RunRow,
	options: {
		view?: "compact" | "full";
		json?: "raw" | "tree";
		chrome?: { prefs: Prefs; selfUrl: string };
		actions?: UiRunController;
		probes?: Map<string, { definition: import("./runtime").ProbeDefinition }>;
		stabilityEmbedder?: Embedder;
	} = {},
): Promise<string> {
	const view = options.view ?? "compact";
	const jsonMode = options.json ?? "raw";
	const openAll = view === "full";
	// io mode is local to the run page and stored in the query string, not prefs.
	// compact stays the default to keep initial page weight minimal.
	const selfUrl = options.chrome?.selfUrl ?? "";
	const ioQuery = new URLSearchParams(selfUrl.split("?")[1] ?? "").get("io");
	const ioMode =
		ioQuery === "output" || ioQuery === "input" ? ioQuery : "compact";
	const ioToggleUrl = (mode: "compact" | "output" | "input"): string => {
		const query = new URLSearchParams(selfUrl.split("?")[1] ?? "");
		query.set("io", mode);
		return `?${query}`;
	};
	const ioModeButton = (
		mode: "compact" | "output" | "input",
		label: string,
	): string =>
		`<a href="${ioToggleUrl(mode)}" class="du-btn du-btn-xs du-join-item${ioMode === mode ? " du-btn-active" : ""}">${label}</a>`;
	const ioToggle = `<div class="run-io-toggle"><span class="kv">step io</span><span class="du-join">${ioModeButton("compact", "compact")}${ioModeButton("output", "output")}${ioModeButton("input", "input")}</span></div>`;
	// Mode-aware detailsBlock: expanded by default in full view.
	const db = (summary: string, content: string, open = false): string =>
		detailsBlock(summary, content, openAll || open);
	const jb = (value: unknown, maxLength = 200_000): string =>
		jsonBlock(value, maxLength, jsonMode);
	const attemptFullColumns = `attempt_id, step_row_id, stage, item_key, agent_name,
		model_requested, model_observed, attempt_seq, status,
		input_json, prompt, model_messages, raw_output,
		parsed_output, finish_reason, error, error_details_json, usage_json, duration_ms`;
	const attemptColumns = openAll
		? attemptFullColumns
		: `attempt_id, step_row_id, stage, item_key, agent_name,
			model_requested, model_observed, attempt_seq, status, finish_reason,
			usage_json, duration_ms, LENGTH(prompt) AS prompt_chars`;
	const [
		inputRow,
		metrics,
		checks,
		notes,
		steps,
		attempts,
		failedAttemptDetails,
		artifacts,
		def,
		events,
		retryEvents,
	] = await Promise.all([
		client.execute({
			sql: "SELECT input_json FROM run_inputs WHERE run_id = ?",
			args: [run.run_id],
		}),
		client.execute({
			sql: "SELECT name, value_json FROM metrics WHERE run_id = ? ORDER BY rowid",
			args: [run.run_id],
		}),
		client.execute({
			sql: "SELECT name, status, details_json FROM checks WHERE run_id = ? ORDER BY created_at",
			args: [run.run_id],
		}),
		client.execute({
			sql: "SELECT kind, text, created_at FROM run_notes WHERE run_id = ? ORDER BY created_at",
			args: [run.run_id],
		}),
		client.execute({
			sql: `SELECT step_row_id, step_id, step_type, name, parent_step_row_id,
				         status, input_json, output_json, error, started_at, finished_at
				      FROM steps WHERE run_id = ? ORDER BY started_at`,
			args: [run.run_id],
		}),
		client.execute({
			sql: `SELECT ${attemptColumns}
				      FROM attempts WHERE run_id = ?
				      ORDER BY started_at, attempt_seq`,
			args: [run.run_id],
		}),
		openAll
			? Promise.resolve({ rows: [] })
			: client.execute({
					sql: `SELECT ${attemptFullColumns}
						      FROM attempts WHERE run_id = ? AND status = ?
						      ORDER BY started_at, attempt_seq LIMIT 50`,
					args: [run.run_id, ATTEMPT_STATUSES[2]],
				}),
		client.execute({
			sql: "SELECT name, json FROM artifacts WHERE run_id = ? ORDER BY name",
			args: [run.run_id],
		}),
		client.execute({
			sql: "SELECT content_json, graph_json FROM definitions WHERE hash = ?",
			args: [run.probe_hash],
		}),
		client.execute({
			sql: "SELECT type, payload_json, created_at FROM run_events WHERE run_id = ? ORDER BY event_id LIMIT 500",
			args: [run.run_id],
		}),
		client.execute({
			sql: "SELECT type, payload_json, created_at FROM run_events WHERE run_id = ? AND type = 'llm_retry' ORDER BY event_id",
			args: [run.run_id],
		}),
	]);

	const live = runPresentation(run.status).live;
	const duration =
		run.finished_at && run.started_at
			? `${((new Date(run.finished_at).getTime() - new Date(run.started_at).getTime()) / 1000).toFixed(1)}s`
			: "—";
	const stats = tryParse(run.stats_json) as
		| {
				attempts?: {
					total?: number;
					ok?: number;
					error?: number;
					runaway?: number;
				};
				usage?: { inputTokens?: number; outputTokens?: number };
		  }
		| undefined;

	// Run cost is the sum of provider-reported costs (OpenRouter raw.cost).
	const totalCost = sumCosts(
		attempts.rows.map((attempt) => costOfUsage(attempt.usage_json)),
	);
	const variant = tryParse(run.variant_json) as
		| Record<string, unknown>
		| undefined;
	const matrixRep =
		typeof variant?.rep === "number" || typeof variant?.rep === "string"
			? ` · rep ${esc(variant.rep)}`
			: "";
	const model = run.model_requested ?? "—";
	const modelTail = model.split("/").pop() ?? model;
	const metadataRows: Array<[string, string]> = [
		["run", `<span class="mono">${esc(run.run_id)}</span>`],
		...(run.workflow_execution_id
			? ([
					[
						"workflow execution",
						`<span class="mono" title="${esc(run.workflow_execution_id)}">${esc(run.workflow_execution_id)}</span>`,
					],
				] as Array<[string, string]>)
			: []),
		...(run.resumed_from
			? ([
					[
						"resumed from",
						`<a class="mono" href="/runs/${encodeURIComponent(run.resumed_from)}">${esc(run.resumed_from)}</a>`,
					],
					[
						"replay from step",
						`<span class="mono">${esc(run.replay_from_step ?? "unknown")}</span>`,
					],
					[
						"restored history",
						'<span class="kv">Restored steps are not new executions; inspect the source run.</span>',
					],
				] as Array<[string, string]>)
			: []),
		["kind", esc(run.kind)],
		[
			"hash",
			`<span class="mono" title="${esc(run.probe_hash)}">${esc(short(run.probe_hash))}</span>`,
		],
		[
			"model",
			`<span class="mono" title="${esc(model)}">${esc(modelTail)}</span>`,
		],
		["dataset", datasetLink(run.dataset_ref)],
		...(run.variant_json
			? ([
					[
						"variant",
						`<a href="/runs/${run.run_id}/variant/fragment" data-drawer-url="/runs/${run.run_id}/variant/fragment" data-drawer-title="Run variant ${esc(short(String(run.run_id)))}" class="mono" title="${esc(run.variant_json)}">${esc(compactMetricValue(variant))}</a>`,
					],
				] as Array<[string, string]>)
			: []),
		...(run.matrix_id
			? ([
					[
						"matrix",
						`<a class="mono" href="/matrix/${encodeURIComponent(run.matrix_id)}">${esc(run.matrix_id)}</a>`,
					],
				] as Array<[string, string]>)
			: []),
		[
			"files",
			`<a href="/runs/${run.run_id}/file/input">input.json</a> · <a href="/runs/${run.run_id}/file/result">result.json</a>`,
		],
		[
			"timing",
			`<span title="${esc(run.started_at)}">${esc(fmtDate(run.started_at))} · ${esc(fmtTime(run.started_at))} UTC</span> · <span class="mono">${duration}</span>`,
		],
	];
	const metadataHtml = `<dl class="run-metadata-list">${metadataRows
		.map(([key, value]) => `<div><dt>${esc(key)}</dt><dd>${value}</dd></div>`)
		.join("")}</dl>`;

	// previous done run of the same probe for quick compare
	const previous = await client.execute({
		sql: `SELECT run_id, probe_hash FROM runs
		      WHERE probe_id = ? AND status = 'done' AND run_id != ? AND started_at < ?
		      ORDER BY started_at DESC LIMIT 1`,
		args: [run.probe_id, run.run_id, run.started_at],
	});
	const prevRunId = previous.rows[0] ? String(previous.rows[0].run_id) : null;
	const prevProbeHash = previous.rows[0]
		? String(previous.rows[0].probe_hash ?? "")
		: "";
	const compareLink = prevRunId
		? `<a class="du-btn du-btn-primary run-compare" href="/compare?a=${prevRunId}&b=${run.run_id}">Compare previous <span class="mono">${short(prevRunId)}</span></a>`
		: "";
	const replayState = await readDurableReplayState(
		client,
		run as unknown as Record<string, unknown>,
	);
	const controlsHtml = options.actions
		? runActions(
				run as unknown as Record<string, unknown>,
				options.actions,
				options.chrome?.selfUrl ?? `/runs/${encodeURIComponent(run.run_id)}`,
				true,
				replayState,
			)
		: "";

	// Previous run data for KPI deltas and inline diffs (steps, input, result).
	const [prevSteps, prevInput, prevArtifacts, prevMetrics, prevDef] = prevRunId
		? await Promise.all([
				client.execute({
					sql: "SELECT step_id, status, input_json, output_json FROM steps WHERE run_id = ?",
					args: [prevRunId],
				}),
				client.execute({
					sql: "SELECT input_json FROM run_inputs WHERE run_id = ?",
					args: [prevRunId],
				}),
				client.execute({
					sql: "SELECT name, json FROM artifacts WHERE run_id = ?",
					args: [prevRunId],
				}),
				client.execute({
					sql: "SELECT name, value_json FROM metrics WHERE run_id = ? ORDER BY rowid",
					args: [prevRunId],
				}),
				prevProbeHash && prevProbeHash !== run.probe_hash
					? client.execute({
							sql: "SELECT content_json FROM definitions WHERE hash = ?",
							args: [prevProbeHash],
						})
					: Promise.resolve({ rows: [] }),
			])
		: [{ rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }];
	const prevStepsById = new Map(
		prevSteps.rows.map((row) => [String(row.step_id), row]),
	);
	const prevResult = tryParse(
		prevArtifacts.rows.find((row) => row.name === "result")?.json,
	);
	// Inline diff: compact mode renders counter badges only; full mode renders
	// expanded diffs directly on the run page without leaving the view.
	const runSearchParams = new URLSearchParams(selfUrl.split("?")[1] ?? "");
	const showAllDiffs = runSearchParams.get("all") === "1";
	const STEP_DIFF_CAP = showAllDiffs ? Number.MAX_SAFE_INTEGER : 60;
	const showAllDiffsHref = (() => {
		const base =
			selfUrl.split("?")[0] || `/runs/${encodeURIComponent(run.run_id)}`;
		const next = new URLSearchParams(runSearchParams);
		next.set("all", "1");
		return `${base}?${next.toString()}`;
	})();
	const inlineDiffBlock = (
		before: unknown,
		after: unknown,
		tag = "",
	): { label: string; html: string } => {
		const entries = diffJsonLimited(before, after, STEP_DIFF_CAP);
		if (!prevRunId) return { label: "", html: "" };
		if (entries.length === 0) {
			return {
				label: ` <span class="kv d0">Δ${tag} 0</span>`,
				html: openAll ? '<div class="kv">Δ no changes</div>' : "",
			};
		}
		return {
			label: ` <span class="run-delta">Δ${tag} ${entries.length}</span>`,
			html: openAll
				? db(
						`diff vs ${short(prevRunId)} · ${entries.length} changes`,
						renderDiff(entries, STEP_DIFF_CAP, jsonMode, showAllDiffsHref),
						entries.length <= 10,
					)
				: "",
		};
	};

	const runContractMetrics = parseContractMetrics(
		tryParse(def.rows[0]?.content_json),
	);
	const prevContractMetrics =
		prevProbeHash && prevProbeHash !== run.probe_hash
			? (parseContractMetrics(tryParse(prevDef.rows[0]?.content_json)) ??
				runContractMetrics)
			: runContractMetrics;
	const runMetricMap = new Map(
		metrics.rows.map((row) => [String(row.name), tryParse(row.value_json)]),
	);
	const prevMetricMap = new Map(
		prevMetrics.rows.map((row) => [String(row.name), tryParse(row.value_json)]),
	);
	const primaryHeadline = headlineForRunMetrics(
		runMetricMap,
		runContractMetrics,
	);
	const prevHeadline = headlineForRunMetrics(
		prevMetricMap,
		prevContractMetrics,
	);
	const primaryDelta =
		primaryHeadline.value !== undefined &&
		prevHeadline.value !== undefined &&
		prevHeadline.source === primaryHeadline.source
			? primaryHeadline.value - prevHeadline.value
			: undefined;
	const primarySecondary =
		prevRunId && primaryDelta !== undefined
			? `<span class="run-kpi-delta">${fmtSignedNumber(primaryDelta)} vs ${short(prevRunId)}</span>`
			: prevRunId
				? `previous ${short(prevRunId)}`
				: "no previous run";
	const totalChecks = checks.rows.length;
	const passedChecks = checks.rows.filter(
		(row) => row.status === "passed",
	).length;
	const attemptsSecondary =
		totalChecks > 0
			? `${passedChecks}/${totalChecks} checks passed`
			: `${stats?.attempts?.ok ?? 0}/${stats?.attempts?.total ?? attempts.rows.length} ok`;
	const primaryDisplay =
		primaryHeadline.value !== undefined
			? fmtNumber(primaryHeadline.value)
			: primaryHeadline.rawValue !== undefined
				? compactMetricValue(primaryHeadline.rawValue)
				: "—";
	const kpiHtml = `<div class="run-kpi-strip" aria-label="Run summary">
<section class="run-kpi"><div class="run-kpi-label">${esc(primaryHeadline.label)}</div><div class="run-kpi-value mono">${esc(primaryDisplay)}</div><div class="run-kpi-secondary">${primarySecondary}</div></section>
<section class="run-kpi"><div class="run-kpi-label">attempts</div><div class="run-kpi-value mono">${stats?.attempts?.total ?? attempts.rows.length}</div><div class="run-kpi-secondary">${esc(attemptsSecondary)}${(stats?.attempts?.runaway ?? 0) > 0 ? ` · runaway ${stats?.attempts?.runaway}` : ""}</div></section>
<section class="run-kpi"><div class="run-kpi-label">duration</div><div class="run-kpi-value mono">${duration}</div><div class="run-kpi-secondary">${live ? "in progress" : "wall time"}</div></section>
<section class="run-kpi"><div class="run-kpi-label">cost</div><div class="run-kpi-value mono">${totalCost.total > 0 ? fmtCost(totalCost.total) : "—"}</div><div class="run-kpi-secondary mono">${(stats?.usage?.inputTokens ?? 0).toLocaleString()} → ${(stats?.usage?.outputTokens ?? 0).toLocaleString()} tokens</div></section>
</div>`;

	const additionalMetrics = metrics.rows.filter(
		(row) => row.name !== primaryHeadline.rootName,
	);
	const metricsHtml =
		additionalMetrics.length === 0
			? '<p class="kv">No additional metrics.</p>'
			: `<table class="du-table du-table-sm"><tbody>${additionalMetrics
					.map((row) => {
						const value = tryParse(row.value_json);
						const compact = compactMetricValue(value);
						const full = compact.endsWith("…") ? db("full", jb(value)) : "";
						return `<tr><th>${esc(row.name)}</th><td><span class="mono">${esc(compact)}</span>${full}</td></tr>`;
					})
					.join("\n")}</tbody></table>`;

	const checksHtml =
		checks.rows.length === 0
			? '<p class="kv">No checks.</p>'
			: `<table class="du-table du-table-sm"><tbody>${checks.rows
					.map(
						(row) =>
							`<tr><th>${esc(row.name)}</th><td>${badge(String(row.status))}</td><td>${row.details_json ? db("details", jb(tryParse(row.details_json))) : '<span class="kv">—</span>'}</td></tr>`,
					)
					.join("\n")}</tbody></table>`;

	const latestHumanNote = [...notes.rows]
		.reverse()
		.find((row) => row.kind === NOTE_KINDS[1]);
	const latestHumanNoteHtml = latestHumanNote
		? `<section class="run-latest-note"><div class="run-latest-note-label">Latest note</div><p>${esc(latestHumanNote.text)}</p><time class="kv" datetime="${esc(String(latestHumanNote.created_at))}">${esc(fmtDateTime(latestHumanNote.created_at))} UTC</time></section>`
		: "";
	const notesHtml =
		notes.rows.length === 0
			? '<p class="empty-box">No notes.</p>'
			: `<div class="run-notes-list">${notes.rows
					.map(
						(row) =>
							`<div class="note ${esc(String(row.kind))}"><span class="du-badge du-badge-xs du-badge-neutral">${esc(row.kind)}</span> <time class="kv note-time" datetime="${esc(String(row.created_at))}">${esc(fmtDateTime(row.created_at))} UTC</time><p>${esc(row.text)}</p></div>`,
					)
					.join("\n")}</div>`;

	// steps with nested attempts
	const attemptsByStep = new Map<string, typeof attempts.rows>();
	const orphanAttempts: typeof attempts.rows = [];
	// Fallback link: foreach-item steps have step_id "stage[itemKey]" while
	// attempts carry stage+item_key — correlate them when step_row_id is NULL.
	const stepByStageItem = new Map<string, string>();
	for (const step of steps.rows) {
		const match = /^(.+)\[(.+)\]$/.exec(String(step.step_id));
		if (match) {
			stepByStageItem.set(`${match[1]}${match[2]}`, String(step.step_row_id));
		}
	}
	for (const attempt of attempts.rows) {
		const direct = attempt.step_row_id ? String(attempt.step_row_id) : null;
		const inferred = stepByStageItem.get(
			`${attempt.stage ?? ""}${attempt.item_key ?? ""}`,
		);
		const key = direct ?? inferred ?? null;
		if (key) {
			const list = attemptsByStep.get(key) ?? [];
			list.push(attempt);
			attemptsByStep.set(key, list);
		} else {
			orphanAttempts.push(attempt);
		}
	}

	// Graph node statuses and anchors derived from recorded run steps.
	const anchorId = stepAnchor;
	const statusPriority = (status: string) =>
		status === "error"
			? 3
			: status === "running"
				? 2
				: status === "success"
					? 1
					: 0;
	const nodeStatuses = new Map<string, NodeStatus>();
	const nodeAnchors = new Map<string, string>();
	for (const step of steps.rows) {
		const stepId = String(step.step_id);
		const bracket = stepId.indexOf("[");
		const nodeId = bracket >= 0 ? stepId.slice(0, bracket) : stepId;
		const existing = nodeStatuses.get(nodeId);
		const status = String(step.status);
		const stepAttemptCount =
			attemptsByStep.get(String(step.step_row_id))?.length ?? 0;
		nodeStatuses.set(nodeId, {
			status:
				!existing || statusPriority(status) > statusPriority(existing.status)
					? status
					: existing.status,
			attempts: (existing?.attempts ?? 0) + stepAttemptCount,
		});
		if (!nodeAnchors.has(nodeId)) nodeAnchors.set(nodeId, anchorId(stepId));
	}
	const graphDef = tryParse(def.rows[0]?.graph_json) as
		| { nodes?: GraphNode[] }
		| undefined;
	const graphHtml = renderGraphSvg(graphDef, {
		statuses: nodeStatuses,
		anchors: nodeAnchors,
	});
	// Probe schema for this run: workflow I/O + inferences/agents/validators.
	const runDefContent = tryParse(def.rows[0]?.content_json) as
		| DefinitionContent
		| undefined;
	const schemaHtml =
		renderWorkflowIo(runDefContent?.workflow, jsonMode, openAll) +
		renderInferences(runDefContent?.inferences, jsonMode, openAll);
	// Allowed sets recorded for this run (journal events).
	const allowedByAttempt = new Map<string, Record<string, string[]>>();
	for (const row of events.rows) {
		if (row.type !== "allowed_sets") continue;
		const payload = tryParse(row.payload_json) as
			| {
					stage?: string | null;
					itemKey?: string | null;
					sets?: Record<string, string[]>;
			  }
			| undefined;
		if (!payload?.sets) continue;
		allowedByAttempt.set(
			`${payload.stage ?? ""}|${payload.itemKey ?? ""}`,
			payload.sets,
		);
	}

	const roundInfoByAttempt = attemptRoundInfoById(
		attempts.rows,
		retryEvents.rows,
	);
	const renderAttempt = (attempt: Record<string, unknown>): string =>
		renderAttemptHtml(
			attempt,
			String(run.run_id),
			allowedByAttempt.get(`${attempt.stage ?? ""}|${attempt.item_key ?? ""}`),
			{ jsonMode, openAll, idPrefix: "run" },
			roundInfoByAttempt.get(String(attempt.attempt_id)),
		);
	const renderCompactAttempt = (attempt: Record<string, unknown>): string =>
		renderAttemptCompactHtml(
			attempt,
			String(run.run_id),
			roundInfoByAttempt.get(String(attempt.attempt_id)),
		);
	const renderRunAttempt = openAll ? renderAttempt : renderCompactAttempt;
	const attemptPromptChars = (attempt: Record<string, unknown>): number =>
		openAll
			? attempt.prompt != null
				? String(attempt.prompt).length
				: 0
			: Number(attempt.prompt_chars ?? 0);

	const stepSummary = (input: {
		status: string;
		stepId: string;
		type: string;
		attemptCount: number;
		promptChars: number;
		cost: number;
		deltas: string;
		extra?: string;
	}): string =>
		`<span class="run-step-summary">${runStepStatus(input.status)}<span class="run-step-name"><span class="mono">${esc(input.stepId)}</span>${input.extra ?? ""}</span><span class="run-step-type kv">${esc(input.type)}</span><span class="mono num">${input.attemptCount}</span><span class="mono num">${input.promptChars > 0 ? input.promptChars.toLocaleString() : "—"}</span><span class="mono num">${input.cost > 0 ? fmtCost(input.cost) : "—"}</span><span class="run-step-deltas">${input.deltas || '<span class="kv">—</span>'}</span></span>`;
	const stepAttemptsFor = (step: (typeof steps.rows)[number]) =>
		attemptsByStep.get(String(step.step_row_id)) ?? [];
	const stepNeedsAttention = (step: (typeof steps.rows)[number]): boolean =>
		String(step.status) === STEP_STATUSES[2] ||
		stepAttemptsFor(step).some((attempt) => {
			const status = String(attempt.status);
			return status === ATTEMPT_STATUSES[2] || status === ATTEMPT_STATUSES[3];
		});
	const renderStep = (step: (typeof steps.rows)[number]): string => {
		const stepAttempts = stepAttemptsFor(step);
		const promptChars = stepAttempts.reduce(
			(sum, attempt) => sum + attemptPromptChars(attempt),
			0,
		);
		const stepCost = sumCosts(
			stepAttempts.map((attempt) => costOfUsage(attempt.usage_json)),
		);
		const prevStep = prevStepsById.get(String(step.step_id));
		const inputDiff =
			prevRunId && prevStep
				? inlineDiffBlock(
						tryParse(prevStep.input_json),
						tryParse(step.input_json),
						"in",
					)
				: { label: "", html: "" };
		const outputDiff =
			prevRunId && prevStep
				? inlineDiffBlock(
						tryParse(prevStep.output_json),
						tryParse(step.output_json),
						"out",
					)
				: { label: "", html: "" };
		const newStepLabel =
			prevRunId && !prevStep
				? ' <span class="du-badge du-badge-xs du-badge-info">new</span>'
				: "";
		const inputContent =
			step.input_json != null
				? ioMode === "input"
					? `<div class="run-step-io">${ioChip("input")}<div class="cell-io-scroll">${stepIoHtml(step.input_json, String(run.run_id), String(step.step_id), "input", jsonMode)}</div></div>`
					: db(
							ioChip("input"),
							ioMode === "output"
								? flatJson(tryParse(step.input_json))
								: jb(tryParse(step.input_json), openAll ? 200_000 : 4_000),
						)
				: "";
		const outputContent =
			step.output_json != null
				? ioMode === "output"
					? `<div class="run-step-io">${ioChip("output")}<div class="cell-io-scroll">${stepIoHtml(step.output_json, String(run.run_id), String(step.step_id), "output", jsonMode)}</div></div>`
					: db(
							ioChip("output"),
							ioMode === "input"
								? flatJson(tryParse(step.output_json))
								: jb(tryParse(step.output_json), openAll ? 200_000 : 4_000),
						)
				: "";
		const fragmentUrl = `/runs/${run.run_id}/step/${encodeURIComponent(String(step.step_id))}/fragment`;
		const controls = stepActions(
			run as unknown as Record<string, unknown>,
			String(step.step_id),
			String(step.status),
			graphDef,
			replayState,
			options.actions,
			`${selfUrl || `/runs/${encodeURIComponent(run.run_id)}`}#${stepAnchor(String(step.step_id))}`,
		);
		const inner = [
			`<div class="step-detail-actions"><a href="${fragmentUrl}" data-drawer-url="${fragmentUrl}" data-drawer-title="Step ${esc(step.step_id)}" class="du-btn du-btn-xs du-btn-ghost">${!openAll && stepAttempts.length > 0 ? `Open step + ${stepAttempts.length} ${stepAttempts.length === 1 ? "attempt" : "attempts"} ⇱` : "Open step in drawer ⇱"}</a>${controls}</div>`,
			inputDiff.html,
			outputDiff.html,
			inputContent,
			outputContent,
			step.error != null
				? `<pre class="diff-del">${esc(step.error)}</pre>`
				: "",
			...stepAttempts.map(renderRunAttempt),
		].join("\n");
		const summary = stepSummary({
			status: String(step.status),
			stepId: String(step.step_id),
			type: String(step.name ?? step.step_type),
			attemptCount: stepAttempts.length,
			promptChars,
			cost: stepCost.total,
			deltas: `${inputDiff.label}${outputDiff.label}`,
			extra: newStepLabel,
		});
		const anchor = anchorId(String(step.step_id));
		return ioMode === "compact"
			? `<div class="step" id="${anchor}">${db(summary, `<div class="step-body">${inner}</div>`, stepNeedsAttention(step))}</div>`
			: `<section class="step step-open" id="${anchor}"><div class="step-head">${summary}</div><div class="step-body">${inner}</div></section>`;
	};

	type RunStep = (typeof steps.rows)[number];
	const stepGroups: Array<{ base: string | null; steps: RunStep[] }> = [];
	for (const step of steps.rows) {
		const base = /^(.+)\[batch-\d+\]$/.exec(String(step.step_id))?.[1] ?? null;
		const last = stepGroups.at(-1);
		if (base && last?.base === base) last.steps.push(step);
		else stepGroups.push({ base, steps: [step] });
	}
	const renderedSteps = stepGroups
		.map((group) => {
			if (!group.base || group.steps.length === 1)
				return renderStep(group.steps[0]);
			const groupAttempts = group.steps.flatMap(stepAttemptsFor);
			const promptChars = groupAttempts.reduce(
				(sum, attempt) => sum + attemptPromptChars(attempt),
				0,
			);
			const groupCost = sumCosts(
				groupAttempts.map((attempt) => costOfUsage(attempt.usage_json)),
			);
			const attention = group.steps.some(stepNeedsAttention);
			const status = attention
				? (group.steps.find((step) => String(step.status) === STEP_STATUSES[2])
						?.status ?? ATTEMPT_STATUSES[3])
				: group.steps[0].status;
			const deltaCount = (field: "input_json" | "output_json"): number =>
				group.steps.reduce((sum, step) => {
					const previousStep = prevStepsById.get(String(step.step_id));
					return (
						sum +
						(prevRunId && previousStep
							? diffJsonLimited(
									tryParse(previousStep[field]),
									tryParse(step[field]),
									STEP_DIFF_CAP,
								).length
							: 0)
					);
				}, 0);
			const deltas = prevRunId
				? `<span class="${deltaCount("input_json") > 0 ? "run-delta" : "kv d0"}">Δin ${deltaCount("input_json")}</span> <span class="${deltaCount("output_json") > 0 ? "run-delta" : "kv d0"}">Δout ${deltaCount("output_json")}</span>`
				: "";
			const summary = stepSummary({
				status: String(status),
				stepId: group.base,
				type: `${group.steps.length} batches`,
				attemptCount: groupAttempts.length,
				promptChars,
				cost: groupCost.total,
				deltas,
			});
			return `<details class="du-collapse du-collapse-arrow run-batch-group"${openAll || attention ? " open" : ""}><summary class="du-collapse-title">${summary}</summary><div class="du-collapse-content"><div class="run-batch-children">${group.steps.map(renderStep).join("\n")}</div></div></details>`;
		})
		.join("\n");
	const stepsHeader = `<div class="run-step-columns" aria-hidden="true"><span></span><span>step</span><span>type</span><span class="num">attempts</span><span class="num">prompt chars</span><span class="num">cost</span><span>Δin / Δout</span></div>`;
	const removedSteps = prevRunId
		? [...prevStepsById.keys()].filter(
				(id) => !steps.rows.some((step) => String(step.step_id) === id),
			)
		: [];
	const stepsHtml =
		steps.rows.length === 0 && orphanAttempts.length === 0
			? '<p class="empty-box">No steps.</p>'
			: `${steps.rows.length > 0 ? `<div class="run-steps-list">${stepsHeader}${renderedSteps}</div>` : ""}
${orphanAttempts.length > 0 ? `<h2 class="run-section-title">Attempts outside steps</h2>${orphanAttempts.map(renderRunAttempt).join("\n")}` : ""}
${removedSteps.length > 0 ? `<div class="card diff-del">Steps missing from this run: ${removedSteps.map(esc).join(", ")}</div>` : ""}`;

	const resultArtifact = artifacts.rows.find((row) => row.name === "result");
	const resultHtml = resultArtifact
		? `<div class="run-artifact-meta kv">${String(resultArtifact.json).length.toLocaleString()} chars · <a href="/runs/${run.run_id}/file/result">result.json</a></div>${jb(tryParse(resultArtifact.json))}`
		: '<p class="empty-box">No result artifact (has the run finished?).</p>';
	const goldenFieldsParam = new URLSearchParams(selfUrl.split("?")[1] ?? "")
		.get("fields")
		?.split(",")
		.map((field) => field.trim())
		.filter((field) => field.length > 0);
	const golden = await renderRunGolden(
		client,
		run,
		options.probes,
		cachedRunGoldenEmbedder(options.stabilityEmbedder),
		{ selfUrl, fields: goldenFieldsParam },
	);
	const goldenHtml = golden === "" ? "" : golden.tab;
	// Field coverage leads the run sidebar, above Metadata (owner 2026-11-24).
	const goldenSideHtml = golden === "" ? "" : golden.side;
	// Deep-linkable tabs (?tab=golden) so golden field chips survive a reload;
	// an unavailable tab falls back to steps (never a dead link).
	const requestedTab = new URLSearchParams(selfUrl.split("?")[1] ?? "").get(
		"tab",
	);
	const goldenTabAvailable = goldenHtml !== "";
	const activeRunTab =
		requestedTab === "result" ||
		requestedTab === "input" ||
		requestedTab === "events" ||
		(requestedTab === "golden" && goldenTabAvailable)
			? requestedTab
			: "steps";
	const tabChecked = (tab: string): string =>
		activeRunTab === tab ? " checked" : "";

	const inputHtml = inputRow.rows[0]
		? `<div class="run-artifact-meta kv">${String(inputRow.rows[0].input_json).length.toLocaleString()} chars · <a href="/runs/${run.run_id}/file/input">input.json</a></div>${jb(tryParse(inputRow.rows[0].input_json))}`
		: '<p class="empty-box">No input recorded.</p>';

	// Inline diffs of input and result against the previous run.
	const inputDiff = inlineDiffBlock(
		tryParse(prevInput.rows[0]?.input_json),
		tryParse(inputRow.rows[0]?.input_json),
	);
	const resultDiff = inlineDiffBlock(
		prevResult,
		tryParse(resultArtifact?.json),
	);
	const diffLine = (diff: { label: string; html: string }): string =>
		prevRunId && diff.label
			? `<div class="diff-line"><span class="kv">vs ${short(prevRunId)}:</span>${diff.label}</div>${diff.html}`
			: "";

	const datasetHtml = await datasetSection(run.dataset_ref, openAll, jsonMode);

	const policyHtml = run.resolved_policy_json
		? `<section class="run-section"><h2 class="run-section-title">Resolved policy</h2>${jb(tryParse(run.resolved_policy_json))}</section>`
		: "";
	const eventsHtml =
		events.rows.length === 0
			? '<p class="empty-box">No events.</p>'
			: `<div class="run-artifact-meta kv">${events.rows.length} events${events.rows.length === 500 ? " · first 500 shown" : ""}</div>${pre(
					events.rows
						.map(
							(row) =>
								`${String(row.created_at)}  ${String(row.type)}  ${String(row.payload_json).slice(0, 240)}`,
						)
						.join("\n"),
				)}`;

	// Surface physical run errors in one banner at the top so failed items and
	// their root causes are immediately visible (2026-11-20).
	const failedAttempts = openAll
		? attempts.rows.filter(
				(attempt) => String(attempt.status) === ATTEMPT_STATUSES[2],
			)
		: failedAttemptDetails.rows;
	const failedAttemptCount = openAll
		? failedAttempts.length
		: attempts.rows.filter(
				(attempt) => String(attempt.status) === ATTEMPT_STATUSES[2],
			).length;
	const errorsHtml =
		failedAttemptCount === 0 && !run.error
			? ""
			: `<div class="du-alert du-alert-error run-errors" role="alert"><div class="run-errors-content"><div class="run-errors-title">Run errors${failedAttemptCount > 0 ? ` · ${failedAttemptCount}` : ""}</div>${run.error ? `<div class="run-error">${esc(run.error)}</div>` : ""}${failedAttempts
					.map((attempt) => {
						const details = tryParse(attempt.error_details_json) as
							| { class?: string; statusCode?: number; responseBody?: string }
							| undefined;
						const attemptFragment = `/runs/${run.run_id}/attempt/${encodeURIComponent(String(attempt.attempt_id))}/fragment`;
						return `<div class="run-error"><a href="${attemptFragment}" data-drawer-url="${attemptFragment}" data-drawer-title="Attempt ${esc(attempt.attempt_id)}">${badge(String(attempt.status))}</a> <span class="mono">${esc(attempt.item_key ?? "")}</span>${details?.class ? ` <span class="du-badge du-badge-sm du-badge-error mono">${esc(details.class)}</span>` : ""}${details?.statusCode ? ` <span class="kv">HTTP ${details.statusCode}</span>` : ""} <span>${esc(String(attempt.error ?? ""))}</span>${
							details?.responseBody
								? db("responseBody", pre(details.responseBody, 60_000))
								: ""
						}</div>`;
					})
					.join(
						"",
					)}${failedAttemptCount > failedAttempts.length ? `<p class="kv">Showing the first ${failedAttempts.length} failed attempts. Open a step to inspect the rest.</p>` : ""}</div></div>`;

	const body = `
<div class="run-page">
<header class="run-header">
<div class="run-header-main"><div class="run-title-row"><h1>Run <span class="mono">${esc(short(run.run_id))}</span></h1>${badge(run.status)}</div>
<div class="run-subtitle"><a href="/probes/${encodeURIComponent(run.probe_id)}">${esc(run.probe_id)}</a>${run.matrix_id ? `<span class="run-subtitle-sep">·</span><a href="/matrix/${encodeURIComponent(run.matrix_id)}">${esc(run.matrix_id)}</a><span>${matrixRep}</span>` : ""}<span class="run-subtitle-sep">·</span><span>started <time datetime="${esc(run.started_at)}" title="${esc(run.started_at)}">${esc(fmtDate(run.started_at))} · ${esc(fmtTime(run.started_at))} UTC</time></span></div></div>
<div class="run-header-actions">${controlsHtml}${compareLink}</div>
</header>
${errorsHtml}
${kpiHtml}
${latestHumanNoteHtml}
<div class="run-workspace">
<div class="du-tabs du-tabs-box run-tabs">
<div class="run-tab"><input class="run-tab-input" type="radio" id="run-tab-steps" name="run-main-tab"${tabChecked("steps")}><label class="du-tab run-tab-label" for="run-tab-steps">Steps</label><section class="run-tab-panel" aria-label="Steps">
<div class="run-panel-heading"><h2 class="run-section-title" id="steps">Steps</h2>${ioToggle}</div>
<div class="run-steps-grid run-steps-${ioMode}">${stepsHtml}</div>
</section></div>
<div class="run-tab"><input class="run-tab-input" type="radio" id="run-tab-result" name="run-main-tab"${tabChecked("result")}><label class="du-tab run-tab-label" for="run-tab-result">Result</label><section class="run-tab-panel" aria-label="Result">
<section class="run-section"><div class="run-panel-heading"><h2 class="run-section-title">Result</h2></div>${diffLine(resultDiff)}${resultHtml}</section>
<div class="run-result-details"><section class="run-subcard"><h2 class="run-section-title">Metrics</h2>${metricsHtml}</section><section class="run-subcard"><h2 class="run-section-title">Checks</h2>${checksHtml}</section></div>
</section></div>
${
	goldenHtml
		? `<div class="run-tab"><input class="run-tab-input" type="radio" id="run-tab-golden" name="run-main-tab"${tabChecked("golden")}><label class="du-tab run-tab-label" for="run-tab-golden">Golden</label><section class="run-tab-panel" aria-label="Golden comparison">
<section class="run-section"><div class="run-panel-heading"><h2 class="run-section-title">Golden</h2><span class="kv">single-run comparison against the bound reference</span></div>${goldenHtml}</section>
</section></div>`
		: ""
}
<div class="run-tab"><input class="run-tab-input" type="radio" id="run-tab-input" name="run-main-tab"${tabChecked("input")}><label class="du-tab run-tab-label" for="run-tab-input">Input &amp; files</label><section class="run-tab-panel" aria-label="Input and files">
<section class="run-section"><h2 class="run-section-title">Input</h2>${diffLine(inputDiff)}${inputHtml}</section>
<section class="run-section"><h2 class="run-section-title">Dataset</h2>${datasetHtml}</section>
<section class="run-section"><h2 class="run-section-title">Workflow schema</h2>${schemaHtml}</section>
</section></div>
<div class="run-tab"><input class="run-tab-input" type="radio" id="run-tab-events" name="run-main-tab"${tabChecked("events")}><label class="du-tab run-tab-label" for="run-tab-events">Events &amp; policy</label><section class="run-tab-panel" aria-label="Events and policy">
<section class="run-section"><h2 class="run-section-title">Notes</h2>${notesHtml}</section>
<section class="run-section"><h2 class="run-section-title">Events</h2>${eventsHtml}</section>
${policyHtml}
</section></div>
</div>
<aside class="run-sidebar">
${goldenSideHtml}<section class="run-side-card"><h2 class="run-section-title">Metadata</h2>${metadataHtml}</section>
<section class="run-side-card run-workflow"><h2 class="run-section-title">Workflow</h2><div class="run-workflow-graph">${graphHtml}</div></section>
</aside>
</div>
</div>`;
	return page(`run ${short(run.run_id)}`, body, live, options.chrome);
}

// ---------- compare ----------

function flattenNumbers(
	value: unknown,
	prefix: string,
	out: Map<string, number>,
): void {
	if (typeof value === "number" && Number.isFinite(value)) {
		out.set(prefix, value);
		return;
	}
	if (Array.isArray(value)) {
		value.forEach((item, index) =>
			flattenNumbers(item, `${prefix}.${index}`, out),
		);
		return;
	}
	if (value && typeof value === "object") {
		for (const [key, child] of Object.entries(value)) {
			flattenNumbers(child, `${prefix}.${key}`, out);
		}
	}
}

async function comparePage(
	client: Client,
	aArg: string,
	bArg: string | undefined,
	chrome: { prefs: Prefs; selfUrl: string } = {
		prefs: DEFAULT_PREFS,
		selfUrl: "/",
	},
): Promise<string> {
	const a = await resolveRun(client, aArg);
	if (!a)
		return page(
			"compare",
			`<h1>Run not found</h1><p>«${esc(aArg)}» does not resolve uniquely.</p>`,
		);
	if (!bArg) {
		// step 1: choose B among other runs of the same probe
		const selectionParams = new URLSearchParams(
			chrome.selfUrl.split("?")[1] ?? "",
		);
		const candidateQuery = (selectionParams.get("q") ?? "").trim();
		const showAllCandidates = selectionParams.get("candidates") === "all";
		const conditions = ["r.probe_id = ?", "r.run_id != ?"];
		const args = [a.probe_id, a.run_id];
		if (candidateQuery) {
			conditions.push(`(
				instr(lower(r.run_id), lower(?)) > 0 OR
				instr(lower(r.probe_hash), lower(?)) > 0 OR
				instr(lower(COALESCE(r.model_requested, '')), lower(?)) > 0
			)`);
			args.push(candidateQuery, candidateQuery, candidateQuery);
		}
		const where = conditions.join(" AND ");
		const [others, candidateCount] = await Promise.all([
			client.execute({
				sql: `SELECT r.run_id, r.probe_id, r.kind, r.status, r.probe_hash,
				             r.model_requested, r.started_at
				      FROM runs r WHERE ${where}
				      ORDER BY r.started_at DESC${showAllCandidates ? "" : " LIMIT 50"}`,
				args,
			}),
			client.execute({
				sql: `SELECT COUNT(*) AS total FROM runs r WHERE ${where}`,
				args,
			}),
		]);
		const candidateTotal = Number(candidateCount.rows[0]?.total ?? 0);
		const candidateUrl = (all: boolean): string => {
			const params = new URLSearchParams({ a: a.run_id });
			if (candidateQuery) params.set("q", candidateQuery);
			if (all) params.set("candidates", "all");
			return `/compare?${params}`;
		};
		const candidateNote = showAllCandidates
			? candidateTotal > 50
				? `<p class="list-limit-note">Showing all ${candidateTotal} candidates. <a href="${esc(candidateUrl(false))}">Show latest 50</a>.</p>`
				: ""
			: candidateTotal > others.rows.length
				? `<p class="list-limit-note">Showing the latest ${others.rows.length} of ${candidateTotal} candidates. <a href="${esc(candidateUrl(true))}">Show all</a>.</p>`
				: "";
		const candidateTools = `<div class="compare-candidate-tools"><form class="catalog-search" action="/compare" method="get" role="search"><input type="hidden" name="a" value="${esc(a.run_id)}"><label class="sr-only" for="compare-candidate-search">Search runs to compare</label><input id="compare-candidate-search" type="search" name="q" value="${esc(candidateQuery)}" class="du-input du-input-sm" placeholder="Run, hash or model" autocomplete="off"><button type="submit" class="du-btn du-btn-sm">Search</button></form><span class="kv">${candidateTotal} matching</span>${candidateQuery ? `<a href="/compare?a=${encodeURIComponent(a.run_id)}">Clear search</a>` : ""}</div>${candidateNote}`;
		const body = `
<div class="cmp">
<h1>Compare: select the second run</h1>
<div class="cmp-probe mono"><a href="/probes/${encodeURIComponent(a.probe_id)}">${esc(a.probe_id)}</a></div>
<div class="cmp-header"><div class="cmp-run-panels"><div class="cmp-run-panel"><div class="cmp-run-panel-head"><span class="cmp-run-tag">A</span><a class="cmp-run-link mono" href="/runs/${a.run_id}" title="${esc(a.run_id)}">${esc(short(a.run_id))}</a>${badge(a.status)}</div><div class="cmp-run-panel-meta"><span>started <span class="mono">${esc(a.started_at)}</span></span><span>hash <span class="mono">${esc(short(a.probe_hash))}</span></span></div></div></div></div>
${candidateTools}
${
	others.rows.length === 0
		? `<div class="cmp-empty"><span class="cmp-empty-ic">○</span>${candidateQuery ? `No runs match “${esc(candidateQuery)}”.` : "No other runs for this probe — nothing to compare."}</div>`
		: `<div class="cmp-pick-wrap"><table class="cmp-pick du-table du-table-sm du-table-zebra"><thead><tr><th>run</th><th>kind</th><th>status</th><th>hash</th><th>model</th><th>started</th><th></th></tr></thead><tbody>
${others.rows
	.map((row) => {
		const rowId = String(row.run_id);
		const href = `/compare?a=${encodeURIComponent(a.run_id)}&b=${encodeURIComponent(rowId)}`;
		const sameHash = row.probe_hash === a.probe_hash;
		return `<tr class="cmp-pick-row" data-compare-url="${esc(href)}">
<td class="mono"><a href="/runs/${encodeURIComponent(rowId)}" title="Open run ${esc(rowId)}">${esc(short(rowId))}</a></td>
<td>${badge(String(row.kind))}</td>
<td>${badge(String(row.status))}</td>
<td><span class="mono">${esc(short(String(row.probe_hash)))}</span><span class="hash-state du-badge du-badge-sm ${sameHash ? "du-badge-success" : "du-badge-warning"}">${sameHash ? "same hash" : "different hash"}</span></td>
<td class="mono">${esc(row.model_requested ?? "—")}</td>
<td class="ts">${esc(row.started_at)}</td>
<td><a class="cmp-pick-go" href="${esc(href)}">compare →</a></td>
</tr>`;
	})
	.join("\n")}
</tbody></table></div>`
}
</div>`;
		return page("compare — select B", body, false, chrome);
	}
	const b = await resolveRun(client, bArg);
	if (!b)
		return page(
			"compare",
			`<h1>Run not found</h1><p>«${esc(bArg)}» does not resolve uniquely.</p>`,
		);

	const [
		metricsA,
		metricsB,
		checksA,
		checksB,
		artifactsA,
		artifactsB,
		defA,
		defB,
		stepsA,
		stepsB,
	] = await Promise.all([
		client.execute({
			sql: "SELECT name, value_json FROM metrics WHERE run_id = ?",
			args: [a.run_id],
		}),
		client.execute({
			sql: "SELECT name, value_json FROM metrics WHERE run_id = ?",
			args: [b.run_id],
		}),
		client.execute({
			sql: "SELECT name, status FROM checks WHERE run_id = ?",
			args: [a.run_id],
		}),
		client.execute({
			sql: "SELECT name, status FROM checks WHERE run_id = ?",
			args: [b.run_id],
		}),
		client.execute({
			sql: "SELECT name, json FROM artifacts WHERE run_id = ?",
			args: [a.run_id],
		}),
		client.execute({
			sql: "SELECT name, json FROM artifacts WHERE run_id = ?",
			args: [b.run_id],
		}),
		client.execute({
			sql: "SELECT content_json FROM definitions WHERE hash = ?",
			args: [a.probe_hash],
		}),
		client.execute({
			sql: "SELECT content_json FROM definitions WHERE hash = ?",
			args: [b.probe_hash],
		}),
		client.execute({
			sql: "SELECT step_id, status, input_json, output_json FROM steps WHERE run_id = ? ORDER BY started_at",
			args: [a.run_id],
		}),
		client.execute({
			sql: "SELECT step_id, status, input_json, output_json FROM steps WHERE run_id = ? ORDER BY started_at",
			args: [b.run_id],
		}),
	]);

	const compareParams = new URLSearchParams(chrome.selfUrl.split("?")[1] ?? "");
	type CompareTab = "overview" | "steps" | "result" | "metadata";
	const requestedTab = compareParams.get("tab");
	const activeTab: CompareTab =
		requestedTab === "steps" ||
		requestedTab === "result" ||
		requestedTab === "metadata"
			? requestedTab
			: "overview";
	const compareUrl = (updates: Record<string, string | undefined>): string => {
		const params = new URLSearchParams(compareParams);
		for (const [key, value] of Object.entries(updates)) {
			if (value === undefined) params.delete(key);
			else params.set(key, value);
		}
		return `?${params}`;
	};

	// --- metadata: only differences by default; run links live in the header
	const showAllMetadata = compareParams.get("meta") === "all";
	const metaRows: Array<[string, unknown, unknown]> = [
		["probe", a.probe_id, b.probe_id],
		["hash", short(a.probe_hash), short(b.probe_hash)],
		["kind", a.kind, b.kind],
		["status", a.status, b.status],
		["model", a.model_requested ?? "—", b.model_requested ?? "—"],
		["dataset", a.dataset_ref, b.dataset_ref],
		["started", a.started_at, b.started_at],
	];
	const visibleMetaRows = metaRows.filter(
		([, va, vb]) => showAllMetadata || String(va) !== String(vb),
	);
	const metaHtml =
		visibleMetaRows.length === 0
			? '<div class="cmp-inline-empty">All metadata values are identical.</div>'
			: `<table class="cmp-meta du-table du-table-sm"><thead><tr><th>field</th><th>A</th><th>B</th></tr></thead><tbody>${visibleMetaRows
					.map(([label, va, vb]) => {
						const differs = String(va) !== String(vb);
						return `<tr${differs ? ' class="cmp-row-changed"' : ""}><th>${esc(label)}</th><td class="mono">${esc(va)}</td><td class="mono">${esc(vb)}</td></tr>`;
					})
					.join("\n")}</tbody></table>`;
	const metadataToggle = `<a class="du-btn du-btn-xs cmp-toggle" href="${esc(compareUrl({ tab: "metadata", meta: showAllMetadata ? undefined : "all" }))}" aria-pressed="${showAllMetadata}">${showAllMetadata ? "Changed only" : "Show identical"}</a>`;

	// --- metrics: scalar values stay plain; JSON controls only for objects/arrays
	const mapA = new Map(
		metricsA.rows.map((row) => [String(row.name), tryParse(row.value_json)]),
	);
	const mapB = new Map(
		metricsB.rows.map((row) => [String(row.name), tryParse(row.value_json)]),
	);
	const metricNames = [...new Set([...mapA.keys(), ...mapB.keys()])].sort();
	const metricCell = (value: unknown): string => {
		if (value === undefined) return '<span class="kv">—</span>';
		if (value !== null && typeof value === "object") {
			const kind = Array.isArray(value) ? "array" : "object";
			return detailsBlock(
				`${kind} · ${esc(compactMetricValue(value))}`,
				jsonBlock(value, 200_000, chrome.prefs.json),
			);
		}
		const text =
			typeof value === "string"
				? value
				: (JSON.stringify(value) ?? String(value));
		return `<span class="cmp-scalar mono">${esc(text)}</span>`;
	};
	const metricRows: string[] = [];
	for (const name of metricNames) {
		const va = mapA.get(name);
		const vb = mapB.get(name);
		const flatA = new Map<string, number>();
		const flatB = new Map<string, number>();
		flattenNumbers(va, "", flatA);
		flattenNumbers(vb, "", flatB);
		const deltaKeys = [...new Set([...flatA.keys(), ...flatB.keys()])];
		const deltas = deltaKeys
			.map((key) => {
				const na = flatA.get(key);
				const nb = flatB.get(key);
				if (na === undefined || nb === undefined || na === nb) return null;
				const diff = nb - na;
				const label = key.replace(/^\./, "") || name;
				return `<div class="cmp-delta">${esc(label)}: ${na} → ${nb} <span class="cmp-delta-value">(Δ ${formatCompareDelta(diff)})</span></div>`;
			})
			.filter(Boolean)
			.join("");
		const changed = JSON.stringify(va) !== JSON.stringify(vb);
		metricRows.push(`<tr${changed ? ' class="cmp-row-changed"' : ""}>
<td class="mono">${esc(name)}</td>
<td>${metricCell(va)}</td>
<td>${metricCell(vb)}</td>
<td class="cmp-deltas">${deltas || '<span class="kv">—</span>'}</td>
</tr>`);
	}
	const metricsHtml =
		metricRows.length === 0
			? '<div class="cmp-inline-empty">No metrics recorded.</div>'
			: `<table class="cmp-metrics du-table du-table-sm"><thead><tr><th>metric</th><th>A</th><th>B</th><th>Δ</th></tr></thead><tbody>${metricRows.join("\n")}</tbody></table>`;

	// --- checks flips
	const checkMapA = new Map(
		checksA.rows.map((row) => [String(row.name), String(row.status)]),
	);
	const checkMapB = new Map(
		checksB.rows.map((row) => [String(row.name), String(row.status)]),
	);
	const checkNames = [
		...new Set([...checkMapA.keys(), ...checkMapB.keys()]),
	].sort();
	const flips = checkNames.filter(
		(name) => checkMapA.get(name) !== checkMapB.get(name),
	);
	const checksHtml =
		flips.length === 0
			? ""
			: `<table class="cmp-checks du-table du-table-sm"><thead><tr><th>check</th><th>A</th><th>B</th></tr></thead><tbody>${flips
					.map(
						(name) =>
							`<tr><td class="mono">${esc(name)}</td><td>${badge(checkMapA.get(name) ?? "—")}</td><td>${badge(checkMapB.get(name) ?? "—")}</td></tr>`,
					)
					.join("\n")}</tbody></table>`;

	// --- definition diff (graph steps + changed keys); match state is a header badge
	const definitionIdentical = a.probe_hash === b.probe_hash;
	let defHtml = "";
	if (!definitionIdentical) {
		const contentA = (tryParse(defA.rows[0]?.content_json) ?? {}) as Record<
			string,
			unknown
		>;
		const contentB = (tryParse(defB.rows[0]?.content_json) ?? {}) as Record<
			string,
			unknown
		>;
		const nodeIds = (content: Record<string, unknown>): string[] => {
			const graph = content.graph as
				| { nodes?: Array<{ id?: string }> }
				| undefined;
			return (graph?.nodes ?? []).map((node) => String(node.id ?? ""));
		};
		const nodesA = nodeIds(contentA);
		const nodesB = nodeIds(contentB);
		const parts: string[] = [];
		if (String(contentA.version) !== String(contentB.version))
			parts.push(
				`version: ${esc(contentA.version)} → ${esc(contentB.version)}`,
			);
		const added = nodesB.filter((id) => !nodesA.includes(id));
		const removed = nodesA.filter((id) => !nodesB.includes(id));
		if (added.length) parts.push(`steps added: ${esc(added.join(", "))}`);
		if (removed.length) parts.push(`steps removed: ${esc(removed.join(", "))}`);
		const changedKeys = Object.keys(contentB).filter(
			(key) =>
				!["version", "graph", "description"].includes(key) &&
				JSON.stringify(contentA[key]) !== JSON.stringify(contentB[key]),
		);
		if (changedKeys.length)
			parts.push(`changed: ${esc(changedKeys.join(", "))}`);
		defHtml = `<section class="cmp-definition-change"><h3>Definition changed</h3>${parts.length ? parts.map((part) => `<div class="cmp-def-row">${part}</div>`).join("\n") : '<div class="cmp-def-row">content hash differs</div>'}</section>`;
	}

	// --- result diff
	const showAllCompare = compareParams.get("all") === "1";
	const CAP = showAllCompare ? Number.MAX_SAFE_INTEGER : 300;
	const STEP_CAP = showAllCompare ? Number.MAX_SAFE_INTEGER : 60;
	const resultA = tryParse(
		artifactsA.rows.find((row) => row.name === "result")?.json,
	);
	const resultB = tryParse(
		artifactsB.rows.find((row) => row.name === "result")?.json,
	);
	const resultMissing = resultA === undefined || resultB === undefined;
	const resultEntries = resultMissing
		? []
		: diffJsonLimited(resultA, resultB, CAP);
	const diffSection = resultMissing
		? '<div class="cmp-empty warn"><span class="cmp-empty-ic">!</span>One run has no result artifact — there is nothing to compare.</div>'
		: renderResultDiff(
				resultEntries,
				CAP,
				chrome.prefs.json,
				compareUrl({ tab: "result", all: "1" }),
			);

	// --- per-step navigator + selected step; every mode/filter is URL-addressable
	const requestedStepsMode = compareParams.get("stepsdiff");
	const stepsDiffMode: StepsDiffMode =
		requestedStepsMode === "output" || requestedStepsMode === "input"
			? requestedStepsMode
			: "diff";
	const changesOnly = compareParams.get("changes") === "1";
	const stepsDiffUrl = (mode: StepsDiffMode): string =>
		compareUrl({ tab: "steps", stepsdiff: mode });
	const stepsModeButton = (mode: StepsDiffMode, label: string): string =>
		`<a href="${esc(stepsDiffUrl(mode))}" class="du-btn du-btn-xs du-join-item${stepsDiffMode === mode ? " du-btn-active" : ""}">${label}</a>`;
	const stepsDiffToggle = `<span class="du-join" aria-label="Step display mode">${stepsModeButton("diff", "diff")}${stepsModeButton("output", "output")}${stepsModeButton("input", "input")}</span>`;
	const changesToggle = `<a class="du-btn du-btn-xs cmp-toggle" href="${esc(compareUrl({ tab: "steps", changes: changesOnly ? undefined : "1" }))}" aria-pressed="${changesOnly}">Changes only</a>`;
	const stepComparisons = analyzeStepsDiff(stepsA.rows, stepsB.rows, STEP_CAP);
	const runHeaders = `<div class="cmp-sticky-runs"><a class="cmp-sticky-run" href="/runs/${a.run_id}"><span class="cmp-run-tag">A</span><span class="mono">${esc(short(a.run_id))}</span></a><a class="cmp-sticky-run" href="/runs/${b.run_id}"><span class="cmp-run-tag">B</span><span class="mono">${esc(short(b.run_id))}</span></a></div>`;
	const stepsDiffHtml = renderStepsDiff(
		stepComparisons,
		stepsDiffMode,
		compareParams.get("step") ?? undefined,
		changesOnly,
		(id) => compareUrl({ tab: "steps", step: id }),
		runHeaders,
		chrome.prefs.json,
		STEP_CAP,
		compareUrl({ tab: "steps", all: "1" }),
	);

	const runPanel = (label: "A" | "B", run: RunRow): string =>
		`<div class="cmp-run-panel"><div class="cmp-run-panel-head"><span class="cmp-run-tag">${label}</span><a class="cmp-run-link mono" href="/runs/${run.run_id}" title="${esc(run.run_id)}">${esc(short(run.run_id))}</a>${badge(run.status)}</div><div class="cmp-run-panel-meta"><span>started <span class="mono">${esc(run.started_at)}</span></span><span>hash <span class="mono" title="${esc(run.probe_hash)}">${esc(short(run.probe_hash))}</span></span></div></div>`;
	const definitionBadge = `<span class="du-badge du-badge-sm ${definitionIdentical ? "du-badge-success" : "du-badge-warning"}">${definitionIdentical ? "Definition identical" : "Definition changed"}</span>`;
	const checksBadge = `<span class="du-badge du-badge-sm ${flips.length === 0 ? "du-badge-success" : "du-badge-warning"}">${flips.length === 0 ? "Checks match" : `${flips.length} check flips`}</span>`;
	const contractMetricsA = parseContractMetrics(
		tryParse(defA.rows[0]?.content_json),
	);
	const contractMetricsB =
		parseContractMetrics(tryParse(defB.rows[0]?.content_json)) ??
		contractMetricsA;
	const headlineB = headlineForRunMetrics(mapB, contractMetricsB);
	const headlineA = headlineForRunMetrics(
		mapA,
		contractMetricsA ?? contractMetricsB,
	);
	const headlineLabel =
		headlineB.value !== undefined ? headlineB.label : headlineA.label;
	const primaryDelta =
		headlineA.value !== undefined &&
		headlineB.value !== undefined &&
		headlineA.source === headlineB.source
			? headlineB.value - headlineA.value
			: undefined;
	const primaryValue =
		headlineA.value === undefined && headlineB.value === undefined
			? "—"
			: `${headlineA.value !== undefined ? esc(fmtNumber(headlineA.value)) : "—"} → ${headlineB.value !== undefined ? esc(fmtNumber(headlineB.value)) : "—"}`;
	const primaryDeltaBadge =
		primaryDelta === undefined
			? ""
			: `<span class="du-badge du-badge-sm ${primaryDelta === 0 ? "du-badge-neutral" : "du-badge-warning"}">Δ ${formatCompareDelta(primaryDelta)}</span>`;
	const changedStepCount = stepComparisons.filter(
		(comparison) => comparison.changed,
	).length;
	const resultChangeLabel = resultMissing
		? "—"
		: `${resultEntries.length}${resultEntries.length >= CAP ? "+" : ""}`;
	const summaryItem = (
		label: string,
		value: string,
		extra = "",
		note = "",
	): string =>
		`<div class="cmp-summary-item"><div class="cmp-summary-label">${label}</div><div class="cmp-summary-value">${value}${extra}${note ? `<span class="cmp-summary-note">${note}</span>` : ""}</div></div>`;
	const summaryHtml = `<section class="cmp-summary" aria-label="Change summary">${summaryItem(esc(headlineLabel), `<span class="mono">${primaryValue}</span>`, primaryDeltaBadge)}${summaryItem("changed steps", `<span class="mono">${changedStepCount}</span>`, "", `of ${stepComparisons.length}`)}${summaryItem("result changes", `<span class="mono">${resultChangeLabel}</span>`)}${summaryItem("check flips", `<span class="mono">${flips.length}</span>`)}</section>`;
	const tabLink = (id: CompareTab, label: string): string =>
		`<a id="cmp-tab-${id}" href="${esc(compareUrl({ tab: id }))}" class="du-tab${activeTab === id ? " du-tab-active" : ""}" role="tab" data-cmp-tab="${id}" aria-controls="cmp-panel-${id}" aria-selected="${activeTab === id}" tabindex="${activeTab === id ? "0" : "-1"}">${label}</a>`;
	const panel = (id: CompareTab, content: string): string =>
		`<section id="cmp-panel-${id}" role="tabpanel" aria-labelledby="cmp-tab-${id}" data-cmp-panel="${id}"${activeTab === id ? "" : " hidden"}>${content}</section>`;
	const body = `
<div class="cmp" data-cmp-tabs>
<h1>Run comparison</h1>
<div class="cmp-probe mono"><a href="/probes/${encodeURIComponent(a.probe_id)}">${esc(a.probe_id)}</a></div>
<div class="cmp-header"><div class="cmp-run-panels">${runPanel("A", a)}${runPanel("B", b)}</div><div class="cmp-header-badges">${definitionBadge}${checksBadge}</div></div>
${summaryHtml}
<div class="du-tabs du-tabs-box cmp-tabs" role="tablist" aria-label="Comparison sections">${tabLink("overview", "Overview")}${tabLink("steps", "Workflow steps")}${tabLink("result", "Result")}${tabLink("metadata", "Metadata")}</div>
${panel("overview", `<div class="cmp-panel-title"><h2>Metrics</h2><span class="kv">${metricNames.length} metrics</span></div>${metricsHtml}${checksHtml ? `<div class="cmp-panel-title"><h2>Check changes</h2></div>${checksHtml}` : ""}`)}
${panel("steps", `<div class="cmp-panel-title"><h2>Workflow steps</h2><div class="cmp-panel-tools">${changesToggle}${stepsDiffToggle}</div></div>${stepsDiffHtml}`)}
${panel("result", `<div class="cmp-panel-title"><h2>Result changes</h2><span class="kv">${resultChangeLabel} changes</span></div>${diffSection}`)}
${panel("metadata", `<div class="cmp-panel-title"><h2>Metadata</h2><div class="cmp-panel-tools">${metadataToggle}</div></div>${metaHtml}${defHtml}`)}
</div>`;
	return page(
		`compare ${short(a.run_id)} ↔ ${short(b.run_id)}`,
		body,
		false,
		chrome,
	);
}

function diffJsonLimited(a: unknown, b: unknown, cap: number): DiffEntry[] {
	const out: DiffEntry[] = [];
	diffJson(a, b, "$", out, cap);
	return out;
}

// ---------- server ----------

function safeActionBack(value: string | undefined, fallback: string): string {
	return value?.startsWith("/") &&
		!value.startsWith("//") &&
		!value.includes("\\") &&
		!/%5c/i.test(value) &&
		!/[\r\n]/.test(value)
		? value
		: fallback;
}

async function actionForm(
	c: Context,
	allowed: readonly string[],
): Promise<Record<string, string>> {
	const body = await c.req.parseBody();
	const allowedKeys = new Set(allowed);
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(body)) {
		if (!allowedKeys.has(key) || typeof value !== "string") {
			throw new RuntimeValidationError(`Invalid form field: ${key}`);
		}
		result[key] = value;
	}
	return result;
}

function integerField(
	value: string | undefined,
	name: string,
	fallback: number,
	min: number,
	max: number,
): number {
	const parsed = value === undefined ? fallback : Number(value);
	if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
		throw new RuntimeValidationError(
			`${name} must be an integer ${min}..${max}`,
		);
	}
	return parsed;
}

export async function startUiServer(options: {
	port: number;
	/** Probe registry (for stability specs on the matrix page); best-effort. */
	probes?: Map<string, { definition: import("./runtime").ProbeDefinition }>;
	/** Project embedder for the stability embedding kernel (aqven.config). */
	stabilityEmbedder?: (texts: string[]) => Promise<number[][]>;
	/** Test/integration injection for the same process-control boundary. */
	actionController?: UiRunController;
}): Promise<{ port: number; close: () => void }> {
	const { Hono } = await import("hono");
	const { createServer } = await import("node:http");
	const { Readable } = await import("node:stream");
	const { readFile } = await import("node:fs/promises");
	const { default: path } = await import("node:path");
	const client = await createPlatformDb();
	const loadedConfig = await loadAqvenConfig(process.env.PROBE_DIR);
	const resolvedEmbedder = projectEmbedderOf(
		loadedConfig,
		options.stabilityEmbedder,
	);
	const config: AqvenConfig = {
		...loadedConfig,
		...(resolvedEmbedder
			? {
					resources: {
						...loadedConfig?.resources,
						embedder: resolvedEmbedder,
					},
				}
			: {}),
	};
	const lifecycleContext: LifecycleContext = {
		client,
		probes: options.probes,
		config,
	};
	const lifecycle = createLifecycleRegistry(config.hooks);
	const actions = options.actionController ?? new UiRunController({ client });
	actions.start();
	const runGoldenRecompute = new RunGoldenRecomputeController({
		client,
		derive: ({ runId, probeId }) =>
			deriveRunGoldenComparison({
				client,
				runId,
				probeId,
				probes: options.probes,
				embedder: projectEmbedderOf(config),
				recompute: true,
			}),
	});

	const app = new Hono();
	const localMutationGuard = async (c: Context, next: Next) => {
		const fetchSite = c.req.header("sec-fetch-site");
		const origin = c.req.header("origin");
		let sameOrigin = Boolean(origin);
		if (fetchSite && fetchSite !== "same-origin") sameOrigin = false;
		try {
			const originHost = origin ? new URL(origin).host : "";
			sameOrigin =
				sameOrigin &&
				(originHost === `localhost:${options.port}` ||
					originHost === `127.0.0.1:${options.port}`);
		} catch {
			sameOrigin = false;
		}
		if (!sameOrigin) return c.text("Cross-origin UI action refused", 403);
		await next();
	};
	app.use("/ui-actions/*", localMutationGuard);
	app.use("/matrix/*/recompute", localMutationGuard);
	const { bodyLimit } = await import("hono/body-limit");
	app.use(
		"/ui-actions/*",
		bodyLimit({
			maxSize: 16 * 1024,
			onError: (c) => c.text("UI action body is too large", 413),
		}),
	);

	const selfUrl = (c: { req: { path: string; url: string } }): string =>
		`${c.req.path}${new URL(c.req.url).search}`;

	// Global UI preferences: set cookie + redirect back to the originating page.
	app.get("/prefs", (c) => {
		const view = c.req.query("view");
		const json = c.req.query("json");
		const back = c.req.query("back") ?? "/";
		const cookie = (name: string, value: string) =>
			`${name}=${value}; Path=/; Max-Age=31536000; SameSite=Lax`;
		const response = c.redirect(back.startsWith("/") ? back : "/");
		// Attach headers directly to the redirect response (c.header is dropped on redirect).
		if (view === "compact" || view === "full") {
			response.headers.append("Set-Cookie", cookie("aqven_view", view));
		}
		if (json === "raw" || json === "tree") {
			response.headers.append("Set-Cookie", cookie("aqven_json", json));
		}
		const colw = Number(c.req.query("colw"));
		if (Number.isFinite(colw) && colw >= 120 && colw <= 800) {
			response.headers.append(
				"Set-Cookie",
				cookie("aqven_colw", String(Math.round(colw))),
			);
		}
		return response;
	});

	app.get("/ui.css", async (c) => {
		// Static Tailwind+daisyUI bundle (npm run ui:css). Prefer the package-local
		// path (@aqven/runtime/ui-dist/ui.css) with monorepo path as fallback.
		const candidates = [
			fileURLToPath(new URL("../ui-dist/ui.css", import.meta.url)),
			path.resolve("packages/runtime/ui-dist/ui.css"),
		];
		for (const cssPath of candidates) {
			try {
				const css = await readFile(cssPath, "utf8");
				return new Response(css, {
					headers: {
						"content-type": "text/css; charset=utf-8",
						"cache-control": "no-cache",
					},
				});
			} catch {
				// try next candidate
			}
		}
		return new Response("/* ui.css not built — run: npm run ui:css */", {
			status: 404,
			headers: { "content-type": "text/css; charset=utf-8" },
		});
	});

	app.get("/", async (c) => {
		return c.html(
			await indexPage(
				client,
				{
					probe: c.req.query("probe") || undefined,
					status: c.req.query("status") || undefined,
					query: c.req.query("q") ?? "",
					probeQuery: c.req.query("probe_q") ?? "",
					showAllRuns: c.req.query("runs") === "all",
				},
				{
					prefs: readPrefs(c),
					selfUrl: selfUrl(c),
				},
				actions,
			),
		);
	});

	app.get("/probes/:id", async (c) => {
		const requestedRuns = Number(c.req.query("runs"));
		const runsLimit =
			Number.isFinite(requestedRuns) && requestedRuns > 0
				? Math.min(Math.floor(requestedRuns), 100)
				: 12;
		const tabQuery = c.req.query("tab");
		const tab = ["runs", "review", "definition", "versions"].includes(
			tabQuery ?? "",
		)
			? (tabQuery as "runs" | "review" | "definition" | "versions")
			: "runs";
		return c.html(
			await probePage(
				client,
				c.req.param("id"),
				runsLimit,
				{
					prefs: readPrefs(c),
					selfUrl: selfUrl(c),
					tab,
					kind: c.req.query("kind"),
					status: c.req.query("status"),
				},
				options.probes,
				actions,
			),
		);
	});

	app.get("/datasets", async (c) => {
		return c.html(
			await datasetsPage(
				client,
				c.req.query("path"),
				{
					prefs: readPrefs(c),
					selfUrl: selfUrl(c),
				},
				c.req.query("runs") === "all",
				c.req.query("q") ?? "",
				actions,
			),
		);
	});

	app.get("/golden/:id", async (c) => {
		const verdictFilter = c.req.query("verdict") ?? "all";
		return c.html(
			await goldenPage(
				client,
				c.req.param("id"),
				{
					prefs: readPrefs(c),
					selfUrl: selfUrl(c),
				},
				verdictFilter,
				c.req.query("items") === "all",
			),
		);
	});

	app.get("/runs/:id", async (c) => {
		const run = await resolveRun(client, c.req.param("id"));
		if (!run) {
			return c.html(
				page(
					"not found",
					`<h1>Run not found</h1><p>«${esc(c.req.param("id"))}» does not resolve uniquely.</p>`,
				),
				404,
			);
		}
		const prefs = readPrefs(c);
		return c.html(
			await runPage(client, run, {
				view: prefs.view,
				json: prefs.json,
				chrome: { prefs, selfUrl: selfUrl(c) },
				actions,
				probes: options.probes,
				stabilityEmbedder: options.stabilityEmbedder,
			}),
		);
	});

	// Definition version fragment: structural content diff against the
	// preceding version (paths + before/after).
	app.get("/probes/:id/version/:hash/fragment", async (c) => {
		const probeId = c.req.param("id");
		const hash = c.req.param("hash");
		const defs = await client.execute({
			sql: `SELECT hash, version, content_json, created_at FROM definitions
			      WHERE id = ? AND kind = 'probe' ORDER BY created_at DESC`,
			args: [probeId],
		});
		const index = defs.rows.findIndex((row) =>
			String(row.hash).startsWith(hash),
		);
		if (index < 0) return c.notFound();
		const prefs = readPrefs(c);
		const curr = defs.rows[index];
		const prev = defs.rows[index + 1];
		const currContent = (tryParse(curr.content_json) ?? {}) as Record<
			string,
			unknown
		>;
		const prevContent = prev
			? ((tryParse(prev.content_json) ?? {}) as Record<string, unknown>)
			: undefined;
		const showAllVersionDiff = c.req.query("all") === "1";
		const versionDiffCap = showAllVersionDiff ? Number.MAX_SAFE_INTEGER : 150;
		const entries = prevContent
			? diffJsonLimited(prevContent, currContent, versionDiffCap)
			: [];
		const metaHtml = kvTable([
			[
				"version",
				`<span class="mono">${esc(short(String(curr.hash)))}</span> · v${esc(curr.version)}`,
			],
			["created", `<span class="mono">${esc(curr.created_at)}</span>`],
			...(prev
				? [
						[
							"diff against",
							`<span class="mono">${esc(short(String(prev.hash)))}</span> · v${esc(prev.version)}`,
						] as [string, string],
					]
				: []),
		]);
		const diffHtml = prevContent
			? entries.length > 0
				? renderDiff(
						entries,
						versionDiffCap,
						prefs.json,
						`/probes/${encodeURIComponent(probeId)}/version/${encodeURIComponent(hash)}/fragment?all=1`,
					)
				: '<p class="kv">Content is identical (only the content hash changed — serialization cosmetics).</p>'
			: '<p class="kv">First registered version — nothing to compare against.</p>';
		const contentHtml = detailsBlock(
			`full version content (${String(curr.content_json).length.toLocaleString()} chars)`,
			jsonBlock(currContent, 200_000, prefs.json),
		);
		return c.html(
			`${metaHtml}<h2 class="page-section">Changes</h2>${diffHtml}${contentHtml}`,
		);
	});

	// Workflow graph node fragment: node config + full workflow settings.
	app.get("/probes/:id/node/:node/fragment", async (c) => {
		const probeId = c.req.param("id");
		const nodeId = decodeURIComponent(c.req.param("node"));
		const definition = await client.execute({
			sql: `SELECT content_json, graph_json FROM definitions
			      WHERE id = ? AND kind = 'probe' ORDER BY created_at DESC LIMIT 1`,
			args: [probeId],
		});
		if (definition.rows.length === 0) return c.notFound();
		const prefs = readPrefs(c);
		const content = tryParse(definition.rows[0].content_json) as
			| DefinitionContent
			| undefined;
		const graph = tryParse(definition.rows[0].graph_json) as
			| { nodes?: GraphNode[] }
			| undefined;
		const node = (graph?.nodes ?? []).find(
			(candidate) => String(candidate.id) === nodeId,
		);
		if (!node) return c.notFound();
		const parts: string[] = [];
		parts.push(
			kvTable([
				["node", `<span class="mono">${esc(node.id)}</span>`],
				["type", esc(node.type ?? "step")],
				...(node.pattern
					? [
							["pattern", `<span class="mono">${esc(node.pattern)}</span>`] as [
								string,
								string,
							],
						]
					: []),
				...(node.children?.length
					? [
							[
								"children",
								node.children
									.map(
										(child) =>
											`<span class="mono">${esc(child.id ?? "?")}</span> <span class="kv">per item</span>`,
									)
									.join(", "),
							] as [string, string],
						]
					: []),
			]),
		);
		if (content?.workflow) {
			parts.push(
				`<h2 class="page-section">workflow io</h2>${renderWorkflowIo(content.workflow, prefs.json, true)}`,
			);
		}
		if (content?.inferences && content.inferences.length > 0) {
			parts.push(renderInferences(content.inferences, prefs.json, true));
		}
		if (!content?.workflow && !content?.inferences) {
			parts.push(
				'<p class="kv">This version was recorded before workflow structure was introduced, so full settings are unavailable. Open a node on the latest probe version.</p>',
			);
		}
		return c.html(parts.join("\n"));
	});

	// Partition pair fragment: read persisted snapshot only, never recompute.
	app.get("/matrix/:id/pair/:aRunId/:bRunId/fragment", async (c) => {
		const matrixId = c.req.param("id");
		const aRunId = c.req.param("aRunId");
		const bRunId = c.req.param("bRunId");
		const reportState = await readStabilityReport(matrixId, lifecycleContext);
		if (reportState.state === "not_computed") {
			return c.html(
				'<div class="du-alert du-alert-info">Partition analysis is not computed. Recompute the matrix report first.</div>',
				409,
			);
		}
		const report = reportState.stored.payload.report.partitionReport;
		const pair =
			report?.status === "ok"
				? report.pairs.find(
						(candidate) =>
							(candidate.aRunId === aRunId && candidate.bRunId === bRunId) ||
							(candidate.aRunId === bRunId && candidate.bRunId === aRunId),
					)
				: undefined;
		if (!report || !pair) {
			return c.html(
				'<div class="du-alert du-alert-info">No stored analysis for this run pair. Recompute the matrix if configuration changed.</div>',
				404,
			);
		}
		const runs = await client.execute({
			sql: `${RUN_SELECT} WHERE r.matrix_id = ? ORDER BY r.started_at`,
			args: [matrixId],
		});
		return c.html(partitionPairFragmentHtml(matrixId, report, pair, runs.rows));
	});

	// Entity co-membership fragment: read persisted snapshot only.
	app.get("/matrix/:id/entity/:entityId/fragment", async (c) => {
		const matrixId = c.req.param("id");
		const entityId = decodeURIComponent(c.req.param("entityId"));
		const reportState = await readStabilityReport(matrixId, lifecycleContext);
		if (reportState.state === "not_computed") {
			return c.html(
				'<div class="du-alert du-alert-info">Partition analysis is not computed. Recompute the matrix report first.</div>',
				409,
			);
		}
		const report = reportState.stored.payload.report.partitionReport;
		const entity =
			report?.status === "ok"
				? report.entities.find((candidate) => candidate.entityId === entityId)
				: undefined;
		if (!report || !entity) {
			return c.html(
				`<div class="du-alert du-alert-info">No stored partition analysis for entity ${esc(entityId)}. Recompute the matrix if configuration changed.</div>`,
				404,
			);
		}
		return c.html(partitionEntityFragmentHtml(matrixId, report, entity));
	});

	// Matrix item fragment: uses the same persisted snapshot as the matrix page.
	app.get("/matrix/:id/item/:itemId/fragment", async (c) => {
		const matrixId = c.req.param("id");
		const itemId = decodeURIComponent(c.req.param("itemId"));
		const reportState = await readStabilityReport(matrixId, lifecycleContext);
		if (reportState.state === "not_computed") {
			return c.html(
				'<div class="du-alert du-alert-info">Item analysis is not computed. Recompute the matrix report first.</div>',
				409,
			);
		}
		const snapshot = reportState.stored.payload;
		const detail = snapshot.itemAnalysis.find((item) => item.id === itemId);
		if (!detail) {
			return c.html(
				`<div class="du-alert du-alert-info">No stored analysis for item ${esc(itemId)}. Recompute the matrix if configuration changed.</div>`,
				404,
			);
		}
		const runs = await client.execute({
			sql: `${RUN_SELECT} WHERE r.matrix_id = ? ORDER BY r.started_at`,
			args: [matrixId],
		});
		const runsById = new Map(runs.rows.map((run) => [String(run.run_id), run]));
		const rows = detail.cells.map((cell) => {
			const run = runsById.get(cell.runId);
			if (!run)
				throw new RuntimeValidationError(
					`Stored report references missing run ${cell.runId}`,
				);
			return {
				...cell,
				outcome: {
					runId: cell.runId,
					status: String(run.status),
					startedAt: String(run.started_at),
					rep: matrixRepLabel(run, runs.rows.indexOf(run)),
				},
			};
		});
		const target = detail.target;
		const presentCount = rows.filter((row) => row.state === "present").length;
		const analyzedRunCount = rows.filter(
			(row) => row.state !== "no-result",
		).length;
		const comparisonFields = Object.entries(snapshot.display.fieldRules);
		const displayValue = (value: unknown): string => {
			const text =
				value === undefined
					? "—"
					: typeof value === "string"
						? value
						: (JSON.stringify(value) ?? String(value));
			return text.length > 80 ? `${text.slice(0, 80)}…` : text;
		};
		const fieldValue = (item: StabilityItem, field: string): string =>
			displayValue(item.fields?.[field]);
		const scoreBar = (
			score: number,
			threshold?: number,
			belowThreshold = threshold !== undefined && score < threshold,
		): string => {
			const boundedScore = Math.max(0, Math.min(1, score));
			const label = `score ${score.toFixed(3)}${threshold === undefined ? "" : ` · threshold ${threshold}`}`;
			const thresholdMark =
				threshold === undefined
					? ""
					: `<line class="score-bar-threshold" x1="${1 + 98 * threshold}" y1="1" x2="${1 + 98 * threshold}" y2="13"></line>`;
			return `<span class="score-bar${belowThreshold ? " is-below" : ""}"><svg width="104" height="14" viewBox="0 0 102 14" aria-hidden="true"><title>${esc(label)}</title><rect class="score-bar-track" x="1" y="5" width="98" height="5" rx="2.5"></rect><rect class="score-bar-fill" x="1" y="5" width="${98 * boundedScore}" height="5" rx="2.5"></rect>${thresholdMark}</svg><span class="mono">${score.toFixed(3)}</span></span>`;
		};
		const targetFieldTable = (item: StabilityItem): string => {
			const fieldRows = comparisonFields.length
				? comparisonFields
						.map(
							([field, rule]) =>
								`<tr><td>${esc(field)}</td><td class="mono">${esc(fieldValue(item, field))}</td><td class="kv">${esc(rule)}</td></tr>`,
						)
						.join("")
				: `<tr><td>id</td><td class="mono">${esc(displayValue(item.id))}</td><td class="kv">${snapshot.display.customMatch ? "custom match fn" : "id equality"}</td></tr>`;
			return `<table class="du-table du-table-sm matrix-item-target"><thead><tr><th>field</th><th>target value</th><th>rule</th></tr></thead><tbody>${fieldRows}</tbody></table>`;
		};
		const fieldPresenceHtml = (snapshot.report.fieldPresence ?? []).length
			? `<section class="matrix-item-field-presence" aria-label="Per-field presence"><div class="matrix-item-field-presence-heading"><h3>Per-field presence</h3><span class="kv">P = field-level match rate</span></div><div class="matrix-item-field-presence-list">${(
					snapshot.report.fieldPresence ?? []
				)
					.map(
						(entry) =>
							`<div class="matrix-item-field-presence-row"><span>${esc(matrixFieldLabel(entry.field))}</span><strong>${matrixTermNative(`P ${matrixPresencePercent(entry.rate)}`, matrixFieldPresenceExplanation(entry))}</strong><span class="kv">${entry.present}/${entry.runs} checks · threshold ${entry.threshold}</span></div>`,
					)
					.join("")}</div></section>`
			: "";
		const mobileRule = (rule: string): string =>
			`<span class="matrix-item-mobile-rule">Rule: ${esc(rule)}</span>`;
		const fieldTable = (
			a: StabilityItem,
			b: StabilityItem,
			best: NonNullable<(typeof detail.cells)[number]["best"]>,
		): string => {
			if (best.fieldScores.length === 0) {
				return `<table class="du-table du-table-sm matrix-item-comparison"><thead><tr><th>field</th><th>target (this item)</th><th>nearest candidate</th><th>score</th><th>rule</th></tr></thead><tbody><tr class="diff-chg"><td>item</td><td class="mono">${esc(displayValue(itemText(a)))}${mobileRule(snapshot.display.customMatch ? "custom match fn" : "id equality")}</td><td class="mono">${esc(displayValue(itemText(b)))}</td><td>✗ ${scoreBar(best.score, 1, true)}</td><td class="kv">${snapshot.display.customMatch ? "custom match fn" : "id equality"}</td></tr></tbody></table>`;
			}
			return `<table class="du-table du-table-sm matrix-item-comparison"><thead><tr><th>field</th><th>target (this item)</th><th>nearest candidate</th><th>score</th><th>rule</th></tr></thead><tbody>${best.fieldScores
				.map((entry) => {
					const passed = entry.score >= entry.threshold;
					return `<tr${passed ? "" : ' class="diff-chg"'}><td>${esc(entry.field)}</td><td class="mono">${esc(fieldValue(a, entry.field))}${mobileRule(entry.rule)}</td><td class="mono">${esc(fieldValue(b, entry.field))}</td><td>${passed ? "✓" : "✗"} ${scoreBar(entry.score, entry.threshold, !passed)}</td><td class="kv">${esc(entry.rule)}</td></tr>`;
				})
				.join("")}</tbody></table>`;
		};
		const runLink = (outcome: (typeof rows)[number]["outcome"]): string =>
			`<a class="mono" href="/runs/${encodeURIComponent(outcome.runId)}">${esc(short(outcome.runId))}</a>`;
		const presenceHtml = rows
			.map((row) => {
				const tooltip = `${row.outcome.rep} · ${row.outcome.startedAt} · ${row.state} · run ${row.outcome.status}`;
				return `<a class="presence-cell presence-${row.state}" href="/runs/${encodeURIComponent(row.outcome.runId)}" title="${esc(tooltip)}" aria-label="${esc(tooltip)}">${esc(row.outcome.rep)}</a>`;
			})
			.join("");
		const rowsHtml = rows
			.map((row) => {
				const state =
					row.state === "present"
						? '<span class="du-badge du-badge-sm du-badge-success">present</span>'
						: row.state === "absent"
							? '<span class="du-badge du-badge-sm du-badge-neutral">absent</span>'
							: `<span class="du-badge du-badge-sm du-badge-warning">no result · ${esc(row.outcome.status)}</span>`;
				const candidate =
					row.state === "absent" && row.best
						? `<span title="${esc(row.best.item.id)}">${esc(displayValue(itemText(row.best.item)))}</span>`
						: '<span class="kv">—</span>';
				const score =
					row.state === "absent" && row.best
						? scoreBar(row.best.score, undefined, true)
						: '<span class="kv">—</span>';
				return `<tr><td>${runLink(row.outcome)} <span class="kv">${esc(row.outcome.rep)} · ${esc(row.outcome.startedAt.slice(5, 16))}</span></td><td>${state}</td><td>${candidate}</td><td>${score}</td></tr>`;
			})
			.join("\n");
		const candidateGroups = new Map<
			string,
			{
				best: NonNullable<(typeof detail.cells)[number]["best"]>;
				runs: Array<(typeof rows)[number]["outcome"]>;
			}
		>();
		const noCandidateRuns: Array<(typeof rows)[number]["outcome"]> = [];
		for (const row of rows) {
			if (row.state !== "absent") continue;
			if (!row.best) {
				noCandidateRuns.push(row.outcome);
				continue;
			}
			const key = JSON.stringify({
				id: row.best.item.id,
				text: itemText(row.best.item),
				fields: row.best.item.fields,
				source: row.best.item.source,
				score: row.best.score,
			});
			const group = candidateGroups.get(key) ?? {
				best: row.best,
				runs: [],
			};
			group.runs.push(row.outcome);
			candidateGroups.set(key, group);
		}
		const candidateGroupsHtml = [...candidateGroups.values()]
			.map(
				(group) =>
					`<section class="candidate-group"><h3>Nearest candidate: <span class="mono">${esc(displayValue(itemText(group.best.item)))}</span></h3>${fieldTable(target, group.best.item, group.best)}<div class="candidate-group-runs"><span class="kv">Applies to runs:</span> ${group.runs.map((outcome) => `<span class="candidate-run-link">${runLink(outcome)}</span>`).join("")}</div></section>`,
			)
			.join("\n");
		const noCandidatesHtml = noCandidateRuns.length
			? `<section class="candidate-group"><h3>No candidates</h3><div class="candidate-group-runs">${noCandidateRuns.map((outcome) => `<span class="candidate-run-link">${runLink(outcome)}</span>`).join("")}</div></section>`
			: "";
		return c.html(`<h2 class="page-section" data-drawer-heading>Item: <span class="mono">${esc(itemText(target))}</span></h2>
<p class="kv">id <span class="mono">${esc(itemId)}</span> · present ${presentCount} of ${analyzedRunCount} done runs${reportState.state === "stale" ? " · saved report is stale" : ""}</p>
<div class="presence-timeline" aria-label="Item presence by run">${presenceHtml}</div>
${fieldPresenceHtml}
<h2 class="page-section">Target values &amp; matching rules</h2>
${targetFieldTable(target)}
<h2 class="page-section">Runs</h2>
<table class="du-table du-table-sm matrix-item-runs"><thead><tr><th>run</th><th>state</th><th>nearest candidate</th><th>score</th></tr></thead><tbody>${rowsHtml}</tbody></table>
${candidateGroupsHtml || noCandidatesHtml ? `<h2 class="page-section">Nearest candidate comparisons</h2>${candidateGroupsHtml}${noCandidatesHtml}` : ""}`);
	});

	app.get("/runs/:id/variant/fragment", async (c) => {
		const run = await resolveRun(client, c.req.param("id"));
		if (!run) return c.notFound();
		const variant = tryParse(run.variant_json) as
			| Record<string, unknown>
			| undefined;
		// Shared baseline: all other runs in the same matrix group.
		const group = run.matrix_id
			? (
					await client.execute({
						sql: "SELECT run_id, variant_json FROM runs WHERE matrix_id = ? AND run_id != ?",
						args: [run.matrix_id, run.run_id],
					})
				).rows
			: [];
		const groupVariants = group
			.map(
				(row) =>
					tryParse(row.variant_json) as Record<string, unknown> | undefined,
			)
			.filter((v): v is Record<string, unknown> => v !== undefined);
		// Compare this run's value against the group values for each key.
		const keys = [
			...new Set([
				...Object.keys(variant ?? {}),
				...groupVariants.flatMap((v) => Object.keys(v)),
			]),
		].sort();
		const rows = keys
			.map((key) => {
				const mine = variant?.[key];
				const others = [
					...new Set(groupVariants.map((v) => JSON.stringify(v[key]))),
				];
				const mineStr = mine === undefined ? "—" : JSON.stringify(mine);
				const differs =
					others.length > 0 && !others.includes(JSON.stringify(mine));
				const unique = others.length === 1;
				return `<tr${differs ? ' class="diff-chg"' : ""}><th>${esc(key)}</th><td class="mono">${esc(mineStr)}</td><td class="kv mono">${esc(unique ? String(others[0] ?? "—") : others.join(", ") || "—")}</td></tr>`;
			})
			.join("");
		return c.html(`<h2 class="page-section" data-drawer-heading>Run variant ${esc(short(run.run_id))}</h2>
<p class="kv"><a href="/runs/${run.run_id}">Open run ${esc(short(run.run_id))} →</a>${run.matrix_id ? ` · matrix <a href="/matrix/${encodeURIComponent(String(run.matrix_id))}">${esc(String(run.matrix_id))}</a>` : " · outside a matrix"}</p>
<p class="kv">Differences from the other runs in the group are highlighted. The right column shows the same key's value(s) in other matrix runs.</p>
${keys.length === 0 ? '<p class="kv">No variant coordinates on this run or its group.</p>' : `<table class="du-table du-table-sm"><thead><tr><th>key</th><th>this run</th><th>group</th></tr></thead><tbody>${rows}</tbody></table>`}`);
	});

	app.get("/runs/:id/step/:stepId/io/:field", async (c) => {
		const run = await resolveRun(client, c.req.param("id"));
		const field = c.req.param("field");
		if (!run || (field !== "input" && field !== "output")) return c.notFound();
		const column = field === "input" ? "input_json" : "output_json";
		const result = await client.execute({
			sql: `SELECT step_id, ${column} AS content FROM steps
			      WHERE run_id = ? AND step_id = ?`,
			args: [run.run_id, c.req.param("stepId")],
		});
		const row = result.rows[0];
		if (!row) return c.notFound();
		const parsed = tryParse(row.content) as
			| { truncated?: boolean; sizeBytes?: number; file?: string }
			| undefined;
		if (parsed?.truncated && parsed.file) {
			const { default: path } = await import("node:path");
			const { readStepIoTextFromCandidates } = await import("./step-io-file");
			const full = await readStepIoTextFromCandidates([
				path.resolve(".aqven", "runs", String(run.probe_id), parsed.file),
				path.resolve(parsed.file),
			]);
			if (full === null) return c.notFound();
			const prefs = readPrefs(c);
			return c.html(
				page(
					"step io",
					`<h1><a href="/runs/${run.run_id}">${esc(short(run.run_id))}</a> · step ${esc(String(row.step_id))} · ${esc(field)}</h1><p class="kv">Full content (${parsed.sizeBytes?.toLocaleString()} chars) — the database stores a truncated marker; the file is the source of truth.</p>${pre(full, 8_000_000)}`,
					false,
					{ prefs, selfUrl: selfUrl(c) },
				),
			);
		}
		const prefs = readPrefs(c);
		return c.html(
			page(
				"step io",
				`<h1><a href="/runs/${run.run_id}">${esc(short(run.run_id))}</a> · step ${esc(String(row.step_id))} · ${esc(field)}</h1>${pre(String(row.content ?? ""), 8_000_000)}`,
				false,
				{ prefs, selfUrl: selfUrl(c) },
			),
		);
	});

	app.get("/runs/:id/step/:stepId/fragment", async (c) => {
		const run = await resolveRun(client, c.req.param("id"));
		if (!run) return c.notFound();
		const stepResult = await client.execute({
			sql: `SELECT step_row_id, step_id, name, step_type, status,
			         input_json, output_json, error, started_at, finished_at
			      FROM steps WHERE run_id = ? AND step_id = ?`,
			args: [run.run_id, c.req.param("stepId")],
		});
		if (stepResult.rows.length !== 1) return c.notFound();
		const step = stepResult.rows[0];
		const definition = await client.execute({
			sql: "SELECT graph_json, content_json FROM definitions WHERE hash = ?",
			args: [run.probe_hash],
		});
		const graph = tryParse(definition.rows[0]?.graph_json) as
			| { nodes?: GraphNode[] }
			| undefined;
		const definitionContent = tryParse(definition.rows[0]?.content_json) as
			| DefinitionContent
			| undefined;
		const replayState = await readDurableReplayState(
			client,
			run as unknown as Record<string, unknown>,
		);
		const controls = stepActions(
			run as unknown as Record<string, unknown>,
			String(step.step_id),
			String(step.status),
			graph,
			replayState,
			actions,
			`/runs/${encodeURIComponent(run.run_id)}#${stepAnchor(String(step.step_id))}`,
		);
		const stageItem = /^(.+)\[(.+)\]$/.exec(String(step.step_id));
		const attempts = await client.execute({
			sql: `SELECT attempt_id, stage, item_key, agent_name, model_requested,
			         model_observed, attempt_seq, status, input_json, prompt,
			         model_messages, raw_output, parsed_output, finish_reason,
			         error, error_details_json, usage_json, duration_ms
			      FROM attempts
			      WHERE run_id = ? AND (
			              step_row_id = ? OR (
			                step_row_id IS NULL AND ? IS NOT NULL
			                AND stage = ? AND item_key = ?
			              )
			            )
			      ORDER BY attempt_seq`,
			args: [
				run.run_id,
				step.step_row_id,
				stageItem?.[1] ?? null,
				stageItem?.[1] ?? null,
				stageItem?.[2] ?? null,
			],
		});
		// Allowed sets and retry rounds for this run (same maps as on the run page).
		const events = await client.execute({
			sql: "SELECT type, payload_json, created_at FROM run_events WHERE run_id = ? AND type IN ('allowed_sets', 'llm_retry') ORDER BY event_id",
			args: [run.run_id],
		});
		const allowedByAttempt = new Map<string, Record<string, string[]>>();
		for (const row of events.rows) {
			const payload = tryParse(row.payload_json) as
				| {
						stage?: string | null;
						itemKey?: string | null;
						sets?: Record<string, string[]>;
				  }
				| undefined;
			if (!payload?.sets) continue;
			allowedByAttempt.set(
				`${payload.stage ?? ""}|${payload.itemKey ?? ""}`,
				payload.sets,
			);
		}
		const roundInfoByAttempt = attemptRoundInfoById(attempts.rows, events.rows);
		const prefs = readPrefs(c);
		const jsonMode = prefs.json;
		const stepAttempts = attempts.rows;
		const stepCost = sumCosts(
			stepAttempts.map((attempt) => costOfUsage(attempt.usage_json)),
		);
		const promptChars = stepAttempts.reduce(
			(sum, attempt) =>
				sum + (attempt.prompt != null ? String(attempt.prompt).length : 0),
			0,
		);
		const head = `<div class="step-head">${badge(String(step.status))} <span class="mono">${esc(step.step_id)}</span> <span class="kv">${esc(step.name ?? step.step_type)} · ${stepAttempts.length} ${stepAttempts.length === 1 ? "attempt" : "attempts"}${promptChars > 0 ? ` · prompt <span class="mono">${promptChars.toLocaleString()}</span> chars` : ""}${stepCost.total > 0 ? ` · <span class="mono">${fmtCost(stepCost.total)}</span>` : ""} · <a href="/runs/${run.run_id}#${stepAnchor(String(step.step_id))}">run page →</a></span></div>`;
		const io = [
			step.input_json != null
				? `<div class="run-step-io">${ioChip("input")}<div class="cell-io-scroll">${stepIoHtml(step.input_json, String(run.run_id), String(step.step_id), "input", jsonMode)}</div></div>`
				: "",
			step.output_json != null
				? `<div class="run-step-io">${ioChip("output")}<div class="cell-io-scroll">${stepIoHtml(step.output_json, String(run.run_id), String(step.step_id), "output", jsonMode)}</div></div>`
				: "",
			step.error != null
				? `<pre class="diff-del">${esc(step.error)}</pre>`
				: "",
		]
			.filter(Boolean)
			.join("\n");
		const attemptsHtml = stepAttempts
			.map((attempt) =>
				renderAttemptHtml(
					attempt,
					String(run.run_id),
					allowedByAttempt.get(
						`${attempt.stage ?? ""}|${attempt.item_key ?? ""}`,
					),
					{
						jsonMode,
						openAll: false,
						idPrefix: `drawer-${stepAnchor(String(step.step_id))}`,
						schemas: schemasForAttempt(definitionContent?.inferences, attempt),
					},
					roundInfoByAttempt.get(String(attempt.attempt_id)),
				),
			)
			.join("\n");
		return c.html(
			`<h2 class="page-section" data-drawer-heading>Step <span class="mono">${esc(step.step_id)}</span></h2>${head}${controls}<div class="step-body">${io}</div>${attemptsHtml}`,
		);
	});

	app.get("/runs/:id/attempt/:attemptId/fragment", async (c) => {
		const run = await resolveRun(client, c.req.param("id"));
		if (!run) return c.notFound();
		const result = await client.execute({
			sql: `SELECT attempt_id, stage, item_key, agent_name, model_requested,
			         model_observed, attempt_seq, status, input_json, prompt,
			         model_messages, raw_output, parsed_output, finish_reason,
			         error, error_details_json, usage_json, duration_ms
			      FROM attempts
			      WHERE run_id = ? AND (attempt_id = ? OR attempt_id LIKE ?)
			      ORDER BY started_at DESC`,
			args: [
				run.run_id,
				c.req.param("attemptId"),
				`${c.req.param("attemptId")}%`,
			],
		});
		if (result.rows.length !== 1) return c.notFound();
		const attempt = result.rows[0];
		const [allAttempts, events, definition] = await Promise.all([
			client.execute({
				sql: `SELECT attempt_id, stage, item_key, attempt_seq, started_at
				      FROM attempts WHERE run_id = ? ORDER BY started_at, attempt_seq`,
				args: [run.run_id],
			}),
			client.execute({
				sql: "SELECT type, payload_json, created_at FROM run_events WHERE run_id = ? AND type IN ('llm_retry', 'allowed_sets') ORDER BY event_id",
				args: [run.run_id],
			}),
			client.execute({
				sql: "SELECT content_json FROM definitions WHERE hash = ?",
				args: [run.probe_hash],
			}),
		]);
		const roundInfoByAttempt = attemptRoundInfoById(
			allAttempts.rows,
			events.rows,
		);
		const definitionContent = tryParse(definition.rows[0]?.content_json) as
			| DefinitionContent
			| undefined;
		const attemptKey = `${attempt.stage ?? ""}|${attempt.item_key ?? ""}`;
		let allowedSets: Record<string, string[]> | undefined;
		for (const row of events.rows) {
			if (row.type !== "allowed_sets") continue;
			const payload = tryParse(row.payload_json) as
				| {
						stage?: string | null;
						itemKey?: string | null;
						sets?: Record<string, string[]>;
				  }
				| undefined;
			if (
				payload?.sets &&
				`${payload.stage ?? ""}|${payload.itemKey ?? ""}` === attemptKey
			) {
				allowedSets = payload.sets;
			}
		}
		const prefs = readPrefs(c);
		return c.html(
			`<h2 class="page-section" data-drawer-heading>Attempt <span class="mono">${esc(String(attempt.attempt_id))}</span></h2>${renderAttemptHtml(
				attempt,
				String(run.run_id),
				allowedSets,
				{
					jsonMode: prefs.json,
					openAll: false,
					idPrefix: "drawer-attempt",
					cap: 8_000_000,
					fullView: false,
					schemas: schemasForAttempt(definitionContent?.inferences, attempt),
				},
				roundInfoByAttempt.get(String(attempt.attempt_id)),
			)}`,
		);
	});

	app.get("/runs/:id/attempt/:attemptId/:field", async (c) => {
		const run = await resolveRun(client, c.req.param("id"));
		const field = c.req.param("field");
		const allowed = new Set([
			"input",
			"prompt",
			"model_messages",
			"raw_output",
			"parsed_output",
		]);
		if (!run || !allowed.has(field)) return c.notFound();
		const column =
			field === "input"
				? "input_json"
				: field === "parsed_output"
					? "parsed_output"
					: field;
		const result = await client.execute({
			sql: `SELECT attempt_id, stage, item_key, ${column} AS content FROM attempts
			      WHERE run_id = ? AND (attempt_id = ? OR attempt_id LIKE ?)
			      ORDER BY started_at DESC`,
			args: [
				run.run_id,
				c.req.param("attemptId"),
				`${c.req.param("attemptId")}%`,
			],
		});
		if (result.rows.length !== 1 || result.rows[0].content == null) {
			return c.notFound();
		}
		const prefs = readPrefs(c);
		const row = result.rows[0];
		const text = String(row.content);
		const isJson = field !== "prompt" && field !== "raw_output";
		const content = isJson
			? jsonBlock(tryParse(text), 8_000_000, prefs.json)
			: pre(text, 8_000_000);
		return c.html(
			page(
				`${field} · attempt ${short(String(row.attempt_id))}`,
				`<h1>${esc(field)} — attempt <span class="mono">${esc(short(String(row.attempt_id)))}</span></h1>
<p class="kv"><a href="/runs/${run.run_id}">← run ${esc(short(run.run_id))}</a> · ${esc(row.stage ?? "")} ${esc(row.item_key ?? "")} · ${text.length.toLocaleString()} chars</p>
${content}`,
				false,
				{ prefs, selfUrl: selfUrl(c) },
			),
		);
	});

	app.get("/runs/:id/file/:kind", async (c) => {
		const run = await resolveRun(client, c.req.param("id"));
		const kind = c.req.param("kind");
		if (!run || (kind !== "input" && kind !== "result")) {
			return c.notFound();
		}
		const prefs = readPrefs(c);
		try {
			const file = path.resolve(
				".aqven",
				"runs",
				run.probe_id,
				`${run.run_id}.${kind}.json`,
			);
			const text = await readFile(file, "utf8");
			return c.html(
				page(
					`${kind} ${short(run.run_id)}`,
					`<p class="nav"><a href="/runs/${run.run_id}">← run ${esc(short(run.run_id))}</a></p>
<h1>${esc(kind)} <span class="ds-file-tag">run file</span></h1>
<div class="ds-filebar"><span class="mono ds-path">${esc(file)}</span><span class="kv">${text.length.toLocaleString()} chars</span></div>
${jsonBlock(JSON.parse(text), 2_000_000, prefs.json)}`,
					false,
					{ prefs, selfUrl: selfUrl(c) },
				),
			);
		} catch {
			return c.html(
				page(
					"no file",
					`<p class="nav"><a href="/runs/${run.run_id}">← run ${esc(short(run.run_id))}</a></p>
<h1>File not found</h1>
<div class="ds-empty"><span class="ds-empty-icon">∅</span><div>
<div class="ds-empty-title">${esc(kind)}.json does not exist</div>
<div class="mono ds-path">.aqven/runs/${esc(run.probe_id)}/${esc(run.run_id)}.${esc(kind)}.json</div>
<div class="kv">Run from before file storage was introduced? The file may have been deleted from disk.</div>
</div></div>`,
					false,
					{ prefs, selfUrl: selfUrl(c) },
				),
				404,
			);
		}
	});

	const actionResponse = async (
		c: Context,
		fallback: string,
		action: () => Promise<string>,
	): Promise<Response> => {
		try {
			return c.redirect(await action(), 303);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const status = /not found|ambiguous/i.test(message) ? 404 : 409;
			return c.html(
				page(
					"UI action failed",
					`<div class="page-heading"><h1>UI action failed</h1></div><div class="du-alert du-alert-error" role="alert">${esc(message)}</div><p><a class="du-btn du-btn-sm" href="${esc(fallback)}">← Back</a></p>`,
					false,
					{ prefs: readPrefs(c), selfUrl: fallback },
				),
				status,
			);
		}
	};
	const launchContext = async (probeId: string, dataset: string) => {
		const definition = options.probes?.get(probeId)?.definition;
		const probeHash = currentProbeHash(definition);
		if (!definition || !probeHash) {
			throw new RuntimeValidationError(
				"The probe is not registered with a current probe_hash",
			);
		}
		const knownDataset = await client.execute({
			sql: "SELECT dataset_ref FROM runs WHERE dataset_ref = ? LIMIT 1",
			args: [dataset],
		});
		if (!dataset || knownDataset.rows.length === 0) {
			throw new RuntimeValidationError(
				"Choose a dataset from the recorded dataset catalog",
			);
		}
		return { probeHash };
	};

	app.post("/ui-actions/run", async (c) =>
		actionResponse(c, "/", async () => {
			const form = await actionForm(c, [
				"probeId",
				"kind",
				"dataset",
				"smokeLimit",
				"confirm",
				"back",
			]);
			const probeId = form.probeId ?? "";
			const kind = form.kind;
			if (!kind || !isOneOf(RUN_KINDS, kind)) {
				throw new RuntimeValidationError(
					`kind must be ${RUN_KINDS.join(" or ")}`,
				);
			}
			if (form.confirm !== undefined && form.confirm !== "true") {
				throw new RuntimeValidationError("confirm must be true when present");
			}
			const dataset = form.dataset ?? "";
			const { probeHash } = await launchContext(probeId, dataset);
			const smokeLimit = integerField(
				form.smokeLimit,
				"smokeLimit",
				2,
				1,
				1000,
			);
			const back = safeActionBack(
				form.back,
				`/probes/${encodeURIComponent(probeId)}`,
			);
			await actions.launchRun({
				probeId,
				probeHash,
				kind,
				dataset,
				smokeLimit,
				confirm: form.confirm === "true",
			});
			return back;
		}),
	);

	app.post("/ui-actions/stabilize", async (c) =>
		actionResponse(c, "/", async () => {
			const form = await actionForm(c, [
				"probeId",
				"dataset",
				"n",
				"confirm",
				"back",
			]);
			const probeId = form.probeId ?? "";
			if (form.confirm !== undefined && form.confirm !== "true") {
				throw new RuntimeValidationError("confirm must be true when present");
			}
			const dataset = form.dataset ?? "";
			const { probeHash } = await launchContext(probeId, dataset);
			const n = integerField(form.n, "n", 10, 2, 100);
			const back = safeActionBack(
				form.back,
				`/probes/${encodeURIComponent(probeId)}`,
			);
			await actions.launchStability({
				probeId,
				probeHash,
				dataset,
				n,
				confirm: form.confirm === "true",
			});
			return back;
		}),
	);

	app.post("/ui-actions/replay", async (c) =>
		actionResponse(c, "/", async () => {
			const form = await actionForm(c, ["runId", "stepId", "back"]);
			const runId = form.runId ?? "";
			const stepId = form.stepId ?? "";
			await actions.replay(runId, stepId);
			return safeActionBack(
				form.back,
				`/runs/${encodeURIComponent(runId)}#${stepAnchor(stepId)}`,
			);
		}),
	);

	app.post("/ui-actions/pause", async (c) =>
		actionResponse(c, "/", async () => {
			const form = await actionForm(c, ["runId", "back"]);
			const runId = form.runId ?? "";
			await actions.pause(runId);
			return safeActionBack(form.back, `/runs/${encodeURIComponent(runId)}`);
		}),
	);

	app.post("/ui-actions/unpause", async (c) =>
		actionResponse(c, "/", async () => {
			const form = await actionForm(c, ["runId", "back"]);
			const runId = form.runId ?? "";
			await actions.unpause(runId);
			return safeActionBack(form.back, `/runs/${encodeURIComponent(runId)}`);
		}),
	);

	app.post("/ui-actions/stop", async (c) =>
		actionResponse(c, "/", async () => {
			const form = await actionForm(c, ["runId", "matrix", "back"]);
			const runId = form.runId ?? "";
			if (form.matrix !== undefined && form.matrix !== "true") {
				throw new RuntimeValidationError("matrix must be true when present");
			}
			if (form.matrix === "true") await actions.stopMatrix(runId);
			else await actions.stop(runId);
			return safeActionBack(form.back, `/runs/${encodeURIComponent(runId)}`);
		}),
	);

	app.post("/ui-actions/resume", async (c) =>
		actionResponse(c, "/", async () => {
			const form = await actionForm(c, ["runId", "restart", "matrix", "back"]);
			const runId = form.runId ?? "";
			if (
				(form.matrix !== undefined && form.matrix !== "true") ||
				(form.restart !== undefined && form.restart !== "true")
			) {
				throw new RuntimeValidationError(
					"matrix/restart must be true when present",
				);
			}
			if (form.matrix === "true" && form.restart === "true") {
				throw new RuntimeValidationError(
					"Matrix Resume failed does not accept restart",
				);
			}
			if (form.matrix === "true") await actions.resumeMatrix(runId);
			else await actions.resume(runId, form.restart === "true");
			return safeActionBack(form.back, `/runs/${encodeURIComponent(runId)}`);
		}),
	);

	// Run-vs-golden report recompute (owner 2026-11-24): deterministic derive
	// refresh — no owner-confirm; origin guard on /ui-actions/* as for every
	// mutation; one recompute at a time per run (409 on a concurrent request).
	app.post("/ui-actions/run-golden-recompute", async (c) =>
		actionResponse(c, "/", async () => {
			const form = await actionForm(c, ["runId", "back"]);
			const runId = form.runId ?? "";
			const recomputed = await runGoldenRecompute.recompute(runId);
			return safeActionBack(
				form.back,
				`/runs/${encodeURIComponent(recomputed.runId)}?tab=golden`,
			);
		}),
	);

	app.post("/matrix/:id/recompute", async (c) => {
		const matrixId = c.req.param("id");
		try {
			await lifecycle.matrixCompleted(matrixId, lifecycleContext);
			return c.redirect(`/matrix/${encodeURIComponent(matrixId)}`);
		} catch (error) {
			return c.html(
				page(
					"stability recompute failed",
					`<h1>Stability recompute failed</h1><div class="du-alert du-alert-error">${esc(error instanceof Error ? error.message : String(error))}</div><p><a href="/matrix/${encodeURIComponent(matrixId)}">← Back to matrix</a></p>`,
					false,
					{ prefs: readPrefs(c), selfUrl: selfUrl(c) },
				),
				500,
			);
		}
	});

	app.get("/matrix/:id/fields", async (c) => {
		const stateQuery = c.req.query("state");
		const estateQuery = c.req.query("estate");
		const sortQuery = c.req.query("csort");
		const state =
			stateQuery === "flaky" || stateQuery === "stable" ? stateQuery : "all";
		const estate =
			estateQuery === "unstable" || estateQuery === "exact"
				? estateQuery
				: "all";
		const csort =
			sortQuery === "min" || sortQuery === "entity" ? sortQuery : "mean";
		const viewQuery = c.req.query("view");
		const groupBy = c.req.query("groupBy") === "strict" ? "strict" : "none";
		return c.html(
			await matrixFieldsDataPage(
				c.req.param("id"),
				{ prefs: readPrefs(c), selfUrl: selfUrl(c) },
				{
					fields: c.req.query("fields"),
					state,
					estate,
					csort,
					q: c.req.query("q"),
					groupBy,
					view:
						viewQuery === "values" || viewQuery === "clusters"
							? viewQuery
							: "items",
				},
				lifecycleContext,
			),
		);
	});

	app.get("/matrix/:id", async (c) => {
		const prefs = readPrefs(c);
		const tabQuery = c.req.query("tab");
		const issueQuery = c.req.query("issue");
		const sortQuery = c.req.query("sort");
		const tab =
			tabQuery === "runs" ||
			tabQuery === "fields" ||
			tabQuery === "partition" ||
			tabQuery === "workflow"
				? tabQuery
				: "issues";
		const issue =
			issueQuery === "blind" || issueQuery === "flaky" ? issueQuery : "all";
		const sort =
			sortQuery === "score" || sortQuery === "name" ? sortQuery : "presence";
		return c.html(
			await matrixPage(
				client,
				c.req.param("id"),
				{
					prefs,
					selfUrl: selfUrl(c),
					tab,
					issue,
					sort,
					all: c.req.query("all") === "1",
				},
				options.probes,
				config,
				actions,
			),
		);
	});

	app.get("/compare", async (c) => {
		const a = c.req.query("a");
		const b = c.req.query("b");
		const prefs = readPrefs(c);
		if (!a) {
			return c.html(
				page(
					"compare",
					'<h1>Compare</h1><p class="kv">Provide ?a= and ?b= (run ids or prefixes).</p>',
					false,
					{ prefs, selfUrl: selfUrl(c) },
				),
				400,
			);
		}
		return c.html(
			await comparePage(client, a, b, {
				prefs,
				selfUrl: selfUrl(c),
			}),
		);
	});

	// node:http adapter (zero extra deps): Request → app.fetch → Response.
	const server = createServer(async (req, res) => {
		try {
			const url = `http://localhost:${options.port}${req.url ?? "/"}`;
			const headers = new Headers();
			for (const [key, value] of Object.entries(req.headers)) {
				if (typeof value === "string") headers.set(key, value);
			}
			const method = req.method ?? "GET";
			const hasBody = method !== "GET" && method !== "HEAD";
			const init: RequestInit & { duplex?: "half" } = {
				method,
				headers,
				...(hasBody
					? {
							body: Readable.toWeb(req) as unknown as BodyInit,
							duplex: "half" as const,
						}
					: {}),
			};
			const response = await app.fetch(new Request(url, init));
			// Set-Cookie cannot pass through Object.fromEntries because Headers
			// merges duplicates into one header; getSetCookie() preserves the list.
			const { "set-cookie": _droppedSetCookie, ...flatHeaders } =
				Object.fromEntries(response.headers) as Record<string, string>;
			const setCookies =
				typeof response.headers.getSetCookie === "function"
					? response.headers.getSetCookie()
					: [];
			res.writeHead(response.status, {
				...flatHeaders,
				...(setCookies.length > 0 ? { "set-cookie": setCookies } : {}),
			});
			const buffer = Buffer.from(await response.arrayBuffer());
			res.end(buffer);
		} catch (error) {
			res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
			res.end(error instanceof Error ? error.stack : String(error));
		}
	});
	await new Promise<void>((resolve) =>
		server.listen(options.port, "127.0.0.1", resolve),
	);
	return {
		port: options.port,
		close: () => {
			server.close();
			actions.close();
			client.close();
		},
	};
}
