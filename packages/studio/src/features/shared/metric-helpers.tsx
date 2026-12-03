import { TONE_BADGE_SOFT, Tip } from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { fmtNumber, fmtPct, fmtUsd } from "@/lib/format";
import { glossaryEntry } from "@/lib/glossary";
import { fmtBytes } from "@/lib/lazy-body";
import { metricKindMeta, metricPolarityMeta, ratioTone } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type { MetricPolarity } from "@aqven/db/enums";
import type { MetricContract, MetricTarget, Tone } from "@aqven/shared";
import { type ReactNode, useState } from "react";

export const DIST_PALETTE = [
	"var(--accent)",
	"var(--success)",
	"var(--info)",
	"var(--warning)",
	"var(--error)",
	"var(--secondary-foreground)",
];

/**
 * Pure identifier-casing formatter for raw metric slugs (kebab-case, snake_case,
 * camelCase) when no glossary entry exists. Never rewrites domain words; preserves
 * existing multi-word labels and uppercase acronyms (ID, LLM, F1, USD, P95).
 */
export function humanizeMetricName(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes(" ")) return trimmed;
	const spaced = trimmed
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.replace(/[-_]+/g, " ")
		.trim();
	const words = spaced.split(/\s+/);
	return words
		.map((w, idx) => {
			const isAcronym =
				w.length >= 2 && w === w.toUpperCase() && /[A-Z]/.test(w);
			if (isAcronym) return w;
			const lower = w.toLowerCase();
			if (idx === 0) return lower.charAt(0).toUpperCase() + lower.slice(1);
			return lower;
		})
		.join(" ");
}

export function resolveMetricDisplayLabel(name: string): string {
	const entry = glossaryEntry(name);
	return entry.known ? entry.label : humanizeMetricName(name);
}

export function formatMetricScalar(
	val: number | null | undefined,
	unit?: string,
): string {
	if (val == null || !Number.isFinite(val)) return "n/a";
	switch (unit) {
		case "usd":
			return fmtUsd(val);
		case "ms":
			return `${fmtNumber(val)} ms`;
		case "s":
			return `${val.toFixed(1)}s`;
		case "ratio":
			return fmtPct(val, 1);
		case "bytes":
			return fmtBytes(val);
		case "tokens":
			return `${fmtNumber(val)} tok`;
		case "count":
		case undefined:
			return fmtNumber(val);
		default:
			return `${fmtNumber(val)} ${unit}`;
	}
}

/** Concise target comparator without leading "target " prefix (for Target table columns). */
export function formatTargetValueOnly(
	target?: number | MetricTarget,
	unit?: string,
): string | null {
	if (target === undefined) return null;
	if (typeof target === "number") {
		return formatMetricScalar(target, unit);
	}
	if (target.min !== undefined && target.max !== undefined) {
		return `${formatMetricScalar(target.min, unit)}..${formatMetricScalar(target.max, unit)}`;
	}
	if (target.min !== undefined) {
		return `≥ ${formatMetricScalar(target.min, unit)}`;
	}
	if (target.max !== undefined) {
		return `≤ ${formatMetricScalar(target.max, unit)}`;
	}
	return null;
}

export function formatTargetText(
	target?: number | MetricTarget,
	unit?: string,
): string | null {
	const val = formatTargetValueOnly(target, unit);
	return val ? `target ${val}` : null;
}

export function thresholdOfTarget(
	target?: number | MetricTarget,
): number | undefined {
	if (typeof target === "number") return target;
	if (target?.min !== undefined) return target.min;
	if (target?.max !== undefined) return target.max;
	return undefined;
}

export function evaluateTargetTone(
	val: number | null,
	target?: number | MetricTarget,
	polarity?: MetricPolarity,
): Tone {
	if (val == null) return "neutral";
	if (target !== undefined) {
		if (typeof target === "number") {
			if (polarity === "lower") return val <= target ? "success" : "error";
			if (polarity === "higher") return val >= target ? "success" : "error";
			return val === target ? "success" : "warning";
		}
		const minOk = target.min === undefined || val >= target.min;
		const maxOk = target.max === undefined || val <= target.max;
		return minOk && maxOk ? "success" : "error";
	}
	if (polarity === "lower") return val === 0 ? "success" : "warning";
	if (polarity === "higher") return ratioTone(val);
	return "neutral";
}

