import {
	JsonViewer,
	MediaValue,
	TONE_BADGE_SOFT,
	ToneAlert,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { formatJsonText } from "@/lib/json-text";
import { fmtBytes, useLazyBody } from "@/lib/lazy-body";
import { cn } from "@/lib/utils";
import { isLazyBodyRef, isMediaBlobRef } from "@aqven/shared";
import { ChevronRight, MessageSquare } from "lucide-react";
import { type ReactNode, useState } from "react";

const MESSAGE_AUTO_EXPAND_LIMIT = 4_000;

function estimateMessageChars(value: unknown, depth = 0): number {
	if (value == null) return 4;
	if (typeof value === "string") return value.length;
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value).length;
	}
	if (depth > 8) return 64;
	if (Array.isArray(value)) {
		let total = 2;
		for (const item of value) {
			total += estimateMessageChars(item, depth + 1) + 2;
		}
		return total;
	}
	if (typeof value === "object") {
		let total = 2;
		for (const [key, val] of Object.entries(value)) {
			total += key.length + 4 + estimateMessageChars(val, depth + 1);
		}
		return total;
	}
	return String(value).length;
}

function formatMessageSize(chars: number): string {
	if (chars < 1024) return `${chars} ${chars === 1 ? "char" : "chars"}`;
	return fmtBytes(chars);
}

function JsonText({ text }: { text: string }) {
	const formatted = formatJsonText(text);
	if (formatted !== null) {
		return (
			<JsonViewer
				data={null}
				rawJson={formatted}
				title="JSON content"
				defaultOpen
			/>
		);
	}
	return (
		<pre className="m-0 max-h-[420px] overflow-auto p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words">
			{text}
		</pre>
	);
}

function metadataOf(
	record: Record<string, unknown>,
	excluded: string[],
): Record<string, unknown> | null {
	const entries = Object.entries(record).filter(
		([key]) => !excluded.includes(key),
	);
	return entries.length > 0 ? Object.fromEntries(entries) : null;
}

function ToolPayloadBody({
	value,
	title,
}: {
	value: unknown;
	title: string;
}) {
	if (typeof value === "string") return <JsonText text={value} />;
	return (
		<JsonViewer
			data={value}
			title={title}
			defaultOpen={estimateMessageChars(value) <= MESSAGE_AUTO_EXPAND_LIMIT}
		/>
	);
}

function ToolCallPartCard({
	rec,
	metadataTitle,
}: {
	rec: Record<string, unknown>;
	metadataTitle?: string;
}) {
	const toolName =
		typeof rec.toolName === "string" && rec.toolName.length > 0
			? rec.toolName
			: "unknown";
	const toolCallId =
		typeof rec.toolCallId === "string" && rec.toolCallId.length > 0
			? rec.toolCallId
			: undefined;
	const hasInput = "input" in rec || "args" in rec;
	const inputValue = "input" in rec ? rec.input : rec.args;
	const metadata = metadataOf(rec, [
		"type",
		"toolName",
		"toolCallId",
		"input",
		"args",
	]);

	return (
		<div
			data-trace-part="tool-call"
			className="space-y-1.5 rounded-md border border-border bg-card/40 p-2"
		>
			<div className="flex flex-wrap items-center gap-1.5">
				<Badge
					variant="outline"
					className={cn(
						"h-4 px-1.5 font-mono text-[10px]",
						TONE_BADGE_SOFT.info,
					)}
				>
					tool-call
				</Badge>
				<span className="font-mono text-xs font-semibold text-foreground">
					{toolName}
				</span>
				{toolCallId && (
					<span className="font-mono text-[11px] text-muted-foreground">
						{toolCallId}
					</span>
				)}
			</div>
			{hasInput && <ToolPayloadBody value={inputValue} title="Input" />}
			{metadata && metadataTitle && (
				<JsonViewer data={metadata} title={metadataTitle} defaultOpen />
			)}
		</div>
	);
}

