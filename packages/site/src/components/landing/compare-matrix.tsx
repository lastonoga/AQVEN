"use client";

import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "cn";
import { Check, CircleDot, X } from "lucide-react";

type Mark = "yes" | "no" | "partly";

type Cell = {
	readonly mark: Mark;
	readonly note?: string;
	readonly detail?: string;
};

export type ProductId =
	| "aqven"
	| "langfuse"
	| "langsmith"
	| "phoenix"
	| "promptfoo"
	| "deepeval"
	| "n8n"
	| "langgraph";

export type FeatureId =
	| "agentHarness"
	| "trace"
	| "experiments"
	| "recheck"
	| "stability"
	| "selfHealing"
	| "batch"
	| "local"
	| "hosted";

type Product = { readonly id: ProductId; readonly name: string };

type Feature = {
	readonly id: FeatureId;
	readonly label: string;
	readonly cells: Readonly<Record<ProductId, Cell>>;
};

const YES: Cell = { mark: "yes" };
const NO: Cell = { mark: "no" };
const partly = (note: string, detail: string): Cell => ({
	mark: "partly",
	note,
	detail,
});
const noWith = (note: string, detail: string): Cell => ({
	mark: "no",
	note,
	detail,
});

const PRODUCTS: Readonly<Record<ProductId, Product>> = {
	aqven: { id: "aqven", name: "AQVEN" },
	langfuse: { id: "langfuse", name: "Langfuse" },
	langsmith: { id: "langsmith", name: "LangSmith" },
	phoenix: { id: "phoenix", name: "Arize Phoenix" },
	promptfoo: { id: "promptfoo", name: "promptfoo" },
	deepeval: { id: "deepeval", name: "DeepEval" },
	n8n: { id: "n8n", name: "n8n" },
	langgraph: { id: "langgraph", name: "LangGraph" },
};

