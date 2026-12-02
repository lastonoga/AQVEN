/**
 * Serializes a VoltAgent WorkflowChain definition into a plain graph for the
 * UI. Every VoltAgent step carries a discriminated `type`; nested steps live
 * on `steps` (parallel-all/race), `step` (when/loop/foreach/map) — verified
 * against @voltagent/core dist. Our own pattern helpers may additionally
 * annotate `platformGraph` metadata.
 */

export interface GraphNode {
	id: string;
	type: string;
	purpose?: string;
	pattern?: string;
	parentStepId?: string;
	iteration?: number;
	llm?: boolean;
	inference?: Record<string, unknown>;
	children?: GraphNode[];
}

export interface WorkflowGraph {
	id: string;
	nodes: GraphNode[];
}

interface StepLike {
	id?: unknown;
	name?: unknown;
	type?: unknown;
	purpose?: unknown;
	steps?: unknown;
	step?: unknown;
	platformGraph?: {
		pattern?: unknown;
		parentStepId?: unknown;
		iteration?: unknown;
		llm?: unknown;
		inference?: unknown;
	};
}

function toNode(step: StepLike, fallbackId: string): GraphNode {
	const node: GraphNode = {
		id: typeof step.id === "string" ? step.id : fallbackId,
		type: typeof step.type === "string" ? step.type : "unknown",
	};
	if (typeof step.purpose === "string") node.purpose = step.purpose;
	const pg = step.platformGraph;
	if (pg) {
		if (typeof pg.pattern === "string") node.pattern = pg.pattern;
		if (typeof pg.parentStepId === "string")
			node.parentStepId = pg.parentStepId;
		if (typeof pg.iteration === "number" && Number.isFinite(pg.iteration)) {
			node.iteration = pg.iteration;
		}
		if (typeof pg.llm === "boolean") node.llm = pg.llm;
		if (
			pg.inference &&
			typeof pg.inference === "object" &&
			!Array.isArray(pg.inference)
		) {
			node.inference = pg.inference as Record<string, unknown>;
		}
	}

	const nested: StepLike[] = [];
	if (Array.isArray(step.steps)) nested.push(...(step.steps as StepLike[]));
	// VoltAgent createLoopStep sets both `steps: loopSteps` and `step: loopSteps[0]`.
	if (
		step.step &&
		typeof step.step === "object" &&
		!nested.includes(step.step as StepLike)
	) {
		nested.push(step.step as StepLike);
	}
	if (nested.length > 0) {
		node.children = nested.map((child, index) =>
			toNode(child, `${node.id}.${index}`),
		);
	}
	return node;
}

export function serializeWorkflowGraph(chain: {
	id?: unknown;
	config?: { id?: unknown };
	steps?: unknown;
}): WorkflowGraph {
	const steps = Array.isArray(chain.steps) ? (chain.steps as StepLike[]) : [];
	const id =
		typeof chain.id === "string"
			? chain.id
			: typeof chain.config?.id === "string"
				? chain.config.id
				: "unknown";
	return {
		id,
		nodes: steps.map((step, index) => toNode(step, `step-${index}`)),
	};
}
