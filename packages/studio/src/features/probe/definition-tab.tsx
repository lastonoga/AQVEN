import {
	Drawer,
	FieldStructure,
	Grid2,
	JsonViewer,
	KeyValue,
	Section,
	StateBlock,
} from "@/components/core";
import { TONE_BADGE_SOFT } from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { WorkflowGraph } from "@/components/viz";
import { ChecksTable } from "@/features/shared/checks-table";
import {
	FieldRulesList,
	PartitionSection,
} from "@/features/shared/partition-section";
import { cn } from "@/lib/utils";
import type {
	ProbeDefinition,
	ProbeValidation,
	ProbeValidationItem,
	StepContract,
} from "@aqven/shared";
import { ArrowRight } from "lucide-react";
/**
 * Probe Definition tab (§1.5, R1/R22): item fields + resolved identity,
 * nested field example (drawer, not inline expand), WorkflowGraph (ONLY on
 * Probe) with node click → StepSchemaDrawer (definition contract, no run
 * data), PartitionSection 0…N, ChecksTable with rule content (R3).
 * R75: validation cards on top (the CLI validate checks, data-first);
 * a card click scrolls to the relevant section anchor.
 */
import { useState } from "react";
import { VALIDATION_SECTION_IDS, ValidationCards } from "./validation-strip";

function findContract(steps: StepContract[], id: string): StepContract | null {
	for (const s of steps) {
		if (s.id === id) return s;
		const nested = s.children ? findContract(s.children, id) : null;
		if (nested) return nested;
	}
	return null;
}

/** Definition-level step contract (R22: probe = definition, no run data). */
export function StepSchemaDrawer({
	stepId,
	definition,
	open,
	onOpenChange,
}: {
	stepId: string | null;
	definition: ProbeDefinition;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const step = stepId ? findContract(definition.pipeline, stepId) : null;
	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			title={step ? `Step: ${step.id}` : "Step"}
			description="Step definition contract"
		>
			{step ? (
				<>
					<div className="flex flex-wrap items-center gap-1.5">
						<Badge
							variant="outline"
							className={cn(
								"h-5 px-2 font-mono text-[11px]",
								TONE_BADGE_SOFT.neutral,
							)}
						>
							{step.pattern}
						</Badge>
						{step.llm && (
							<Badge
								variant="outline"
								className={cn("h-5 px-2 text-[11px]", TONE_BADGE_SOFT.info)}
							>
								LLM
							</Badge>
						)}
						{step.children?.length ? (
							<Badge
								variant="outline"
								className={cn("h-5 px-2 text-[11px]", TONE_BADGE_SOFT.neutral)}
							>
								foreach ({step.children.length} children)
							</Badge>
						) : null}
					</div>
					<FieldStructure
						title="Contract"
						rows={[
							{ key: "purpose", value: step.purpose },
							...(step.agent
								? [{ key: "agent", value: step.agent, mono: true }]
								: []),
							...(step.prompt ? [{ key: "prompt", value: step.prompt }] : []),
							...(step.validators?.length
								? [
										{
											key: "validators",
											value: step.validators.join(", "),
											mono: true,
										},
									]
								: []),
						]}
					/>
					{step.allowedSets && (
						<JsonViewer
							data={step.allowedSets}
							title="allowedSets"
							defaultOpen
						/>
					)}
					<JsonViewer
						data={step.inputSchema}
						title="Input JSON Schema"
						defaultOpen
					/>
					<JsonViewer
						data={step.outputSchema}
						title="Output JSON Schema"
						defaultOpen
					/>
					{step.children && step.children.length > 0 && (
						<div>
							<div className="mb-1.5 text-xs font-medium">foreach children</div>
							<WorkflowGraph steps={step.children} />
						</div>
					)}
				</>
			) : (
				<KeyValue>Step not found in the definition.</KeyValue>
			)}
		</Drawer>
	);
}

