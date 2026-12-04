import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { type ReactNode, useState } from "react";
import { CopyButton } from "./copy";
import { ScoreBar } from "./meters";
import { NaBadge } from "./na-badge";

const DEFAULT_CHIP_MAX_CHARS = 76;
const DEFAULT_CHIP_PREVIEW_ITEMS = 2;

/**
 * True when `value` is a plain non-null object OR a non-empty array containing
 * at least one non-null object or nested array. Scalar arrays (`["a", "b"]`,
 * `[1, 2]`) and empty arrays (`[]`) return `false`.
 */
export function isStructuredFieldValue(value: unknown): boolean {
	if (value === null || typeof value !== "object") return false;
	if (Array.isArray(value)) {
		return (
			value.length > 0 &&
			value.some((item) => item !== null && typeof item === "object")
		);
	}
	return true;
}

/**
 * Recursively omits `null` and `undefined` object properties while preserving
 * array elements and primitive values (`0`, `false`, `""`).
 */
export function stripNullishDeep(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => stripNullishDeep(item));
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			if (v === null || v === undefined) continue;
			out[k] = stripNullishDeep(v);
		}
		return out;
	}
	return value;
}

function sortKeysDeep(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => sortKeysDeep(item));
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		const keys = Object.keys(value as Record<string, unknown>).sort();
		for (const k of keys) {
			out[k] = sortKeysDeep((value as Record<string, unknown>)[k]);
		}
		return out;
	}
	return value;
}

function formatInlineNested(value: unknown): string {
	if (typeof value === "string") return JSON.stringify(value);
	if (
		typeof value === "number" ||
		typeof value === "boolean" ||
		value === null
	) {
		return String(value);
	}
	if (value === undefined) return "null";
	if (Array.isArray(value)) {
		return `[${value.map((item) => formatInlineNested(item)).join(", ")}]`;
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		return `{${entries.map(([k, v]) => `${k}: ${formatInlineNested(v)}`).join(", ")}}`;
	}
	return String(value);
}

function formatUntruncatedSummary(value: unknown): string {
	const stripped = stripNullishDeep(value);
	if (
		stripped !== null &&
		typeof stripped === "object" &&
		!Array.isArray(stripped)
	) {
		const entries = Object.entries(stripped as Record<string, unknown>);
		if (entries.length === 0) return "{}";
		return entries.map(([k, v]) => `${k}: ${formatInlineNested(v)}`).join(", ");
	}
	return formatInlineNested(stripped);
}

/**
 * Formats a single structured item concisely on one scannable line of
 * non-null `key: val` pairs, capping display length cleanly with `…`.
 */
