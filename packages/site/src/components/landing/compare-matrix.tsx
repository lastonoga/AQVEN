import { cn } from "cn";
import { Check, CircleDot, X } from "lucide-react";

type Mark = "yes" | "no" | "partly";

type Cell = { readonly mark: Mark; readonly note?: string };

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
	| "trace"
	| "experiments"
	| "recheck"
	| "stability"
	| "sameCode"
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
const partly = (note: string): Cell => ({ mark: "partly", note });
const noWith = (note: string): Cell => ({ mark: "no", note });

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
	trace: {
		id: "trace",
		label: "Full trace of every step, prompt, and token cost",
		cells: {
			aqven: YES,
			langfuse: YES,
			langsmith: YES,
			phoenix: YES,
			promptfoo: YES,
			deepeval: YES,
			n8n: YES,
			langgraph: partly("via LangSmith"),
		},
	},
	experiments: {
		id: "experiments",
		label: "Side-by-side comparisons on your own saved examples",
		cells: {
			aqven: YES,
			langfuse: YES,
			langsmith: YES,
			phoenix: YES,
			promptfoo: YES,
			deepeval: YES,
			n8n: partly("plan-dependent"),
			langgraph: partly("via LangSmith"),
		},
	},
	recheck: {
		id: "recheck",
		label: "Re-run newly added checks on saved answers for $0.00",
		cells: {
			aqven: YES,
			langfuse: partly("on stored traces"),
			langsmith: partly("on existing runs"),
			phoenix: partly("on exported traces"),
			promptfoo: partly("with response cache"),
			deepeval: partly("on saved outputs"),
			n8n: NO,
			langgraph: NO,
		},
	},
	stability: {
		id: "stability",
		label: "Repeated-run consistency test that pinpoints flipping inputs",
		cells: {
			aqven: YES,
			langfuse: NO,
			langsmith: partly("repetitions, manual diff"),
			phoenix: NO,
			promptfoo: partly("repeat stats only"),
			deepeval: noWith("single-run scores"),
			n8n: NO,
			langgraph: NO,
		},
	},
	sameCode: {
		id: "sameCode",
		label:
			"Tested steps connect directly into production workflows with human review & checkpoint restart",
		cells: {
			aqven: YES,
			langfuse: NO,
			langsmith: NO,
			phoenix: NO,
			promptfoo: NO,
			deepeval: NO,
			n8n: YES,
			langgraph: YES,
		},
	},
	batch: {
		id: "batch",
		label:
			"Built-in ~50%-off provider Batch API execution across multi-stage workflows",
		cells: {
			aqven: YES,
			langfuse: NO,
			langsmith: NO,
			phoenix: NO,
			promptfoo: partly("single-step evals"),
			deepeval: NO,
			n8n: partly("custom HTTP polling"),
			langgraph: partly("custom node code"),
		},
	},
	local: {
		id: "local",
		label: "Runs 100% locally in TypeScript with no vendor account",
		cells: {
			aqven: YES,
			langfuse: partly("Docker self-host"),
			langsmith: noWith("Enterprise self-host"),
			phoenix: partly("local Python server"),
			promptfoo: YES,
			deepeval: partly("local Python library"),
			n8n: YES,
			langgraph: YES,
		},
	},
	hosted: {
		id: "hosted",
		label: "Hosted multi-user cloud dashboard",
		cells: {
			aqven: NO,
			langfuse: YES,
			langsmith: YES,
			phoenix: YES,
			promptfoo: partly("Enterprise"),
			deepeval: partly("Confident AI"),
			n8n: YES,
			langgraph: partly("paid platform"),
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
		{cell.note === undefined ? null : (
			<span className="text-center text-[11px] leading-tight text-muted-foreground">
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
	<div className="overflow-x-auto rounded-xl border border-border bg-card">
		<table className="w-full min-w-[40rem] border-collapse text-sm">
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
			Partly, or on a paid plan
		</span>
		<span className="inline-flex items-center gap-1.5">
			<X className="size-4 text-muted-foreground/50" aria-hidden="true" /> No
		</span>
	</p>
);

export const LANDING_PRODUCTS: readonly ProductId[] = [
	"aqven",
	"langfuse",
	"langsmith",
	"promptfoo",
	"deepeval",
	"n8n",
];

export const LANDING_FEATURES: readonly FeatureId[] = [
	"trace",
	"experiments",
	"recheck",
	"stability",
	"sameCode",
	"batch",
	"hosted",
];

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
	"trace",
	"experiments",
	"recheck",
	"stability",
	"sameCode",
	"batch",
	"local",
	"hosted",
];