function ToolResultPartCard({
	rec,
	metadataTitle,
}: {
	rec: Record<string, unknown>;
	metadataTitle?: string;
}) {
	const isError = rec.type === "tool-error" || rec.isError === true;
	const badgeLabel = rec.type === "tool-error" ? "tool-error" : "tool-result";
	const tone = isError ? "error" : "success";
	const toolName =
		typeof rec.toolName === "string" && rec.toolName.length > 0
			? rec.toolName
			: "unknown";
	const toolCallId =
		typeof rec.toolCallId === "string" && rec.toolCallId.length > 0
			? rec.toolCallId
			: undefined;
	const hasPayload = "output" in rec || "result" in rec || "error" in rec;
	const payload =
		"output" in rec ? rec.output : "result" in rec ? rec.result : rec.error;
	const metadata = metadataOf(rec, [
		"type",
		"toolName",
		"toolCallId",
		"output",
		"result",
		"error",
		"isError",
	]);

	return (
		<div
			data-trace-part={badgeLabel}
			className="space-y-1.5 rounded-md border border-border bg-card/40 p-2"
		>
			<div className="flex flex-wrap items-center gap-1.5">
				<Badge
					variant="outline"
					className={cn(
						"h-4 px-1.5 font-mono text-[10px]",
						TONE_BADGE_SOFT[tone],
					)}
				>
					{badgeLabel}
				</Badge>
				<span className="font-mono text-xs font-semibold text-foreground">
					{toolName}
				</span>
				{toolCallId && (
					<span className="font-mono text-[11px] text-muted-foreground">
						{toolCallId}
					</span>
				)}
			</div>
			{hasPayload && (
				<ToolPayloadBody value={payload} title={isError ? "Error" : "Result"} />
			)}
			{metadata && metadataTitle && (
				<JsonViewer data={metadata} title={metadataTitle} defaultOpen />
			)}
		</div>
	);
}

function ReasoningPartCard({
	rec,
	metadataTitle,
}: {
	rec: Record<string, unknown>;
	metadataTitle?: string;
}) {
	const reasoningText =
		typeof rec.text === "string"
			? rec.text
			: typeof rec.reasoning === "string"
				? rec.reasoning
				: undefined;
	const metadata = metadataOf(rec, ["type", "text", "reasoning"]);

	return (
		<div
			data-trace-part="reasoning"
			className="space-y-1.5 rounded-md border border-border bg-card/40 p-2"
		>
			<div className="flex flex-wrap items-center gap-1.5">
				<Badge
					variant="outline"
					className={cn(
						"h-4 px-1.5 font-mono text-[10px]",
						TONE_BADGE_SOFT.neutral,
					)}
				>
					reasoning
				</Badge>
			</div>
			{reasoningText !== undefined ? (
				<JsonText text={reasoningText} />
			) : (
				<JsonViewer data={rec} title="Reasoning" defaultOpen />
			)}
			{metadata && metadataTitle && (
				<JsonViewer data={metadata} title={metadataTitle} defaultOpen />
			)}
		</div>
	);
}

