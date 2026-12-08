import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { ArrowRight, Check, Copy, FileCode2 } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";

export type CodeTab = {
	readonly id: string;
	readonly title: string;
	readonly subtitle: string;
	readonly file: string;
	readonly statusSummary: string;
	readonly linkText: string;
	readonly linkHref: string;
	readonly code: string;
};

const TS_KEYWORDS = new Set([
	"import",
	"from",
	"export",
	"const",
	"let",
	"var",
	"default",
	"return",
	"async",
	"await",
	"function",
	"type",
	"interface",
	"true",
	"false",
	"null",
	"undefined",
	"new",
]);

const TOKEN_PATTERN =
	/(\/\/.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:import|from|export|const|let|var|default|return|async|await|function|type|interface|true|false|null|undefined|new)\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*(?=\s*\())/gm;

function highlightCodeLine(line: string, lineKey: string): ReactNode {
	if (!line) return " ";
	const trimmed = line.trimStart();
	if (trimmed.startsWith("//") || trimmed.startsWith("#")) {
		return <span className="text-zinc-500 italic">{line}</span>;
	}
	if (trimmed.startsWith("$ ")) {
		const idx = line.indexOf("$ ");
		return (
			<>
				<span>{line.slice(0, idx)}</span>
				<span className="font-semibold text-brand">$ </span>
				<span className="text-emerald-300">{line.slice(idx + 2)}</span>
			</>
		);
	}

	const parts: ReactNode[] = [];
	let lastIndex = 0;
	let match: RegExpExecArray | null;
	const regex = new RegExp(TOKEN_PATTERN.source, "gm");
	let tokenSeq = 0;

	match = regex.exec(line);
	while (match !== null) {
		if (match.index > lastIndex) {
			parts.push(line.slice(lastIndex, match.index));
		}
		const token = match[0];
		tokenSeq += 1;
		const key = `${lineKey}-t${tokenSeq}`;
		if (token.startsWith("//")) {
			parts.push(
				<span key={key} className="text-zinc-500 italic">
					{token}
				</span>,
			);
		} else if (
			token.startsWith('"') ||
			token.startsWith("'") ||
			token.startsWith("`")
		) {
			parts.push(
				<span key={key} className="text-emerald-300">
					{token}
				</span>,
			);
		} else if (TS_KEYWORDS.has(token)) {
			parts.push(
				<span key={key} className="text-violet-300">
					{token}
				</span>,
			);
		} else if (/^\d/.test(token)) {
			parts.push(
				<span key={key} className="text-amber-300">
					{token}
				</span>,
			);
		} else {
			parts.push(
				<span key={key} className="text-sky-300">
					{token}
				</span>,
			);
		}
		lastIndex = match.index + token.length;
		match = regex.exec(line);
	}

	if (lastIndex < line.length) {
		parts.push(line.slice(lastIndex));
	}
	return parts;
}