const FEATURES: Readonly<Record<FeatureId, Feature>> = {
	agentHarness: {
		id: "agentHarness",
		label:
			"Pre-wired anti-cheat harness for any AI coding agent (MCP, CLI & skills)",
		cells: {
			aqven: YES,
			langfuse: partly(
				"MCP trace read",
				"Provides trace querying, without single-variable workflow skills, anti-hardcode rules, or spend gates.",
			),
			langsmith: partly(
				"MCP trace read",
				"Exposes trace lookup tools, without local step-building skills or anti-cheat rules.",
			),
			phoenix: NO,
			promptfoo: partly(
				"CLI eval runner",
				"Agents can invoke CLI evals, without production pipeline assembly or anti-hardcode guardrails.",
			),
			deepeval: NO,
			n8n: NO,
			langgraph: NO,
		},
	},
	trace: {
		id: "trace",
		label: "Visual trace of every step, prompt, media file, and token cost",
		cells: {
			aqven: YES,
			langfuse: YES,
			langsmith: YES,
			phoenix: YES,
			promptfoo: YES,
			deepeval: YES,
			n8n: YES,
			langgraph: partly(
				"via LangSmith",
				"Requires connecting LangSmith or an external OpenTelemetry UI for visual trace inspection.",
			),
		},
	},
	experiments: {
		id: "experiments",
		label: "Side-by-side run comparisons on saved multimodal examples",
		cells: {
			aqven: YES,
			langfuse: YES,
			langsmith: YES,
			phoenix: YES,
			promptfoo: YES,
			deepeval: YES,
			n8n: partly(
				"plan-dependent",
				"Evaluation comparisons depend on workspace tier and manual workflow setup.",
			),
			langgraph: partly(
				"via LangSmith",
				"Dataset comparisons live inside hosted LangSmith rather than local git-native TypeScript.",
			),
		},
	},
	recheck: {
		id: "recheck",
		label: "Re-run newly added checks on saved answers for $0.00",
		cells: {
			aqven: YES,
			langfuse: partly(
				"on stored traces",
				"Custom evaluators can score stored traces, separate from local TypeScript runtime contracts.",
			),
			langsmith: partly(
				"on existing runs",
				"Supports re-evaluating stored runs inside the cloud dashboard.",
			),
			phoenix: partly(
				"on exported traces",
				"Requires running Python evaluation scripts over exported trace dataframes.",
			),
			promptfoo: partly(
				"with cache",
				"Cached prompt responses avoid re-calling models when prompt inputs stay identical.",
			),
			deepeval: partly(
				"saved outputs",
				"Python test suites can score serialized model outputs if persisted manually.",
			),
			n8n: NO,
			langgraph: NO,
		},
	},
	stability: {
		id: "stability",
		label: "10-run consistency matrix that pinpoints flipping inputs",
		cells: {
			aqven: YES,
			langfuse: NO,
			langsmith: partly(
				"manual diff",
				"Supports repeated dataset runs, without built-in field-flip and partition agreement matrices.",
			),
			phoenix: NO,
			promptfoo: partly(
				"repeat stats",
				"Supports --repeat pass rates, without per-field and cluster stability heatmaps.",
			),
			deepeval: noWith(
				"single-run",
				"Focuses on single-pass metric assertions rather than multi-run flip matrices.",
			),
			n8n: NO,
			langgraph: NO,
		},
	},
	selfHealing: {
		id: "selfHealing",
		label:
			"Self-healing local orchestrator with <50ms crash recovery, checkpoints & human review",
		cells: {
			aqven: YES,
			langfuse: NO,
			langsmith: NO,
			phoenix: NO,
			promptfoo: NO,
			deepeval: NO,
			n8n: partly(
				"workflow retries",
				"Provides visual node retries and wait nodes, separate from code-first TypeScript eval contracts.",
			),
			langgraph: partly(
				"checkpointer",
				"Provides graph state checkpointers, while worker supervision, rate-limit brokering, and UI require extra infra.",
			),
		},
	},
	batch: {
		id: "batch",
		label:
			"Automatic 50–70% lower spend via multi-stage provider Batch APIs & failover",
		cells: {
			aqven: YES,
			langfuse: NO,
			langsmith: NO,
			phoenix: NO,
			promptfoo: partly(
				"single-step",
				"Supports batch endpoints for standalone evals, not multi-stage production pipelines with checkpoint hydration.",
			),
			deepeval: NO,
			n8n: partly(
				"custom HTTP",
				"Requires building manual JSONL upload, polling, and bad-file quarantine flows per provider.",
			),
			langgraph: partly(
				"custom code",
				"Requires writing custom batch transport, media staging, and wave resumption logic.",
			),
		},
	},
	local: {
		id: "local",
		label: "Runs 100% locally in TypeScript with no vendor cloud account",
		cells: {
			aqven: YES,
			langfuse: partly(
				"Docker stack",
				"Self-hosting requires running Postgres, ClickHouse, Redis, and MinIO containers.",
			),
			langsmith: noWith(
				"Enterprise only",
				"Self-hosted deployment is gated behind Enterprise licensing.",
			),
			phoenix: partly(
				"Python server",
				"Runs locally via Python rather than a single TypeScript runtime and SQLite file.",
			),
			promptfoo: YES,
			deepeval: partly(
				"Python library",
				"Local Python test library; visual dashboard uses Confident AI cloud.",
			),
			n8n: YES,
			langgraph: YES,
		},
	},
	hosted: {
		id: "hosted",
		label: "Hosted multi-user SaaS cloud dashboard",
		cells: {
			aqven: NO,
			langfuse: YES,
			langsmith: YES,
			phoenix: YES,
			promptfoo: partly(
				"Enterprise",
				"Hosted team collaboration is offered on paid tiers.",
			),
			deepeval: partly(
				"Confident AI",
				"Hosted dashboard provided through Confident AI.",
			),
			n8n: YES,
			langgraph: partly(
				"LangGraph Cloud",
				"Managed cloud hosting available as a commercial add-on.",
			),
		},
	},
};

const MARK_LABEL: Readonly<Record<Mark, string>> = {
	yes: "Yes",
	no: "No",
	partly: "Partly",
};