function MessageContent({ content }: { content: unknown }) {
	if (typeof content === "string") return <JsonText text={content} />;
	if (isMediaBlobRef(content)) {
		return <MediaValue value={content} variant="card" />;
	}
	if (Array.isArray(content)) {
		return content.map((part, index) => {
			if (isMediaBlobRef(part)) {
				return (
					<MediaValue
						// biome-ignore lint/suspicious/noArrayIndexKey: journaled content order is stable and semantic
						key={index}
						value={part}
						variant="card"
					/>
				);
			}
			if (
				part != null &&
				typeof part === "object" &&
				!Array.isArray(part) &&
				"type" in part
			) {
				const rec = part as Record<string, unknown>;
				if (rec.type === "text" && typeof rec.text === "string") {
					const metadata = metadataOf(rec, ["type", "text"]);
					return (
						<div
							// biome-ignore lint/suspicious/noArrayIndexKey: journaled content order is stable and semantic
							key={index}
							className="space-y-2"
						>
							<JsonText text={rec.text} />
							{metadata && (
								<JsonViewer
									data={metadata}
									title={`Content part ${index + 1} metadata`}
									defaultOpen
								/>
							)}
						</div>
					);
				}
				if (rec.type === "image" || rec.type === "file") {
					const metadata = metadataOf(rec, [
						"type",
						"image",
						"data",
						"mediaType",
						"mimeType",
						"filename",
					]);
					return (
						<div
							// biome-ignore lint/suspicious/noArrayIndexKey: journaled content order is stable and semantic
							key={index}
							className="space-y-2"
						>
							<MediaValue value={rec} variant="card" />
							{metadata && (
								<JsonViewer
									data={metadata}
									title={`Content part ${index + 1} metadata`}
									defaultOpen
								/>
							)}
						</div>
					);
				}
				if (rec.type === "tool-call") {
					return (
						<ToolCallPartCard
							// biome-ignore lint/suspicious/noArrayIndexKey: journaled content order is stable and semantic
							key={index}
							rec={rec}
							metadataTitle={`Content part ${index + 1} metadata`}
						/>
					);
				}
				if (rec.type === "tool-result" || rec.type === "tool-error") {
					return (
						<ToolResultPartCard
							// biome-ignore lint/suspicious/noArrayIndexKey: journaled content order is stable and semantic
							key={index}
							rec={rec}
							metadataTitle={`Content part ${index + 1} metadata`}
						/>
					);
				}
				if (rec.type === "reasoning") {
					return (
						<ReasoningPartCard
							// biome-ignore lint/suspicious/noArrayIndexKey: journaled content order is stable and semantic
							key={index}
							rec={rec}
							metadataTitle={`Content part ${index + 1} metadata`}
						/>
					);
				}
			}
			return (
				<JsonViewer
					// biome-ignore lint/suspicious/noArrayIndexKey: journaled content order is stable and semantic
					key={index}
					data={part}
					title={`Content part ${index + 1}`}
					defaultOpen
				/>
			);
		});
	}
	return <JsonViewer data={content} title="Content" defaultOpen />;
}

function roleLabel(role: unknown): string {
	if (typeof role === "string") return role.length > 0 ? role : '""';
	if (role === undefined) return "role not recorded";
	return JSON.stringify(role) ?? String(role);
}

