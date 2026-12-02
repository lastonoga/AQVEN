import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { ArrowRight, Check, Copy, FileCode2 } from "lucide-react";
import { useState } from "react";

type CodeTab = {
	readonly id: string;
	readonly title: string;
	readonly subtitle: string;
	readonly file: string;
	readonly statusSummary: string;
	readonly linkText: string;
	readonly linkHref: string;
	readonly code: string;
};

const TABS: readonly CodeTab[] = [
	{
		id: "step",
		title: "Safe LLM step",
		subtitle: "Block invented IDs, off-list enums, and skipped records.",
		file: "inferences.ts",
		statusSummary:
			"40 / 40 items covered · 0 invented IDs · 1 auto-repaired · $0.004",
		linkText: "Read schema contracts",
		linkHref: "/core/schemas/",
		code: `const priority = promptedEnum("priority", [
  { value: "urgent", description: "Outage or blocked revenue" },
  { value: "normal", description: "Standard customer request" },
]);

export const triage = defineInference({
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
		id: "pipeline",
		title: "Snap into production",
		subtitle: "Reuse proven steps in a VoltAgent workflow with zero glue.",
		file: "pipeline.ts",
		statusSummary:
			"2 proven steps chained · shared rate limits · step resume active",
		linkText: "Read pipeline assembly",
		linkHref: "/workflows/assembling-pipelines/",
		code: `import { createWorkflowChain } from "@voltagent/core";
import { extractStep, verifyStep } from "./steps";

export const orderPipeline = createWorkflowChain({
  id: "order-pipeline",
  input: rawOrderSchema,
  result: verifiedOrderSchema,
})
  .andThen({ id: "extract", execute: ({ data }) => extractStep.run(data) })
  .andThen({ id: "verify",  execute: ({ data }) => verifyStep.run(data) });`,
	},
	{
		id: "custom",
		title: "Match images & custom data",
		subtitle: "Plug in your own visual, JSON, or PDF similarity functions.",
		file: "matcher.ts",
		statusSummary:
			"Domain-agnostic matcher · cosine >= 0.90 · works on images or JSON",
		linkText: "Read extensibility guide",
		linkHref: "/core/extensibility/",
		code: `import { matchBySimilarity } from "@aqven/matching";

export const photoMatcher = matchBySimilarity({
  embed: (photo) => clipEmbed(photo.buffer),
  similarity: cosineSimilarity,
  threshold: 0.90,
});`,
	},
];

export const CodeShowcase = () => {
	const [activeId, setActiveId] = useState<string>(TABS[0].id);
	const [copied, setCopied] = useState(false);
	const tab = TABS.find((t) => t.id === activeId) ?? TABS[0];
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
			id="code"
			className="scroll-mt-20 bg-background-subtle py-24 lg:py-32"
		>
			<div className="container mx-auto max-w-5xl px-6">
				<div className="mx-auto mb-14 max-w-2xl text-center">
					<h2 className="text-3xl font-semibold tracking-tight text-balance text-foreground md:text-4xl lg:text-5xl">
						Plain TypeScript. Full control.
					</h2>
					<p className="mt-4 text-base leading-relaxed text-muted-foreground md:text-lg">
						Start with one constrained call. Compose or override anything
						without fighting the framework.
					</p>
				</div>

				<div className="grid gap-6">
					<div
						role="tablist"
						aria-label="AQVEN code examples"
						className="grid gap-4 md:grid-cols-3"
					>
						{TABS.map((item) => {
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
										"group flex flex-col justify-between rounded-xl border p-5 text-left transition-all",
										selected
											? "border-brand bg-card shadow-sm"
											: "border-border bg-card/40 hover:border-border/80 hover:bg-card/80",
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

					<div className="overflow-hidden rounded-xl border border-border bg-[#0d0d0c]">
						<div className="flex items-center justify-between border-b border-border/80 bg-card/70 px-5 py-3">
							<div className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
								<FileCode2 className="size-3.5 text-brand" aria-hidden="true" />
								<span className="text-foreground">{tab.file}</span>
							</div>
							<button
								type="button"
								onClick={copyCode}
								className="inline-flex items-center gap-1.5 rounded-md border border-border/80 bg-background/60 px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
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
									{lines.map((line, i) => (
										<div key={i} className="table-row">
											<span className="table-cell select-none pr-5 text-right text-xs text-zinc-600">
												{i + 1}
											</span>
											<span className="table-cell whitespace-pre">
												{line || " "}
											</span>
										</div>
									))}
								</code>
							</pre>
						</div>

						<div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/80 bg-card/40 px-5 py-3 font-mono text-xs">
							<span className="inline-flex items-center gap-2 text-emerald-400">
								<span
									className="size-1.5 rounded-full bg-emerald-400"
									aria-hidden="true"
								/>
								{tab.statusSummary}
							</span>
							<span className="text-muted-foreground">
								VoltAgent · Zod v4 · TypeScript
							</span>
						</div>
					</div>
				</div>

				<div className="mt-10 text-center">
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
