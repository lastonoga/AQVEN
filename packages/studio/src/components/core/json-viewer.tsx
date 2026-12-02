import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { Braces, ChevronRight, Download } from "lucide-react";
/**
 * JsonViewer — pretty JSON with syntax highlight, expand/collapse, copy and
 * FULL access (§1.4, R5/R13). Never serializes while collapsed, and switches
 * above HIGHLIGHT_LIMIT to chunked plain-text <pre> with Show +150k, Show all,
 * and Download .json to prevent multi-MB DOM freezes.
 * Vertical scroll lives ONLY inside the pre block (R27).
 */
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { CopyButton } from "./copy";

export const HIGHLIGHT_LIMIT = 50_000;
export const INITIAL_CHUNK = 50_000;
export const CHUNK_STEP = 150_000;

const JSON_TOKEN =
	/("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

function highlight(json: string): ReactNode[] {
	const out: ReactNode[] = [];
	let last = 0;
	let i = 0;
	for (const m of json.matchAll(JSON_TOKEN)) {
		const index = m.index ?? 0;
		if (index > last) out.push(json.slice(last, index));
		const token = m[0];
		let cls = "text-warning"; // number
		if (token.startsWith('"')) {
			cls = token.trimEnd().endsWith(":")
				? "text-accent" // key
				: "text-success"; // string
		} else if (token === "true" || token === "false") {
			cls = "text-info";
		} else if (token === "null") {
			cls = "text-muted-foreground italic";
		}
		out.push(
			<span key={i++} className={cls}>
				{token}
			</span>,
		);
		last = index + token.length;
	}
	if (last < json.length) out.push(json.slice(last));
	return out;
}

/** Structural header hint computed in O(1)/O(keys) without calling JSON.stringify. */
function collapsedHint(data: unknown): string {
	if (data === null || data === undefined) return "null";
	if (typeof data === "string") {
		return `string (${data.length.toLocaleString("en-US")} chars)`;
	}
	if (typeof data === "number" || typeof data === "boolean") {
		return String(data);
	}
	if (Array.isArray(data)) {
		return `[${data.length.toLocaleString("en-US")} ${data.length === 1 ? "item" : "items"}]`;
	}
	if (typeof data === "object") {
		const count = Object.keys(data).length;
		return `{${count.toLocaleString("en-US")} ${count === 1 ? "key" : "keys"}}`;
	}
	return String(data);
}

function downloadJsonFile(json: string, title: string) {
	const blob = new Blob([json], { type: "application/json" });
	const url = URL.createObjectURL(blob);
	const anchor = document.createElement("a");
	anchor.href = url;
	const safeTitle =
		title.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-|-$/g, "") || "data";
	anchor.download = safeTitle.endsWith(".json")
		? safeTitle
		: `${safeTitle}.json`;
	document.body.appendChild(anchor);
	anchor.click();
	anchor.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function JsonViewer({
	data,
	rawJson,
	title = "JSON",
	defaultOpen = false,
	open: controlledOpen,
	onOpenChange,
	className,
}: {
	data: unknown;
	/** Already validated/formatted JSON text. Used for lossless message traces;
	 *  ordinary callers should keep passing data. */
	rawJson?: string;
	title?: string;
	defaultOpen?: boolean;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	className?: string;
}) {
	const [internalOpen, setInternalOpen] = useState(defaultOpen);
	const isControlled = controlledOpen !== undefined;
	const open = isControlled ? controlledOpen : internalOpen;
	const handleOpenChange = (next: boolean) => {
		if (!isControlled) setInternalOpen(next);
		onOpenChange?.(next);
	};

	const json = useMemo(() => {
		if (!open) return null;
		return rawJson ?? JSON.stringify(data ?? null, null, 2) ?? "null";
	}, [open, rawJson, data]);

	const [visibleChars, setVisibleChars] = useState(INITIAL_CHUNK);
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset display pagination whenever the resolved JSON text changes
	useEffect(() => {
		setVisibleChars(INITIAL_CHUNK);
	}, [json]);

	const highlighted = useMemo(() => {
		if (!json || json.length > HIGHLIGHT_LIMIT) return null;
		return highlight(json);
	}, [json]);

	const headerMeta =
		json != null
			? json.length <= HIGHLIGHT_LIMIT
				? `${json.length} chars, pretty, full`
				: `${json.length.toLocaleString("en-US")} chars, plain, full`
			: rawJson != null
				? rawJson.length <= HIGHLIGHT_LIMIT
					? `${rawJson.length} chars, pretty, full`
					: `${rawJson.length.toLocaleString("en-US")} chars, plain, full`
				: collapsedHint(data);

	const copyValue =
		rawJson ?? (() => json ?? JSON.stringify(data ?? null, null, 2) ?? "null");

	const isLarge = json != null && json.length > HIGHLIGHT_LIMIT;
	const shown = json != null ? Math.min(visibleChars, json.length) : 0;
	const pct =
		json != null && json.length > 0
			? Math.round((shown / json.length) * 100)
			: 100;

	return (
		<Collapsible
			open={open}
			onOpenChange={handleOpenChange}
			className={cn(
				"overflow-hidden rounded-lg border border-border bg-background",
				className,
			)}
		>
			<div className="flex items-center gap-2 bg-card px-3 py-1.5">
				<CollapsibleTrigger className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs text-accent">
					<ChevronRight
						aria-hidden
						className={cn(
							"size-3.5 shrink-0 text-muted-foreground transition-transform",
							open && "rotate-90",
						)}
					/>
					<Braces aria-hidden className="size-3.5 shrink-0" />
					<span className="truncate font-medium">{title}</span>
					<span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
						{headerMeta}
					</span>
				</CollapsibleTrigger>
				<CopyButton value={copyValue} label="JSON" />
			</div>
			<CollapsibleContent>
				{json != null &&
					(isLarge ? (
						<div className="border-t border-border">
							<div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground">
								<span className="tabular-nums">
									Showing {shown.toLocaleString("en-US")} of{" "}
									{json.length.toLocaleString("en-US")} chars ({pct}%)
								</span>
								<div className="ml-auto flex flex-wrap items-center gap-1.5">
									{shown < json.length && (
										<>
											<Button
												type="button"
												size="xs"
												variant="outline"
												onClick={() =>
													setVisibleChars((v) =>
														Math.min(v + CHUNK_STEP, json.length),
													)
												}
											>
												Show +150k
											</Button>
											<Button
												type="button"
												size="xs"
												variant="outline"
												onClick={() => setVisibleChars(json.length)}
											>
												Show all
											</Button>
										</>
									)}
									<Button
										type="button"
										size="xs"
										variant="outline"
										onClick={() => downloadJsonFile(json, title)}
									>
										<Download aria-hidden />
										Download .json
									</Button>
								</div>
							</div>
							<pre className="m-0 max-h-[420px] overflow-auto bg-background p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre">
								{shown < json.length ? json.slice(0, shown) : json}
							</pre>
						</div>
					) : (
						<pre className="m-0 max-h-[420px] overflow-auto border-t border-border bg-background p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre">
							{highlighted}
						</pre>
					))}
			</CollapsibleContent>
		</Collapsible>
	);
}
