import { statusIcon } from "@/components/core/icons";
import { Tip } from "@/components/core/tip";
import { TONE_TEXT } from "@/components/core/tone-classes";
import { statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
/**
 * WorkflowGraph — one truthful sequential rail for arbitrary 1…N steps.
 * Every adjacent pair has exactly one directed edge; the generic UI-only
 * terminal `end` follows the last real step. Nested step children stay
 * inline in labeled dashed subgraphs directly under their parent step,
 * never orphaned below `end` or masquerading as main-sequence steps.
 */

/** Structural node: fits both StepContract (probe) and Step (run). */
export type WorkflowNode = {
	id: string;
	pattern: string;
	purpose?: string;
	status?: string;
	llm?: boolean;
	children?: WorkflowNode[];
};

const PARALLEL_PATTERNS = new Set(["diverge", "parallel-all", "parallel-race"]);

function isParallelPattern(pattern: string): boolean {
	return PARALLEL_PATTERNS.has(pattern);
}

function subgraphLabel(step: WorkflowNode): string {
	switch (step.pattern) {
		case "foreach":
			return `foreach: ${step.id} (per item)`;
		case "diverge":
		case "parallel-all":
		case "parallel-race":
			return `parallel: ${step.id}`;
		case "critic-loop":
		case "loop":
			return `loop: ${step.id}`;
		case "converge":
		case "reduce":
			return `merge: ${step.id}`;
		default:
			return `${step.pattern}: ${step.id}`;
	}
}

function splitParallelChildren(
	parentId: string,
	children: WorkflowNode[],
): { branches: WorkflowNode[]; trailing: WorkflowNode | null } {
	if (children.length < 2) {
		return { branches: children, trailing: null };
	}
	const last = children[children.length - 1];
	if (
		last &&
		(last.id === `${parentId}-result` ||
			(last.id.endsWith("-result") &&
				(last.pattern === "reduce" ||
					last.pattern === "task" ||
					last.pattern === "func")))
	) {
		return { branches: children.slice(0, -1), trailing: last };
	}
	return { branches: children, trailing: null };
}

function splitCriticLoopChildren(
	parentId: string,
	children: WorkflowNode[],
): {
	initial: WorkflowNode;
	loopSteps: WorkflowNode[];
	finalize: WorkflowNode;
} | null {
	if (children.length < 3) return null;
	const first = children[0];
	const last = children[children.length - 1];
	const hasInitial =
		first &&
		(first.id === `${parentId}-initial` || first.id.endsWith("-initial"));
	const hasFinalize =
		last &&
		(last.id === `${parentId}-finalize` || last.id.endsWith("-finalize"));
	if (!hasInitial || !hasFinalize) return null;
	return {
		initial: first,
		loopSteps: children.slice(1, -1),
		finalize: last,
	};
}

function hasWideSubgraph(nodes: WorkflowNode[]): boolean {
	return nodes.some((node) => {
		const children = node.children ?? [];
		if (children.length === 0) return false;
		if (
			isParallelPattern(node.pattern) &&
			splitParallelChildren(node.id, children).branches.length > 1
		) {
			return true;
		}
		return hasWideSubgraph(children);
	});
}

function EdgeDown({ from, to }: { from: string; to: string }) {
	return (
		<span
			aria-hidden
			data-workflow-edge={`${from}->${to}`}
			className="relative mx-auto block h-4 w-[2px] flex-none bg-chart-track-border"
		>
			<span className="absolute -bottom-px -left-[3px] border-x-4 border-t-[6px] border-x-transparent border-t-chart-track-border" />
		</span>
	);
}

function Node({
	node,
	onNodeClick,
}: {
	node: WorkflowNode;
	onNodeClick?: (id: string) => void;
}) {
	const meta = node.status != null ? statusMeta("step", node.status) : null;
	const Icon = meta ? statusIcon(meta.icon) : null;
	const childCount = node.children?.length ?? 0;
	const markers = `${node.pattern}${node.llm ? ", LLM" : ""}${
		childCount > 0
			? `, ${childCount} ${childCount === 1 ? "step" : "steps"}`
			: ""
	}`;
	const tip = `${node.purpose ?? node.id}${meta ? `, ${meta.label}` : ""}`;
	return (
		<Tip content={tip}>
			<button
				type="button"
				data-workflow-node={node.id}
				onClick={onNodeClick ? () => onNodeClick(node.id) : undefined}
				aria-label={`${node.id}: ${tip}`}
				className={cn(
					"w-full min-w-0 rounded-lg border border-input bg-secondary/50 px-2.5 py-1.5 text-left",
					"transition-colors hover:border-accent hover:bg-secondary",
					"focus-visible:ring-2 focus-visible:ring-ring",
					onNodeClick ? "cursor-pointer" : "cursor-default",
				)}
			>
				<span className="block font-mono text-xs font-semibold break-words">
					{node.id}
				</span>
				<span className="mt-0.5 flex items-center gap-1.5 text-[10px] text-secondary-foreground">
					{meta && Icon ? (
						<Icon
							aria-hidden
							className={cn(
								"size-3 flex-none",
								TONE_TEXT[meta.tone],
								meta.live && "animate-pulse",
							)}
							strokeWidth={2}
						/>
					) : (
						<span
							aria-hidden
							className="size-[7px] flex-none rounded-full bg-muted-foreground"
						/>
					)}
					<span className="truncate">{markers}</span>
				</span>
			</button>
		</Tip>
	);
}

function Terminal() {
	return (
		<div
			data-workflow-terminal="end"
			aria-label="Workflow terminal: end"
			className="flex w-full items-center gap-2 rounded-lg border border-dashed border-input bg-muted/40 px-2.5 py-1.5"
		>
			<span className="font-mono text-xs font-semibold text-secondary-foreground">
				end
			</span>
			<span className="text-[10px] text-muted-foreground">terminal</span>
		</div>
	);
}

function Subgraph({
	step,
	onNodeClick,
}: {
	step: WorkflowNode;
	onNodeClick?: (id: string) => void;
}) {
	const children = step.children ?? [];
	const parallel = isParallelPattern(step.pattern)
		? splitParallelChildren(step.id, children)
		: null;
	const critic =
		step.pattern === "critic-loop"
			? splitCriticLoopChildren(step.id, children)
			: null;
	const wide = parallel != null && parallel.branches.length > 1;

	return (
		<div
			data-workflow-foreach={step.id}
			className={cn(
				"ml-4 mt-2 rounded-lg border border-dashed border-input bg-accent/4 px-2.5 py-1.5",
				wide ? "w-full max-w-[420px]" : "max-w-[320px]",
			)}
		>
			<div className="mb-1.5 text-[10px] font-medium tracking-wide text-accent">
				{subgraphLabel(step)}
			</div>
			{parallel ? (
				<>
					<div className="flex flex-wrap gap-2">
						{parallel.branches.map((branch) => (
							<div
								key={branch.id}
								className="flex min-w-[140px] flex-1 basis-[140px] flex-col"
							>
								<Node node={branch} onNodeClick={onNodeClick} />
								{branch.children?.length ? (
									<Subgraph step={branch} onNodeClick={onNodeClick} />
								) : null}
							</div>
						))}
					</div>
					{parallel.trailing && (
						<div className="flex flex-col items-center">
							<div
								aria-hidden
								className="mt-1 h-1.5 w-2/3 rounded-b-sm border-x border-b border-chart-track-border"
							/>
							<EdgeDown from={step.id} to={parallel.trailing.id} />
							<div className="w-full max-w-[280px]">
								<Node node={parallel.trailing} onNodeClick={onNodeClick} />
								{parallel.trailing.children?.length ? (
									<Subgraph
										step={parallel.trailing}
										onNodeClick={onNodeClick}
									/>
								) : null}
							</div>
						</div>
					)}
				</>
			) : critic ? (
				<ol className="m-0 flex w-full max-w-[280px] list-none flex-col p-0">
					<li className="flex min-w-0 flex-col">
						<Node node={critic.initial} onNodeClick={onNodeClick} />
						{critic.initial.children?.length ? (
							<Subgraph step={critic.initial} onNodeClick={onNodeClick} />
						) : null}
					</li>
					<li className="flex min-w-0 flex-col">
						<EdgeDown from={critic.initial.id} to={critic.loopSteps[0].id} />
						<div className="rounded-md border border-dashed border-input/80 bg-background/40 px-2 py-1.5">
							<div className="mb-1 text-[10px] tracking-wide text-muted-foreground">
								loop iterations
							</div>
							<GraphBody steps={critic.loopSteps} onNodeClick={onNodeClick} />
						</div>
					</li>
					<li className="flex min-w-0 flex-col">
						<EdgeDown
							from={critic.loopSteps[critic.loopSteps.length - 1].id}
							to={critic.finalize.id}
						/>
						<Node node={critic.finalize} onNodeClick={onNodeClick} />
						{critic.finalize.children?.length ? (
							<Subgraph step={critic.finalize} onNodeClick={onNodeClick} />
						) : null}
					</li>
				</ol>
			) : (
				<GraphBody steps={children} onNodeClick={onNodeClick} />
			)}
		</div>
	);
}

function GraphBody({
	steps,
	onNodeClick,
	terminal = false,
}: {
	steps: WorkflowNode[];
	onNodeClick?: (id: string) => void;
	terminal?: boolean;
}) {
	const sequence: { id: string; node: WorkflowNode | null }[] = [
		...steps.map((node) => ({ id: node.id, node })),
		...(terminal ? [{ id: "end", node: null }] : []),
	];
	const wide = hasWideSubgraph(steps);
	return (
		<ol
			className={cn(
				"m-0 flex w-full list-none flex-col p-0",
				wide ? "max-w-[440px]" : "max-w-[340px]",
			)}
		>
			{sequence.map((item, index) => {
				const previous = sequence[index - 1];
				return (
					<li
						key={`${item.node ? "node" : "terminal"}-${item.id}-${index}`}
						className="flex min-w-0 flex-col"
					>
						{previous && (
							<div className="w-full max-w-[280px]">
								<EdgeDown from={previous.id} to={item.id} />
							</div>
						)}
						{item.node ? (
							<>
								<div className="w-full max-w-[280px]">
									<Node node={item.node} onNodeClick={onNodeClick} />
								</div>
								{item.node.children?.length ? (
									<Subgraph step={item.node} onNodeClick={onNodeClick} />
								) : null}
							</>
						) : (
							<div className="w-full max-w-[280px]">
								<Terminal />
							</div>
						)}
					</li>
				);
			})}
		</ol>
	);
}

export function WorkflowGraph({
	steps,
	onNodeClick,
	className,
}: {
	steps: WorkflowNode[];
	onNodeClick?: (id: string) => void;
	className?: string;
}) {
	if (steps.length === 0) {
		return (
			<p className={cn("text-xs text-muted-foreground", className)}>
				No pipeline declared.
			</p>
		);
	}
	return (
		<div className={cn("min-w-0 max-w-full", className)}>
			<GraphBody steps={steps} terminal onNodeClick={onNodeClick} />
			<p className="mt-1.5 max-w-prose text-[11px] text-secondary-foreground">
				Click a node for its input/output schema, pattern and purpose. Steps run
				in the listed order; <span className="font-mono">end</span> is a UI
				terminal, not a pipeline step.
			</p>
		</div>
	);
}