export const HOME_CODE_TABS: readonly CodeTab[] = [
	{
		id: "step",
		title: "1. Define one safe step",
		subtitle:
			"Require every input ID in the output so records cannot vanish silently.",
		file: "step.ts",
		statusSummary:
			"40 / 40 items covered · 0 made-up IDs · $0.00 saved-answer re-checks",
		linkText: "Read data contract guide",
		linkHref: "/core/schemas/",
		code: `const priority = promptedEnum("priority", [
  { value: "urgent", description: "Outage or blocked customer order" },
  { value: "normal", description: "Standard support request" },
]);

export const triageStep = defineInference({
  agent: fastAgent,
  input: ticketInputSchema,
  prompt: { template: "Classify every ticket in {{items}}." },
  allowedSets: { ticketId: (i) => i.items.map((t) => t.id) },
  output: withCompleteness(triageOutputSchema, {
    universe: "ticketId",
    refs: (o) => o.decisions.map((d) => d.ticketId),
  }),
});`,
	},
	{
		id: "workflow",
		title: "2. Connect steps for production",
		subtitle:
			"Chain tested steps and pause only uncertain items for human review.",
		file: "workflow.ts",
		statusSummary:
			"Checks carried over · borderline items pause for review · checkpoint restart",
		linkText: "Read workflow assembly guide",
		linkHref: "/workflows/assembling-pipelines/",
		code: `import { definePipeline } from "@aqven/runtime";
import { probe as extractOrder } from "../../probes/order-extract";
import { probe as verifyTotals } from "../../probes/order-verify";

export const orderWorkflow = definePipeline({
  id: "orders.fulfillment",
  version: 1,
  prepareItems: loadOrderItems,
  execution: { mode: "settle", onCheckFail: "block" },
  build: ({ chain }) =>
    chain
      .andProbe(extractOrder)
      .andProbe(verifyTotals, {
        onCheckFail: "suspend", // Pause borderline items for human review
        adapt: ({ data }) => ({ order: data }),
      }),
});`,
	},
	{
		id: "batch",
		title: "3. Enable 50%-off batch runs",
		subtitle:
			"Route high-volume jobs to official provider Batch APIs with one config block.",
		file: "aqven.config.ts",
		statusSummary:
			"Up to 50% lower token rate · detached background sync · bad-file quarantine",
		linkText: "Read batch processing guide",
		linkHref: "/workflows/batch-inference/",
		code: `import { defineAqvenConfig } from "@aqven/runtime";
import { openaiBatchTransport } from "@aqven/runtime/batch/openai";

export default defineAqvenConfig({
  batch: {
    defaultTransport: "openai",
    transports: {
      openai: openaiBatchTransport({ completionWindow: "24h" }),
    },
  },
});

// Dry-run for $0.00, then submit a detached background batch:
// $ npx aqven pipeline test orders.fulfillment --dataset ./orders.json --batch --simulate-disconnect
// $ npx aqven pipeline run orders.fulfillment --dataset ./orders.json --full --batch-detach`,
	},
];

export interface CodeShowcaseProps {
	readonly id?: string;
	readonly heading?: string;
	readonly description?: string;
	readonly tabs?: readonly CodeTab[];
	readonly className?: string;
}