export function formatFormulaLabel(
	formula: string,
	prefix = "formula",
): string {
	const trimmed = formula.trim();
	const prefixWithColon = `${prefix}:`;
	return trimmed.startsWith(prefixWithColon)
		? trimmed
		: `${prefixWithColon} ${trimmed}`;
}

export function FormulaDisclosureBadge({
	expression,
	prefix = "formula",
	label = "Formula",
	rawKey,
	open: controlledOpen,
	onToggle,
}: {
	expression: string;
	prefix?: string;
	label?: string;
	rawKey?: string;
	open?: boolean;
	onToggle?: () => void;
}) {
	const [internalOpen, setInternalOpen] = useState(false);
	const isControlled = controlledOpen !== undefined && onToggle !== undefined;
	const isOpen = isControlled ? controlledOpen : internalOpen;
	const full = formatFormulaLabel(expression, prefix);
	const toggle = () => {
		if (isControlled) onToggle();
		else setInternalOpen((prev) => !prev);
	};

	const tipContent = (
		<span className="block space-y-0.5 font-mono text-[11px]">
			{rawKey && (
				<span className="block text-[10px] text-muted-foreground">
					key: {rawKey}
				</span>
			)}
			<span className="block break-words">{full}</span>
		</span>
	);

	const trigger = (
		<Tip content={tipContent}>
			<button
				type="button"
				aria-label={full}
				aria-expanded={isOpen}
				onClick={(e) => {
					e.stopPropagation();
					toggle();
				}}
				className={cn(
					"inline-flex cursor-pointer items-center gap-1 rounded-[5px] border px-1.5 py-0.5 text-[10px] font-medium transition-colors",
					isOpen
						? "border-accent/50 bg-accent/10 text-accent"
						: "border-border/70 bg-muted/40 text-secondary-foreground hover:border-border hover:text-foreground",
				)}
			>
				<span className="font-mono italic opacity-80">ƒ</span>
				<span>{isOpen ? `Hide ${label.toLowerCase()}` : label}</span>
			</button>
		</Tip>
	);

	if (isControlled) {
		return trigger;
	}

	return (
		<span className="inline-flex flex-wrap items-center gap-1.5">
			{trigger}
			{isOpen && (
				<code className="rounded border border-border/60 bg-muted/40 px-2 py-0.5 font-mono text-[11px] break-words text-secondary-foreground">
					{rawKey ? `${rawKey} — ${full}` : full}
				</code>
			)}
		</span>
	);
}

