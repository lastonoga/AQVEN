import { cn } from "cn";
import { Check, Contrast, X } from "lucide-react";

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
	| "stability"
	| "sameCode"
	| "offlineCheck"
	| "extensible"
	| "hosted"
	| "local";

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
		label: "Full trace of every step, prompt, and cost",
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
		label: "Side-by-side tests on your own real data",
		cells: {
			aqven: YES,
			langfuse: YES,
			langsmith: YES,
			phoenix: YES,
			promptfoo: YES,
			deepeval: YES,
			n8n: partly("parallelism plan-bound"),
			langgraph: partly("via LangSmith"),
		},
	},
	stability: {
		id: "stability",
		label: "Repeated-run stability checks (spots flaky items)",
		cells: {
			aqven: YES,
			langfuse: NO,
			langsmith: partly("repetitions, no flaky item mask"),
			phoenix: NO,
			promptfoo: partly("repeat stats, no field/cluster stability"),
			deepeval: noWith("single-run scores"),
			n8n: NO,
			langgraph: NO,
		},
	},
	sameCode: {
		id: "sameCode",
		label: "Tested steps snap straight into production (no rewrite)",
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
	offlineCheck: {
		id: "offlineCheck",
		label: "Free offline setup checks + mock test before spending tokens",
		cells: {
			aqven: YES,
			langfuse: NO,
			langsmith: NO,
			phoenix: NO,
			promptfoo: NO,
			deepeval: NO,
			n8n: partly("config checks"),
			langgraph: partly("graph types"),
		},
	},
	extensible: {
		id: "extensible",
		label: "Works with any data type (text, JSON, images) & custom matchers",
		cells: {
			aqven: YES,
			langfuse: partly("text & trace scoring"),
			langsmith: partly("custom evaluators"),
			phoenix: partly("custom evaluators"),
			promptfoo: partly("custom JS assertions"),
			deepeval: partly("custom Python metrics"),
			n8n: partly("node plugins"),
			langgraph: YES,
		},
	},
	hosted: {
		id: "hosted",
		label: "Hosted cloud dashboard for a team",
		cells: {
			aqven: NO,
			langfuse: YES,
			langsmith: YES,
			phoenix: YES,
			promptfoo: partly("Enterprise"),
			deepeval: partly("Confident AI"),
			n8n: YES,
			langgraph: partly("paid"),
		},
	},
	local: {
		id: "local",
		label: "Runs locally in TypeScript, no vendor account",
		cells: {
			aqven: YES,
			langfuse: YES,
			langsmith: noWith("Enterprise self-host only"),
			phoenix: YES,
			promptfoo: YES,
			deepeval: YES,
			n8n: YES,
			langgraph: YES,
		},
	},
};

const MARK_LABEL: Readonly<Record<Mark, string>> = {
	yes: "Yes",
	no: "No",
	partly: "Partly",
};

const MarkIcon = ({ mark }: { mark: Mark }) => {
	const icons: Readonly<Record<Mark, React.ReactNode>> = {
		yes: <Check className="size-5 text-foreground" aria-hidden="true" />,
		no: <X className="size-5 text-muted-foreground/60" aria-hidden="true" />,
		partly: (
			<Contrast className="size-4.5 text-muted-foreground" aria-hidden="true" />
		),
	};
	return icons[mark];
};

const MarkCell = ({ cell }: { cell: Cell }) => (
	<span className="flex flex-col items-center gap-1">
		<MarkIcon mark={cell.mark} />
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
								"px-3 py-3 text-center font-medium",
								id === "aqven"
									? "bg-muted text-foreground"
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
									"px-3 py-3 align-middle",
									id === "aqven" ? "bg-muted" : "",
								)}
							>
								<MarkCell cell={FEATURES[featureId].cells[id]} />
							</td>
						))}
					</tr>
				))}
			</tbody>
		</table>
	</div>
);

export const MatrixLegend = () => (
	<p className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
		<span className="inline-flex items-center gap-1.5">
			<Check className="size-4 text-foreground" aria-hidden="true" /> Yes
		</span>
		<span className="inline-flex items-center gap-1.5">
			<Contrast className="size-3.5" aria-hidden="true" /> Partly, or on a paid
			plan
		</span>
		<span className="inline-flex items-center gap-1.5">
			<X className="size-4 text-muted-foreground/60" aria-hidden="true" /> No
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
	"stability",
	"sameCode",
	"offlineCheck",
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
	"stability",
	"sameCode",
	"offlineCheck",
	"extensible",
	"hosted",
	"local",
];
