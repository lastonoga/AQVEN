import {
	type Column,
	DataTable,
	Drawer,
	FieldStructure,
	Grid2,
	JsonViewer,
	KeyValue,
	Section,
	StateBlock,
} from "@/components/core";
import { TONE_BADGE_SOFT, Tip } from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { WorkflowGraph } from "@/components/viz";
import { ChecksTable } from "@/features/shared/checks-table";
import {
	FormulaDisclosureBadge,
	formatTargetValueOnly,
	resolveMetricDisplayLabel,
} from "@/features/shared/metric-helpers";
import {
	FieldRulesList,
	PartitionSection,
} from "@/features/shared/partition-section";
import { metricKindMeta, metricPolarityMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type {
	MetricContract,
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
						...(definition.identitySource
							? [
									{
										key: "identitySource",
										value: definition.identitySource,
										mono: true,
									},
								]
							: []),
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

			<div id="def-metrics" className="scroll-mt-20">
				<Section
					title={`Declared metrics (${definition.metrics?.length ?? 0})`}
					subtitle="Each probe metric with its kind, formula / field sources, polarity, unit, and target"
				>
					{(definition.metrics ?? []).length > 0 ? (
						<DataTable
							columns={
								[
									{
										key: "name",
										label: "Metric",
										render: (m: MetricContract) => {
											const display = resolveMetricDisplayLabel(m.name);
											const slugDiffers = display !== m.name;
											return (
												<span
													data-metric={m.name}
													className="inline-flex flex-wrap items-center gap-1.5"
												>
													{slugDiffers ? (
														<Tip
															content={
																<span className="font-mono text-[11px]">
																	{m.name}
																</span>
															}
														>
															<span
																// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor
																tabIndex={0}
																className="cursor-help text-xs font-semibold text-foreground"
															>
																{display}
															</span>
														</Tip>
													) : (
														<span className="text-xs font-semibold text-foreground">
															{display}
														</span>
													)}
													{m.primary ? (
														<Badge
															variant="outline"
															className={cn(
																"h-4 px-1.5 text-[10px]",
																TONE_BADGE_SOFT.info,
															)}
														>
															{m.headlineKey
																? `primary · ${m.headlineKey}`
																: "primary"}
														</Badge>
													) : m.headlineKey ? (
														<Badge
															variant="outline"
															className={cn(
																"h-4 px-1.5 text-[10px]",
																TONE_BADGE_SOFT.neutral,
															)}
														>
															headline · {m.headlineKey}
														</Badge>
													) : null}
												</span>
											);
										},
									},
									{
										key: "kind",
										label: "Kind",
										render: (m: MetricContract) => {
											if (!m.kind) {
												return (
													<span className="text-xs text-muted-foreground">
														—
													</span>
												);
											}
											const km = metricKindMeta(m.kind);
											if (!km.known) {
												return (
													<Badge
														variant="outline"
														data-unknown="true"
														className={cn(
															"h-5 px-2 font-mono text-[11px]",
															TONE_BADGE_SOFT[km.tone],
														)}
													>
														{km.label}
													</Badge>
												);
											}
											return (
												<span className="font-mono text-xs text-secondary-foreground">
													{km.label}
												</span>
											);
										},
									},
									{
										key: "formula",
										label: "Description & formula",
										render: (m: MetricContract) => {
											const display = resolveMetricDisplayLabel(m.name);
											const showDesc = Boolean(
												m.desc &&
													(!m.formula || m.desc.trim() !== m.formula.trim()),
											);
											if (!showDesc && !m.formula) {
												return (
													<span className="text-xs text-muted-foreground">
														—
													</span>
												);
											}
											return (
												<span className="inline-flex flex-wrap items-center gap-2">
													{showDesc && (
														<span className="text-xs text-secondary-foreground">
															{m.desc}
														</span>
													)}
													{m.formula && (
														<FormulaDisclosureBadge
															expression={m.formula}
															rawKey={m.name !== display ? m.name : undefined}
														/>
													)}
												</span>
											);
										},
									},
									{
										key: "polarity",
										label: "Polarity & unit",
										render: (m: MetricContract) => {
											const km = m.kind ? metricKindMeta(m.kind) : null;
											const pm = m.polarity
												? metricPolarityMeta(m.polarity)
												: null;
											const dedupUnit =
												m.unit && m.unit !== km?.label ? m.unit : undefined;
											const parts: string[] = [];
											if (pm?.known && m.polarity !== "neutral") {
												parts.push(pm.label);
											}
											if (dedupUnit) {
												parts.push(dedupUnit);
											}
											if (parts.length === 0 && (!pm || pm.known)) {
												return (
													<span className="text-xs text-muted-foreground">
														—
													</span>
												);
											}
											return (
												<span className="inline-flex flex-wrap items-center gap-1.5 text-xs text-secondary-foreground">
													{pm && !pm.known && (
														<Badge
															variant="outline"
															data-unknown="true"
															className={cn(
																"h-5 px-2 font-mono text-[11px]",
																TONE_BADGE_SOFT[pm.tone],
															)}
														>
															{pm.label}
														</Badge>
													)}
													{parts.length > 0 && <span>{parts.join(" · ")}</span>}
												</span>
											);
										},
									},
									{
										key: "target",
										label: "Target",
										render: (m: MetricContract) => {
											const t = formatTargetValueOnly(m.target, m.unit);
											return t ? (
												<span className="font-mono text-xs tabular-nums">
													{t}
												</span>
											) : (
												<span className="text-xs text-muted-foreground">—</span>
											);
										},
									},
								] as Column<MetricContract>[]
							}
							rows={definition.metrics ?? []}
							rowKey={(m) => m.name}
							stickyFirst
							size="sm"
						/>
					) : (
						<p className="text-xs text-muted-foreground">
							No probe metrics declared.
						</p>
					)}
				</Section>
			</div>

			<div id="def-checks" className="scroll-mt-20">
				<Section
					title={`Contract checks (${definition.checks.length})`}
					subtitle="Each check with its rule and threshold"
				>
					<ChecksTable
						mode="definition"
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