export function MetricHeader({
	m,
	label,
	effectiveKind,
	evaluatedValue,
	targetBadgeExtra,
}: {
	m: MetricContract;
	label: string;
	effectiveKind?: string;
	evaluatedValue?: number | null;
	targetBadgeExtra?: ReactNode;
}) {
	const [formulaOpen, setFormulaOpen] = useState(false);
	const displayLabel =
		label === m.name ? resolveMetricDisplayLabel(m.name) : label;
	const rawSlugDiffers = m.name !== displayLabel;
	const targetTxt = formatTargetText(m.target, m.unit);
	const kindValue = m.kind ?? effectiveKind;
	const kindMeta = kindValue ? metricKindMeta(kindValue) : null;
	const polarityMeta = m.polarity ? metricPolarityMeta(m.polarity) : null;
	const hasEvaluatedTarget =
		m.target !== undefined &&
		evaluatedValue !== undefined &&
		evaluatedValue !== null &&
		Number.isFinite(evaluatedValue);
	const targetTone = hasEvaluatedTarget
		? evaluateTargetTone(evaluatedValue, m.target, m.polarity)
		: "neutral";

	/* Quiet dot-separated metadata (never duplicate unit === kind like "ratio · ratio"). */
	const metaParts: string[] = [];
	if (kindMeta?.known) {
		metaParts.push(kindMeta.label);
	}
	if (m.unit && m.unit !== kindMeta?.label) {
		metaParts.push(m.unit);
	}
	if (polarityMeta?.known && m.polarity !== "neutral") {
		metaParts.push(polarityMeta.label);
	}
	/* Declarative un-evaluated target (when no targetBadgeExtra or evaluatedValue) goes into quiet metadata. */
	if (targetTxt && !hasEvaluatedTarget && !targetBadgeExtra) {
		metaParts.push(targetTxt);
	}

	const showDesc = Boolean(
		m.desc && (!m.formula || m.desc.trim() !== m.formula.trim()),
	);

	return (
		<div data-metric={m.name} className="space-y-1">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2">
					{rawSlugDiffers ? (
						<Tip
							content={<span className="font-mono text-[11px]">{m.name}</span>}
						>
							<span
								// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor
								tabIndex={0}
								className="cursor-help text-xs font-semibold text-foreground"
							>
								{displayLabel}
							</span>
						</Tip>
					) : (
						<span className="text-xs font-semibold text-foreground">
							{displayLabel}
						</span>
					)}
					{m.primary ? (
						<Badge
							variant="outline"
							className={cn("h-4 px-1.5 text-[10px]", TONE_BADGE_SOFT.info)}
						>
							{m.headlineKey ? `primary · ${m.headlineKey}` : "primary"}
						</Badge>
					) : m.headlineKey ? (
						<Badge
							variant="outline"
							className={cn("h-4 px-1.5 text-[10px]", TONE_BADGE_SOFT.neutral)}
						>
							headline · {m.headlineKey}
						</Badge>
					) : null}
					{kindMeta && !kindMeta.known && (
						<Badge
							variant="outline"
							data-unknown="true"
							className={cn(
								"h-4 px-1.5 font-mono text-[10px]",
								TONE_BADGE_SOFT.neutral,
							)}
						>
							{kindMeta.label}
						</Badge>
					)}
					{polarityMeta && !polarityMeta.known && (
						<Badge
							variant="outline"
							data-unknown="true"
							className={cn(
								"h-4 px-1.5 font-mono text-[10px]",
								TONE_BADGE_SOFT.neutral,
							)}
						>
							{polarityMeta.label}
						</Badge>
					)}
					{metaParts.length > 0 && (
						<span className="text-[11px] text-muted-foreground">
							{metaParts.join(" · ")}
						</span>
					)}
				</div>
				{(m.formula || hasEvaluatedTarget || targetBadgeExtra) && (
					<div className="flex flex-wrap items-center gap-1.5">
						{targetBadgeExtra ? (
							targetBadgeExtra
						) : hasEvaluatedTarget && targetTxt ? (
							<Badge
								variant="outline"
								className={cn(
									"h-4 px-1.5 font-mono text-[10px] tabular-nums",
									TONE_BADGE_SOFT[targetTone],
								)}
							>
								{targetTone === "success"
									? "✓ "
									: targetTone === "error"
										? "× "
										: ""}
								{targetTxt}
							</Badge>
						) : null}
						{m.formula && (
							<FormulaDisclosureBadge
								expression={m.formula}
								rawKey={rawSlugDiffers ? m.name : undefined}
								open={formulaOpen}
								onToggle={() => setFormulaOpen((prev) => !prev)}
							/>
						)}
					</div>
				)}
			</div>
			{showDesc && (
				<div className="text-[11px] text-secondary-foreground">{m.desc}</div>
			)}
			{m.formula && formulaOpen && (
				<code className="block rounded border border-border/60 bg-muted/40 px-2.5 py-1 font-mono text-[11px] break-words text-secondary-foreground">
					{rawSlugDiffers ? `${m.name} — ` : ""}
					{formatFormulaLabel(m.formula)}
				</code>
			)}
		</div>
	);
}