function TraceCard({
	index,
	badge,
	extraBadge,
	ariaLabel,
	sizeChars,
	children,
}: {
	index: number;
	badge: string;
	extraBadge?: ReactNode;
	ariaLabel: string;
	sizeChars: number;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(sizeChars <= MESSAGE_AUTO_EXPAND_LIMIT);

	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
			className="overflow-hidden rounded-lg border border-border bg-background"
		>
			<CollapsibleTrigger
				className="flex w-full cursor-pointer flex-wrap items-center gap-2 bg-card px-3 py-1.5 text-left"
				aria-label={ariaLabel}
			>
				<ChevronRight
					aria-hidden
					className={cn(
						"size-3.5 shrink-0 text-muted-foreground transition-transform",
						open && "rotate-90",
					)}
				/>
				<span className="text-xs font-medium">Message {index + 1}</span>
				<Badge
					variant="outline"
					className="max-w-full min-w-0 shrink px-2 py-0.5 text-left font-mono text-[11px] whitespace-normal break-all"
				>
					{badge}
				</Badge>
				{extraBadge}
				<span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
					{formatMessageSize(sizeChars)}
				</span>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<div className="space-y-2 border-t border-border p-2">{children}</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

function MessageCard({
	record,
	index,
}: {
	record: Record<string, unknown>;
	index: number;
}) {
	const role = roleLabel(record.role);
	const metadata = metadataOf(record, ["role", "content"]);
	const sizeChars = estimateMessageChars(
		"content" in record ? record.content : record,
	);

	return (
		<TraceCard
			index={index}
			badge={role}
			ariaLabel={`Message ${index + 1}: ${role}`}
			sizeChars={sizeChars}
		>
			{"content" in record && <MessageContent content={record.content} />}
			{metadata && (
				<JsonViewer
					data={metadata}
					title="Additional message fields"
					defaultOpen
				/>
			)}
		</TraceCard>
	);
}

function extractToolCallsEnvelope(
	value: unknown,
): Record<string, unknown> | null {
	let candidate = value;
	if (typeof value === "string") {
		try {
			candidate = JSON.parse(value);
		} catch {
			return null;
		}
	}
	if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
		return null;
	}
	const rec = candidate as Record<string, unknown>;
	if (!Array.isArray(rec.toolCalls) || rec.toolCalls.length === 0) {
		return null;
	}
	return rec;
}

function OutputCard({
	index,
	value,
	isRaw,
}: {
	index: number;
	value: unknown;
	isRaw: boolean;
}) {
	const sizeChars = estimateMessageChars(value);
	const toolEnvelope = extractToolCallsEnvelope(value);
	const toolCalls = Array.isArray(toolEnvelope?.toolCalls)
		? toolEnvelope.toolCalls
		: null;
	const toolResults = Array.isArray(toolEnvelope?.toolResults)
		? toolEnvelope.toolResults
		: null;
	const extraFields = toolEnvelope
		? metadataOf(toolEnvelope, ["text", "toolCalls", "toolResults"])
		: null;

	return (
		<TraceCard
			index={index}
			badge="output"
			extraBadge={
				<>
					{toolCalls && (
						<Badge
							variant="outline"
							className={cn(
								"px-1.5 py-0.5 font-mono text-[10px]",
								TONE_BADGE_SOFT.info,
							)}
						>
							{toolCalls.length}{" "}
							{toolCalls.length === 1 ? "tool call" : "tool calls"}
						</Badge>
					)}
					{isRaw && (
						<Badge
							variant="outline"
							className="px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
						>
							raw
						</Badge>
					)}
				</>
			}
			ariaLabel={`Message ${index + 1}: output${isRaw ? " (raw)" : ""}`}
			sizeChars={sizeChars}
		>
			{toolEnvelope && toolCalls ? (
				<div className="space-y-2">
					{typeof toolEnvelope.text === "string" &&
						toolEnvelope.text.length > 0 && (
							<JsonText text={toolEnvelope.text} />
						)}
					{toolCalls.map((tc, tcIndex) =>
						tc && typeof tc === "object" && !Array.isArray(tc) ? (
							<ToolCallPartCard
								// biome-ignore lint/suspicious/noArrayIndexKey: journaled tool call order is stable
								key={`tc-${tcIndex}`}
								rec={{ type: "tool-call", ...(tc as Record<string, unknown>) }}
							/>
						) : (
							<JsonViewer
								// biome-ignore lint/suspicious/noArrayIndexKey: journaled tool call order is stable
								key={`tc-${tcIndex}`}
								data={tc}
								title={`Tool call ${tcIndex + 1}`}
								defaultOpen
							/>
						),
					)}
					{toolResults?.map((tr, trIndex) =>
						tr && typeof tr === "object" && !Array.isArray(tr) ? (
							<ToolResultPartCard
								// biome-ignore lint/suspicious/noArrayIndexKey: journaled tool result order is stable
								key={`tr-${trIndex}`}
								rec={{
									type: "tool-result",
									...(tr as Record<string, unknown>),
								}}
							/>
						) : (
							<JsonViewer
								// biome-ignore lint/suspicious/noArrayIndexKey: journaled tool result order is stable
								key={`tr-${trIndex}`}
								data={tr}
								title={`Tool result ${trIndex + 1}`}
								defaultOpen
							/>
						),
					)}
					{extraFields && (
						<JsonViewer
							data={extraFields}
							title="Additional output fields"
							defaultOpen
						/>
					)}
				</div>
			) : typeof value === "string" ? (
				<JsonText text={value} />
			) : (
				<JsonViewer data={value} title="Output" defaultOpen />
			)}
		</TraceCard>
	);
}

/** Exact attempts.model_messages plus optional final output (parsedJson or
 *  rawJson fallback). Roles and message order stay visible; JSON text is only
 *  validated, never converted to lossy JS values for display. Lazy markers are
 *  fetched only on expand, and large individual cards stay collapsed until
 *  opened. */
export function LlmMessageTrace({
	data,
	output,
	rawOutput,
	defaultOpen = true,
}: {
	data: unknown;
	output?: unknown;
	rawOutput?: unknown;
	defaultOpen?: boolean;
}) {
	const dataLazy = isLazyBodyRef(data);
	const outputLazy = isLazyBodyRef(output);
	const rawOutputLazy = isLazyBodyRef(rawOutput);
	const lazy = dataLazy || outputLazy || rawOutputLazy;
	const [open, setOpen] = useState(defaultOpen);
	const {
		data: resolved,
		loading: dataLoading,
		error: dataError,
		sizeBytes: dataSizeBytes,
		reload: reloadData,
	} = useLazyBody(data, dataLazy ? open : true);
	const {
		data: resolvedOutput,
		loading: outputLoading,
		error: outputError,
		sizeBytes: outputSizeBytes,
		reload: reloadOutput,
	} = useLazyBody(output, outputLazy ? open : true);
	const {
		data: resolvedRawOutput,
		loading: rawOutputLoading,
		error: rawOutputError,
		sizeBytes: rawOutputSizeBytes,
		reload: reloadRawOutput,
	} = useLazyBody(rawOutput, rawOutputLazy ? open : true);

	if (!dataLazy && resolved == null) {
		return (
			<ToneAlert tone="info" title="No model messages recorded">
				Raw prompt and response remain available below; Studio does not
				reconstruct message history from them.
			</ToneAlert>
		);
	}

	const loading =
		dataLoading ||
		(outputLazy && outputLoading) ||
		(rawOutputLazy && rawOutputLoading);
	const error = dataError ?? outputError ?? rawOutputError;
	const sizeBytes = dataSizeBytes ?? outputSizeBytes ?? rawOutputSizeBytes;
	const reload = () => {
		reloadData();
		reloadOutput();
		reloadRawOutput();
	};

	const outputEntry =
		resolvedOutput != null
			? { value: resolvedOutput, isRaw: false }
			: resolvedRawOutput != null
				? { value: resolvedRawOutput, isRaw: true }
				: null;

	const countLabel = Array.isArray(resolved)
		? outputEntry != null
			? `${resolved.length + 1} ${resolved.length + 1 === 1 ? "message" : "messages"} (${resolved.length} in + output)`
			: `${resolved.length} ${resolved.length === 1 ? "message" : "messages"}`
		: null;

	const headerMeta =
		lazy && !open
			? `${fmtBytes(sizeBytes)} · click to load`
			: lazy && loading
				? `${fmtBytes(sizeBytes)} · lazy`
				: lazy && error
					? `${fmtBytes(sizeBytes)} · error`
					: countLabel != null
						? countLabel
						: resolved == null
							? "0 messages"
							: "raw payload";

	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
			className="overflow-hidden rounded-lg border border-border bg-background"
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
					<MessageSquare aria-hidden className="size-3.5 shrink-0" />
					<span className="truncate font-medium">Messages</span>
					<span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
						{headerMeta}
					</span>
				</CollapsibleTrigger>
			</div>
			<CollapsibleContent>
				<div className="border-t border-border p-2.5">
					{loading ? (
						<span className="text-xs text-muted-foreground">
							Loading {fmtBytes(sizeBytes)} on demand…
						</span>
					) : error ? (
						<div className="space-y-2">
							<span className="block text-xs text-error">{error.message}</span>
							<Button size="xs" variant="outline" onClick={reload}>
								Retry
							</Button>
						</div>
					) : resolved == null ? (
						<ToneAlert tone="info" title="No model messages recorded">
							Raw prompt and response remain available below; Studio does not
							reconstruct message history from them.
						</ToneAlert>
					) : !Array.isArray(resolved) ? (
						<JsonViewer
							data={resolved}
							title="Messages (raw payload)"
							defaultOpen
						/>
					) : (
						<section
							className="space-y-2"
							aria-label={`Messages (${countLabel})`}
						>
							{resolved.map((message, index) => {
								if (
									message == null ||
									typeof message !== "object" ||
									Array.isArray(message)
								) {
									return (
										<JsonViewer
											// biome-ignore lint/suspicious/noArrayIndexKey: journaled message order is stable and semantic
											key={index}
											data={message}
											title={`Message ${index + 1} (raw payload)`}
											defaultOpen={
												estimateMessageChars(message) <=
												MESSAGE_AUTO_EXPAND_LIMIT
											}
										/>
									);
								}
								return (
									<MessageCard
										// biome-ignore lint/suspicious/noArrayIndexKey: journaled message order is stable and semantic
										key={index}
										record={message as Record<string, unknown>}
										index={index}
									/>
								);
							})}
							{outputEntry && (
								<OutputCard
									index={resolved.length}
									value={outputEntry.value}
									isRaw={outputEntry.isRaw}
								/>
							)}
						</section>
					)}
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}