export const CodeShowcase = ({
	id = "code",
	heading = "Plain TypeScript files in git. Your own API keys.",
	description = "Every step and workflow is standard TypeScript built on Zod, VoltAgent, and the Vercel AI SDK. Switch or mix OpenAI, Anthropic, Google Gemini, OpenRouter, and local models anytime.",
	tabs = HOME_CODE_TABS,
	className,
}: CodeShowcaseProps = {}) => {
	const [activeId, setActiveId] = useState<string>(tabs[0]?.id ?? "");
	const [copied, setCopied] = useState(false);
	const tab = tabs.find((t) => t.id === activeId) ?? tabs[0];
	if (!tab) return null;
	const lines = tab.code.split("\n");

	const copyCode = async () => {
		try {
			await navigator.clipboard.writeText(tab.code);
			setCopied(true);
			setTimeout(() => setCopied(false), 1800);
		} catch {
			// Clipboard unavailable in insecure contexts.
		}
	};

	return (
		<section
			id={id}
			className={cn(
				"scroll-mt-20 bg-background-subtle py-20 lg:py-24",
				className,
			)}
		>
			<div className="container mx-auto max-w-5xl px-6">
				<div className="mx-auto mb-12 max-w-2xl text-center">
					<h2 className="text-3xl font-semibold tracking-tight text-balance text-foreground md:text-4xl lg:text-5xl">
						{heading}
					</h2>
					{description && (
						<p className="mt-4 text-base leading-relaxed text-balance text-muted-foreground md:text-lg">
							{description}
						</p>
					)}
				</div>

				<div className="grid gap-6">
					{tabs.length > 1 && (
						<div
							role="tablist"
							aria-label="AQVEN code examples"
							className={cn(
								"grid gap-4",
								tabs.length === 2 ? "md:grid-cols-2" : "md:grid-cols-3",
							)}
						>
							{tabs.map((item) => {
								const selected = item.id === tab.id;
								return (
									<button
										key={item.id}
										type="button"
										role="tab"
										aria-selected={selected}
										onClick={() => {
											setActiveId(item.id);
											setCopied(false);
										}}
										className={cn(
											"group flex cursor-pointer flex-col justify-between rounded-xl border p-5 text-left transition-all",
											selected
												? "border-brand bg-card shadow-xs"
												: "border-border bg-card/60 hover:border-foreground/25 hover:bg-card",
										)}
									>
										<div>
											<h3 className="text-base font-semibold tracking-tight text-foreground">
												{item.title}
											</h3>
											<p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
												{item.subtitle}
											</p>
										</div>
										<div className="mt-4 flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
											<span className={cn(selected ? "text-brand" : "")}>
												{item.file}
											</span>
											<ArrowRight
												className={cn(
													"size-3 transition-transform group-hover:translate-x-0.5",
													selected ? "text-brand" : "",
												)}
												aria-hidden="true"
											/>
										</div>
									</button>
								);
							})}
						</div>
					)}

					<div className="overflow-hidden rounded-xl border border-zinc-800 bg-[#0d0e12] text-zinc-100 shadow-lg">
						<div className="flex items-center justify-between border-b border-zinc-800/90 bg-[#15171e] px-5 py-3">
							<div className="flex items-center gap-3">
								<div className="flex items-center gap-1.5" aria-hidden="true">
									<span className="size-2.5 rounded-full bg-zinc-700" />
									<span className="size-2.5 rounded-full bg-zinc-700" />
									<span className="size-2.5 rounded-full bg-zinc-700" />
								</div>
								<div className="flex items-center gap-2 font-mono text-xs text-zinc-200">
									<FileCode2
										className="size-3.5 text-brand"
										aria-hidden="true"
									/>
									<span>{tab.file}</span>
								</div>
							</div>
							<button
								type="button"
								onClick={copyCode}
								className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-800/90 px-2.5 py-1 text-xs font-medium text-zinc-200 transition-colors hover:bg-zinc-700 hover:text-white"
							>
								{copied ? (
									<Check className="size-3.5 text-emerald-400" />
								) : (
									<Copy className="size-3.5" />
								)}
								{copied ? "Copied" : "Copy"}
							</button>
						</div>

						<div className="overflow-x-auto px-5 py-5">
							<pre className="font-mono text-[13px] leading-6 text-zinc-100">
								<code>
									{lines.map((line, i) => {
										const lineKey = `${tab.id}-${i + 1}`;
										return (
											<div key={lineKey} className="table-row">
												<span className="table-cell select-none pr-5 text-right text-xs text-zinc-500">
													{i + 1}
												</span>
												<span className="table-cell whitespace-pre">
													{highlightCodeLine(line, lineKey)}
												</span>
											</div>
										);
									})}
								</code>
							</pre>
						</div>

						<div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800/90 bg-[#12141a] px-5 py-3 font-mono text-xs">
							<span className="inline-flex items-center gap-2 text-emerald-400">
								<span
									className="size-1.5 rounded-full bg-emerald-400"
									aria-hidden="true"
								/>
								{tab.statusSummary}
							</span>
							<span className="text-zinc-400">
								VoltAgent · Zod v4 · TypeScript
							</span>
						</div>
					</div>
				</div>

				<div className="mt-8 text-center">
					<Button variant="outline" size="lg" asChild>
						<a href={tab.linkHref} className="inline-flex items-center gap-2">
							{tab.linkText}
							<ArrowRight className="size-4" aria-hidden="true" />
						</a>
					</Button>
				</div>
			</div>
		</section>
	);
};