const MarkIcon = ({
	mark,
	highlighted = false,
}: {
	mark: Mark;
	highlighted?: boolean;
}) => {
	const icons: Readonly<Record<Mark, React.ReactNode>> = {
		yes: (
			<Check
				className={cn(
					"size-5",
					highlighted
						? "text-emerald-600 dark:text-emerald-400"
						: "text-foreground",
				)}
				aria-hidden="true"
			/>
		),
		no: <X className="size-4.5 text-muted-foreground/50" aria-hidden="true" />,
		partly: (
			<CircleDot
				className="size-4 text-amber-600 dark:text-amber-400"
				aria-hidden="true"
			/>
		),
	};
	return icons[mark];
};

const MarkCell = ({
	cell,
	highlighted = false,
}: {
	cell: Cell;
	highlighted?: boolean;
}) => (
	<span className="flex flex-col items-center gap-1">
		<MarkIcon mark={cell.mark} highlighted={highlighted} />
		<span className="sr-only">{MARK_LABEL[cell.mark]}</span>
		{cell.note === undefined ? null : cell.detail ? (
			<Tooltip>
				<TooltipTrigger asChild>
					<button
						type="button"
						className="cursor-help text-center text-[11px] leading-snug text-muted-foreground underline decoration-border decoration-dotted underline-offset-3 transition-colors hover:text-foreground hover:decoration-foreground"
					>
						{cell.note}
					</button>
				</TooltipTrigger>
				<TooltipContent>{cell.detail}</TooltipContent>
			</Tooltip>
		) : (
			<span className="text-center text-[11px] leading-snug text-muted-foreground">
				{cell.note}
			</span>
		)}
	</span>
);

export type CompareMatrixProps = {
	readonly products: readonly ProductId[];
	readonly features: readonly FeatureId[];
	readonly caption: string;
};

export const CompareMatrix = ({
	products,
	features,
	caption,
}: CompareMatrixProps) => (
	<TooltipProvider>
		<div className="overflow-x-auto rounded-xl border border-border bg-card">
			<table className="w-full min-w-[44rem] border-collapse text-sm">
				<caption className="sr-only">{caption}</caption>
				<thead>
					<tr className="border-b border-border">
						<th
							scope="col"
							className="px-4 py-3 text-left font-medium text-muted-foreground"
						/>
						{products.map((id) => (
							<th
								key={id}
								scope="col"
								className={cn(
									"px-3 py-3.5 text-center font-medium",
									id === "aqven"
										? "border-x border-brand-border/60 bg-brand-soft/35 font-semibold text-foreground"
										: "text-muted-foreground",
								)}
							>
								{PRODUCTS[id].name}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{features.map((featureId) => (
						<tr
							key={featureId}
							className="border-b border-border last:border-b-0"
						>
							<th scope="row" className="px-4 py-3 text-left font-normal">
								{FEATURES[featureId].label}
							</th>
							{products.map((id) => (
								<td
									key={id}
									className={cn(
										"px-3 py-3.5 align-middle",
										id === "aqven"
											? "border-x border-brand-border/60 bg-brand-soft/25"
											: "",
									)}
								>
									<MarkCell
										cell={FEATURES[featureId].cells[id]}
										highlighted={id === "aqven"}
									/>
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	</TooltipProvider>
);

export const MatrixLegend = () => (
	<p className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-xs text-muted-foreground">
		<span className="inline-flex items-center gap-1.5">
			<Check
				className="size-4 text-emerald-600 dark:text-emerald-400"
				aria-hidden="true"
			/>{" "}
			Yes
		</span>
		<span className="inline-flex items-center gap-1.5">
			<CircleDot
				className="size-3.5 text-amber-600 dark:text-amber-400"
				aria-hidden="true"
			/>{" "}
			Partly, or via extra setup (hover note for details)
		</span>
		<span className="inline-flex items-center gap-1.5">
			<X className="size-4 text-muted-foreground/50" aria-hidden="true" /> No
		</span>
	</p>
);

export const ALL_PRODUCTS: readonly ProductId[] = [
	"aqven",
	"langfuse",
	"langsmith",
	"phoenix",
	"promptfoo",
	"deepeval",
	"n8n",
	"langgraph",
];

export const ALL_FEATURES: readonly FeatureId[] = [
	"agentHarness",
	"trace",
	"experiments",
	"recheck",
	"stability",
	"selfHealing",
	"batch",
	"local",
	"hosted",
];