export function summarizeStructuredItem(
	value: unknown,
	maxChars = DEFAULT_CHIP_MAX_CHARS,
): string {
	const full = formatUntruncatedSummary(value);
	if (full.length <= maxChars) return full;
	return `${full.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Deterministic text serializer for arbitrary field values:
 * - `null` / `undefined` / `""` / `[]` -> `null`
 * - scalar arrays -> joined with `", "`
 * - objects / arrays-of-objects -> canonical stripped JSON (never `[object Object]`)
 */
export function formatFieldValueText(value: unknown): string | null {
	if (value == null || value === "") return null;
	if (Array.isArray(value)) {
		if (value.length === 0) return null;
		if (isStructuredFieldValue(value)) {
			return JSON.stringify(sortKeysDeep(stripNullishDeep(value)));
		}
		return value.map((v) => (v == null ? "null" : String(v))).join(", ");
	}
	if (typeof value === "object") {
		return JSON.stringify(sortKeysDeep(stripNullishDeep(value)));
	}
	return String(value);
}

function StructuredChipsPreview({
	value,
	maxItems = DEFAULT_CHIP_PREVIEW_ITEMS,
	showCount = false,
	warn = false,
}: {
	value: unknown;
	maxItems?: number;
	showCount?: boolean;
	warn?: boolean;
}) {
	if (
		value == null ||
		value === "" ||
		(Array.isArray(value) && value.length === 0)
	) {
		return (
			<span
				className={cn(
					"text-xs",
					warn ? "text-warning" : "text-muted-foreground",
				)}
			>
				—
			</span>
		);
	}

	if (!isStructuredFieldValue(value)) {
		return (
			<span className={cn("text-xs", warn && "text-warning")}>
				{formatFieldValueText(value) ?? "—"}
			</span>
		);
	}

	const items = Array.isArray(value) ? value : [value];
	const visible = items.slice(0, maxItems);
	const remaining = items.length - visible.length;

	return (
		<span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1">
			{showCount && Array.isArray(value) && (
				<span
					className={cn(
						"font-mono text-[10px] tabular-nums",
						warn ? "font-medium text-warning" : "text-muted-foreground",
					)}
				>
					{items.length} {items.length === 1 ? "item" : "items"}
				</span>
			)}
			{visible.map((item, idx) => {
				const full = formatUntruncatedSummary(item);
				const short = summarizeStructuredItem(item);
				return (
					<code
						key={`${idx}-${short}`}
						title={full}
						className={cn(
							"inline-block max-w-[42ch] truncate rounded border px-1.5 py-0.5 font-mono text-[11px] leading-snug",
							warn
								? "border-warning/40 bg-warning/10 text-warning"
								: "border-border/70 bg-muted/45 text-foreground",
						)}
					>
						{short}
					</code>
				);
			})}
			{remaining > 0 && (
				<Badge
					variant="outline"
					className="h-4 px-1.5 font-mono text-[10px] text-muted-foreground tabular-nums"
				>
					+{remaining} more
				</Badge>
			)}
		</span>
	);
}

function JsonToggleButton({
	expanded,
	onToggle,
}: {
	expanded: boolean;
	onToggle: () => void;
}) {
	return (
		<button
			type="button"
			aria-label="Toggle pretty JSON"
			aria-expanded={expanded}
			onClick={(e) => {
				e.stopPropagation();
				onToggle();
			}}
			className={cn(
				"inline-flex h-5 shrink-0 cursor-pointer items-center rounded border px-1.5 font-mono text-[10px] leading-none transition-colors",
				expanded
					? "border-accent/60 bg-accent/10 text-accent"
					: "border-border/80 bg-muted/60 text-secondary-foreground hover:border-border hover:text-foreground",
			)}
		>
			{"{…}"}
		</button>
	);
}

/**
 * Compact structured cell for a single object or array-of-objects value,
 * with inline `{…}` expansion to untruncated Pretty JSON + Copy.
 */
export function StructuredValueCell({
	value,
	notApplicable = false,
	defaultExpanded = false,
}: {
	value: unknown;
	notApplicable?: boolean;
	defaultExpanded?: boolean;
}) {
	const [expanded, setExpanded] = useState(defaultExpanded);
	const pretty = JSON.stringify(value, null, 2);

	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<div className="flex flex-wrap items-center gap-1.5">
				<StructuredChipsPreview value={value} />
				<JsonToggleButton
					expanded={expanded}
					onToggle={() => setExpanded((prev) => !prev)}
				/>
				{notApplicable && <NaBadge reason="skipped as not applicable" />}
			</div>
			{expanded && (
				// biome-ignore lint/a11y/useKeyWithClickEvents: stopPropagation container prevents parent table row drawer click
				<div className="space-y-1" onClick={(e) => e.stopPropagation()}>
					<div className="flex items-center justify-between gap-2">
						<span className="font-mono text-[10px] text-muted-foreground">
							Pretty JSON
						</span>
						<div className="flex items-center gap-1.5">
							<CopyButton value={() => pretty} label="Copy" />
							<button
								type="button"
								onClick={(e) => {
									e.stopPropagation();
									setExpanded(false);
								}}
								className="cursor-pointer text-[10px] font-medium text-accent underline-offset-2 hover:underline"
							>
								Collapse
							</button>
						</div>
					</div>
					<pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-border/70 bg-muted/40 p-2 font-mono text-[11px] leading-relaxed">
						{pretty}
					</pre>
				</div>
			)}
		</div>
	);
}

/**
 * Compact `Reference (Golden) ↔ Run` structured comparison cell with `{…}`
 * toggle to either single Pretty JSON (when identical) or 2-panel Pretty JSON
 * diff (`Reference (Golden)` vs `Run`), highlighting failed gates cleanly.
 */
export function StructuredComparisonCell({
	goldenValue,
	runValue,
	same,
	passed,
	scoreBar,
	defaultExpanded = false,
}: {
	goldenValue: unknown;
	runValue: unknown;
	same: boolean;
	passed: boolean;
	scoreBar?: ReactNode;
	defaultExpanded?: boolean;
}) {
	const [expanded, setExpanded] = useState(defaultExpanded);

	if (same && passed) {
		const pretty = JSON.stringify(goldenValue, null, 2);
		return (
			<div className="flex min-w-0 flex-col gap-1">
				<div className="flex flex-wrap items-center gap-1.5">
					<StructuredChipsPreview value={goldenValue} />
					<JsonToggleButton
						expanded={expanded}
						onToggle={() => setExpanded((prev) => !prev)}
					/>
				</div>
				{expanded && (
					// biome-ignore lint/a11y/useKeyWithClickEvents: stopPropagation container prevents parent table row drawer click
					<div
						className="space-y-1 pt-0.5"
						onClick={(e) => e.stopPropagation()}
					>
						<div className="flex items-center justify-between gap-2">
							<span className="font-mono text-[10px] text-muted-foreground">
								Pretty JSON
							</span>
							<div className="flex items-center gap-1.5">
								<CopyButton value={() => pretty} label="Copy" />
								<button
									type="button"
									onClick={(e) => {
										e.stopPropagation();
										setExpanded(false);
									}}
									className="cursor-pointer text-[10px] font-medium text-accent underline-offset-2 hover:underline"
								>
									Collapse
								</button>
							</div>
						</div>
						<pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-border/70 bg-muted/40 p-2 font-mono text-[11px] leading-relaxed">
							{pretty}
						</pre>
					</div>
				)}
				{scoreBar}
			</div>
		);
	}

	const goldenEmpty = goldenValue == null || goldenValue === "";
	const runEmpty = runValue == null || runValue === "";
	const prettyG = goldenEmpty ? null : JSON.stringify(goldenValue, null, 2);
	const prettyC = runEmpty ? null : JSON.stringify(runValue, null, 2);

	return (
		<div className="flex min-w-0 flex-col gap-1">
			<div className="flex flex-wrap items-center gap-1.5 text-xs">
				<StructuredChipsPreview value={goldenValue} showCount />
				<span className="text-muted-foreground"> ↔ </span>
				<StructuredChipsPreview value={runValue} showCount warn={!passed} />
				<JsonToggleButton
					expanded={expanded}
					onToggle={() => setExpanded((prev) => !prev)}
				/>
			</div>
			{expanded && (
				// biome-ignore lint/a11y/useKeyWithClickEvents: stopPropagation container prevents parent table row drawer click
				<div
					className="space-y-1.5 pt-0.5"
					onClick={(e) => e.stopPropagation()}
				>
					<div className="flex items-center justify-end">
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								setExpanded(false);
							}}
							className="cursor-pointer text-[10px] font-medium text-accent underline-offset-2 hover:underline"
						>
							Collapse
						</button>
					</div>
					<div className="grid grid-cols-1 gap-2">
						<div className="min-w-0 space-y-1">
							<div className="flex items-center justify-between gap-1.5">
								<span className="font-mono text-[10px] font-medium text-muted-foreground">
									Reference (Golden)
								</span>
								{prettyG !== null && (
									<CopyButton value={() => prettyG} label="Copy" />
								)}
							</div>
							{prettyG !== null ? (
								<pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-border/70 bg-muted/40 p-2 font-mono text-[11px] leading-relaxed">
									{prettyG}
								</pre>
							) : (
								<div className="rounded border border-border/70 bg-muted/40 p-2 font-mono text-[11px] text-muted-foreground">
									—
								</div>
							)}
						</div>
						<div className="min-w-0 space-y-1">
							<div className="flex items-center justify-between gap-1.5">
								<span
									className={cn(
										"font-mono text-[10px] font-medium",
										!passed ? "text-warning" : "text-muted-foreground",
									)}
								>
									Run
								</span>
								{prettyC !== null && (
									<CopyButton value={() => prettyC} label="Copy" />
								)}
							</div>
							{prettyC !== null ? (
								<pre
									className={cn(
										"max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border bg-muted/40 p-2 font-mono text-[11px] leading-relaxed",
										!passed ? "border-warning/40" : "border-border/70",
									)}
								>
									{prettyC}
								</pre>
							) : (
								<div
									className={cn(
										"rounded border bg-muted/40 p-2 font-mono text-[11px]",
										!passed
											? "border-warning/40 text-warning"
											: "border-border/70 text-muted-foreground",
									)}
								>
									—
								</div>
							)}
						</div>
					</div>
				</div>
			)}
			{scoreBar}
		</div>
	);
}

/** Convenience helper for rendering ScoreBar inside StructuredComparisonCell. */
export function renderOptionalScoreBar(
	show: boolean,
	score: number,
	threshold: number,
): ReactNode {
	if (!show) return undefined;
	return <ScoreBar score={score} threshold={threshold} showThreshold={false} />;
}