export function DefinitionTab({
	definition,
	probeId,
	validation,
	onGoldenNavigate,
}: {
	definition: ProbeDefinition;
	probeId: string;
	/** R75: the CLI validate projection (additive; healthy → absent). */
	validation?: ProbeValidation;
	/** "golden" items route to the Review tab (the screen owns the tabs). */
	onGoldenNavigate?: () => void;
}) {
	const [stepId, setStepId] = useState<string | null>(null);
	const [nestedOpen, setNestedOpen] = useState(false);
	const [foreachOpen, setForeachOpen] = useState(false);
	const foreachStep = definition.pipeline.find((s) => s.children?.length);
	const nested = definition.nestedExample;

	const navigateToItem = (item: ProbeValidationItem) => {
		if (item.section === "golden") {
			onGoldenNavigate?.();
			return;
		}
		const anchor = item.section
			? VALIDATION_SECTION_IDS[item.section]
			: undefined;
		if (!anchor) return;
		document
			.getElementById(anchor)
			?.scrollIntoView({ behavior: "smooth", block: "start" });
	};

	return (
		<div className="space-y-[var(--sp-6)]">
			<ValidationCards validation={validation} onNavigate={navigateToItem} />
			<div id="def-fields" className="scroll-mt-20">
				<FieldRulesList
					fields={definition.fields}
					title={`Item fields (${definition.fields.length}) — ${probeId}`}
				/>
			</div>
			{/* R48: identity is a titled structured card, not a helper line
			    floating above the next section heading. */}
			<div id="def-identity" className="scroll-mt-20">
				<FieldStructure
					title="Resolved identity"
					rows={[
						{ key: "identity", value: definition.resolvedIdentity, mono: true },
						{
							key: "method",
							value:
								"AND across all declared field gates — every field must pass its threshold for a match",
						},
					]}
				/>
			</div>

			{nested && (
				<Section
					title={`Nested field example (${nested.fields.length} fields)`}
					subtitle="Canonical subfields of the nested object"
					actions={
						<Button
							size="xs"
							variant="outline"
							onClick={() => setNestedOpen(true)}
						>
							Open example <ArrowRight aria-hidden />
						</Button>
					}
				>
					<div className="flex flex-wrap gap-1.5">
						{nested.objects.map((o) => (
							<Badge
								key={o.name}
								variant="outline"
								className={cn("h-5 px-2 text-[11px]", TONE_BADGE_SOFT.neutral)}
							>
								{o.name}
							</Badge>
						))}
					</div>
				</Section>
			)}

			{/* R48: the click hint lives ONCE, in the graph legend below it. */}
			<div id="def-pipeline" className="scroll-mt-20">
				<Section
					title={`Pipeline — workflow graph (${definition.pipeline.length} steps)`}
					actions={
						foreachStep ? (
							<Button
								size="xs"
								variant="outline"
								onClick={() => setForeachOpen(true)}
							>
								Nested foreach example <ArrowRight aria-hidden />
							</Button>
						) : undefined
					}
				>
					<WorkflowGraph steps={definition.pipeline} onNodeClick={setStepId} />
				</Section>
			</div>

			{/* R47: whole-probe input/output contract, next to fields/pipeline. */}
			<Section
				title="Probe input / output schema"
				subtitle="The dataset input shape and the result shape of the whole probe"
			>
				{definition.inputSchema != null || definition.outputSchema != null ? (
					<Grid2>
						{definition.inputSchema != null && (
							<JsonViewer
								data={definition.inputSchema}
								title="Input schema (dataset)"
								defaultOpen
							/>
						)}
						{definition.outputSchema != null && (
							<JsonViewer
								data={definition.outputSchema}
								title="Output schema (result)"
								defaultOpen
							/>
						)}
					</Grid2>
				) : (
					<StateBlock
						kind="no-data"
						title="Probe-level schema not declared"
						hint="This definition carries no whole-probe input/output schema — only per-step contracts."
					/>
				)}
			</Section>

			<div id="def-partition" className="scroll-mt-20">
				<PartitionSection partition={definition.partition} probeId={probeId} />
			</div>

			<div id="def-checks" className="scroll-mt-20">
				<Section
					title={`Contract checks (${definition.checks.length})`}
					subtitle="Each check with its rule and threshold"
				>
					<ChecksTable
						checks={definition.checks.map((info) => ({
							name: info.name,
							info,
						}))}
					/>
				</Section>
			</div>

			<StepSchemaDrawer
				stepId={stepId}
				definition={definition}
				open={stepId != null}
				onOpenChange={(o) => !o && setStepId(null)}
			/>

			<Drawer
				open={nestedOpen}
				onOpenChange={setNestedOpen}
				title="Nested field example"
				description="Structured nested fields"
			>
				{nested && (
					<>
						<FieldRulesList
							fields={nested.fields}
							title={`Canonical subfields (${nested.fields.length})`}
						/>
						{nested.objects.map((obj) => (
							<FieldStructure
								key={obj.name}
								title={obj.name}
								rows={obj.rows.map((r) => ({
									key: r.key,
									value: r.value,
									mono: true,
								}))}
							/>
						))}
					</>
				)}
			</Drawer>

			<Drawer
				open={foreachOpen}
				onOpenChange={setForeachOpen}
				title={foreachStep ? `foreach: ${foreachStep.id}` : "foreach"}
				description="Nested foreach sub-graph"
			>
				{foreachStep && (
					<>
						<KeyValue>{foreachStep.purpose}</KeyValue>
						<WorkflowGraph
							steps={foreachStep.children ?? []}
							onNodeClick={(id) => {
								setForeachOpen(false);
								setStepId(id);
							}}
						/>
					</>
				)}
			</Drawer>
		</div>
	);
}
