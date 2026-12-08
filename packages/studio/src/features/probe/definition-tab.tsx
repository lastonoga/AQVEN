import {
	type Column,
	DataTable,
	Drawer,
	FieldStructure,
	Grid2,
	JsonViewer,
	KeyValue,
	Section,
	TONE_BADGE_SOFT,
	Tip,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	WorkflowDagGraph,
	allowedSetKeysOf,
	probePipelineToDag,
} from "@/components/viz";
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
import { useMemo, useState } from "react";
import { VALIDATION_SECTION_IDS, ValidationCards } from "./validation-strip";

function findContractWithParent(
	steps: readonly StepContract[],
	targetId: string,
	parentId?: string,
	scopePrefix?: string,
): { step: StepContract; parentId?: string } | null {
	for (const s of steps) {
		const scopedId = scopePrefix ? `${scopePrefix}::${s.id}` : s.id;
		if (scopedId === targetId || s.id === targetId) {
			return { step: s, parentId };
		}
		const nested = s.children
			? findContractWithParent(s.children, targetId, s.id, scopedId)
			: null;
		if (nested) return nested;
	}
	return null;
}

interface FlatStepRow {
	step: StepContract;
	parentId?: string;
	selectId: string;
	depth: number;
}

function flattenStepContracts(
	steps: readonly StepContract[],
	parentId?: string,
	depth = 0,
	usedIds = new Set<string>(),
	scopePrefix?: string,
): FlatStepRow[] {
	const out: FlatStepRow[] = [];
	for (const s of steps) {
		const nextScope = scopePrefix ? `${scopePrefix}::${s.id}` : s.id;
		const selectId = usedIds.has(s.id) ? nextScope : s.id;
		usedIds.add(s.id);
		out.push({ step: s, parentId, selectId, depth });
		if (s.children && s.children.length > 0) {
			out.push(
				...flattenStepContracts(
					s.children,
					s.id,
					depth + 1,
					usedIds,
					nextScope,
				),
			);
		}
	}
	return out;
}

/** Definition-level step contract (R22: probe = definition, no run data). */
export function StepSchemaDrawer({
	stepId,
	definition,
	open,
	onOpenChange,
	onSelectStep,
}: {
	stepId: string | null;
	definition: ProbeDefinition;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onSelectStep?: (id: string) => void;
}) {
	const found = stepId
		? findContractWithParent(definition.pipeline, stepId)
		: null;
	const step = found?.step ?? null;
	const parentId = found?.parentId;
	const setKeys = step ? allowedSetKeysOf(step.allowedSets) : [];

	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			title={step ? `Step: ${step.id}` : "Step"}
			description="Step definition contract"
		>
			{step ? (
				<div className="space-y-4">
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
						{parentId && (
							<Button
								size="xs"
								variant="outline"
								className="h-5 px-2 font-mono text-[10px]"
								onClick={() => onSelectStep?.(parentId)}
							>
								in {parentId} →
							</Button>
						)}
						{step.children?.length ? (
							<Badge
								variant="outline"
								className={cn("h-5 px-2 text-[11px]", TONE_BADGE_SOFT.neutral)}
							>
								{step.children.length}{" "}
								{step.children.length === 1 ? "substep" : "substeps"}
							</Badge>
						) : null}
					</div>

					<FieldStructure
						title="Contract"
						rows={[
							{ key: "purpose", value: step.purpose },
							...(parentId
								? [{ key: "parentGroup", value: parentId, mono: true }]
								: []),
							...(step.agent
								? [{ key: "agent", value: step.agent, mono: true }]
								: []),
							...(setKeys.length > 0
								? [
										{
											key: "allowedSets",
											value: setKeys.join(", "),
											mono: true,
										},
									]
								: []),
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

					{step.children && step.children.length > 0 && (
						<div>
							<div className="mb-1.5 text-xs font-medium">
								Sub-workflow steps ({step.children.length})
							</div>
							<div className="flex flex-wrap gap-1.5">
								{step.children.map((child) => (
									<Button
										key={child.id}
										size="xs"
										variant="outline"
										className="font-mono text-xs"
										onClick={() => onSelectStep?.(child.id)}
									>
										{child.id}
										<span className="ml-1 text-[10px] text-muted-foreground">
											({child.pattern})
										</span>
									</Button>
								))}
							</div>
						</div>
					)}

					{step.prompt && (
						<div>
							<div className="mb-1.5 text-xs font-medium">Prompt template</div>
							<pre className="max-h-72 overflow-auto rounded-lg border border-border bg-background p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-secondary-foreground">
								{step.prompt}
							</pre>
						</div>
					)}

					{step.allowedSets && !Array.isArray(step.allowedSets) && (
						<JsonViewer
							data={step.allowedSets}
							title="allowedSets"
							defaultOpen={Object.keys(step.allowedSets).length <= 8}
						/>
					)}
					{step.inputSchema !== undefined && (
						<JsonViewer
							data={step.inputSchema}
							title="Input JSON Schema"
							defaultOpen={!step.children?.length}
						/>
					)}
					{step.outputSchema !== undefined && (
						<JsonViewer
							data={step.outputSchema}
							title="Output JSON Schema"
							defaultOpen={!step.children?.length}
						/>
					)}
				</div>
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
	/** R75: the CLI validate projection (additive; healthy -> absent). */
	validation?: ProbeValidation;
	/** "golden" items route to the Review tab (the screen owns the tabs). */
	onGoldenNavigate?: () => void;
}) {
	const [stepId, setStepId] = useState<string | null>(null);
	const [nestedOpen, setNestedOpen] = useState(false);
	const nested = definition.nestedExample;

	const dag = useMemo(
		() => probePipelineToDag(definition.pipeline),
		[definition.pipeline],
	);
	const flatSteps = useMemo(
		() => flattenStepContracts(definition.pipeline),
		[definition.pipeline],
	);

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

	const stepColumns: Column<FlatStepRow>[] = [
		{
			key: "id",
			label: "Step",
			render: ({ step: s, parentId, depth }) => (
				<div
					className="space-y-0.5"
					style={
						depth > 0
							? { paddingLeft: `${Math.min(depth, 3) * 14}px` }
							: undefined
					}
				>
					<div className="flex flex-wrap items-center gap-1.5">
						{depth > 0 && (
							<span
								aria-hidden
								className="font-mono text-[11px] text-muted-foreground"
							>
								↳
							</span>
						)}
						<span className="font-mono text-xs font-semibold">{s.id}</span>
						{parentId && (
							<Badge
								variant="outline"
								className={cn(
									"h-4 px-1.5 font-mono text-[10px]",
									TONE_BADGE_SOFT.neutral,
								)}
							>
								in {parentId}
							</Badge>
						)}
					</div>
					{s.purpose && s.purpose !== s.id && (
						<div className="text-[11px] text-secondary-foreground">
							{s.purpose}
						</div>
					)}
				</div>
			),
		},
		{
			key: "pattern",
			label: "Pattern",
			render: ({ step: s }) => (
				<div className="flex flex-wrap items-center gap-1">
					<Badge
						variant="outline"
						className={cn(
							"h-5 px-2 font-mono text-[11px]",
							s.llm ? TONE_BADGE_SOFT.info : TONE_BADGE_SOFT.neutral,
						)}
					>
						{s.pattern}
					</Badge>
					{s.llm && (
						<Badge
							variant="outline"
							className={cn(
								"h-5 px-1.5 font-mono text-[10px]",
								TONE_BADGE_SOFT.info,
							)}
						>
							LLM
						</Badge>
					)}
				</div>
			),
		},
		{
			key: "agent",
			label: "Agent",
			render: ({ step: s }) =>
				s.agent ? (
					<Badge
						variant="outline"
						className={cn(
							"h-5 px-2 font-mono text-[11px]",
							TONE_BADGE_SOFT.neutral,
						)}
					>
						{s.agent}
					</Badge>
				) : (
					<span className="text-xs text-muted-foreground">—</span>
				),
		},
		{
			key: "guards",
			label: "Validators & sets",
			render: ({ step: s }) => {
				const setKeys = allowedSetKeysOf(s.allowedSets);
				const validators = s.validators ?? [];
				if (setKeys.length === 0 && validators.length === 0) {
					return <span className="text-xs text-muted-foreground">—</span>;
				}
				return (
					<div className="flex flex-wrap gap-1">
						{setKeys.map((k) => (
							<Badge
								key={`set:${k}`}
								variant="outline"
								className={cn(
									"h-5 px-1.5 font-mono text-[10px]",
									TONE_BADGE_SOFT.info,
								)}
							>
								allowed:{k}
							</Badge>
						))}
						{validators.map((v) => (
							<Badge
								key={`val:${v}`}
								variant="outline"
								className={cn(
									"h-5 px-1.5 font-mono text-[10px]",
									TONE_BADGE_SOFT.neutral,
								)}
							>
								{v}
							</Badge>
						))}
					</div>
				);
			},
		},
		{
			key: "contract",
			label: "Contract",
			num: true,
			render: ({ step: s, selectId }) => (
				<Button size="xs" variant="outline" onClick={() => setStepId(selectId)}>
					{s.prompt ? "Prompt & schema" : "Inspect schema"}
				</Button>
			),
		},
	];

	const metricColumns: Column<MetricContract>[] = [
		{
			key: "name",
			label: "Metric",
			render: (m) => {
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
									<span className="font-mono text-[11px]">{m.name}</span>
								}
							>
								<span
									// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor
									tabIndex={0}
									className="cursor-help font-mono text-xs font-semibold text-foreground"
								>
									{display}
								</span>
							</Tip>
						) : (
							<span className="font-mono text-xs font-semibold text-foreground">
								{display}
							</span>
						)}
						{m.primary ? (
							<Badge
								variant="outline"
								className={cn("h-4 px-1.5 text-[10px]", TONE_BADGE_SOFT.info)}
							>
								{m.headlineKey ? `primary · ${m.headlineKey}` : "primary"}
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
			render: (m) => {
				if (!m.kind) {
					return <span className="text-xs text-muted-foreground">—</span>;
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
			render: (m) => {
				const display = resolveMetricDisplayLabel(m.name);
				const showDesc = Boolean(
					m.desc && (!m.formula || m.desc.trim() !== m.formula.trim()),
				);
				if (!showDesc && !m.formula) {
					return <span className="text-xs text-muted-foreground">—</span>;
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
			key: "target",
			label: "Target",
			render: (m) => {
				const t = formatTargetValueOnly(m.target, m.unit);
				const km = m.kind ? metricKindMeta(m.kind) : null;
				const pm = m.polarity ? metricPolarityMeta(m.polarity) : null;
				const dedupUnit =
					m.unit && m.unit !== km?.label && !t ? m.unit : undefined;
				const parts = [
					t || null,
					pm?.known && m.polarity !== "neutral" ? pm.label : null,
					dedupUnit ?? null,
				].filter(Boolean);
				if (parts.length === 0 && (!pm || pm.known)) {
					return <span className="text-xs text-muted-foreground">—</span>;
				}
				return (
					<span className="inline-flex flex-wrap items-center gap-1.5 font-mono text-xs whitespace-nowrap text-secondary-foreground tabular-nums">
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
	];

	const hasProbeSchemas =
		definition.inputSchema != null || definition.outputSchema != null;

	return (
		<div className="space-y-[var(--sp-5)]">
			<ValidationCards validation={validation} onNavigate={navigateToItem} />

			{/* 1. Hero Workflow DAG + Connected Steps Table (matches Pipelines -> Definition) */}
			<div id="def-pipeline" className="space-y-[var(--sp-5)] scroll-mt-20">
				<Section
					title={
						dag.groups.length > 0
							? `Workflow graph (${dag.nodes.length} steps · ${dag.groups.length} ${dag.groups.length === 1 ? "sub-workflow" : "sub-workflows"})`
							: `Workflow graph (${dag.nodes.length} ${dag.nodes.length === 1 ? "step" : "steps"})`
					}
					actions={
						<span className="text-xs text-muted-foreground">
							click any card or sub-workflow header to inspect its contract
						</span>
					}
				>
					<WorkflowDagGraph
						nodes={dag.nodes}
						edges={dag.edges}
						groups={dag.groups}
						selectedNodeId={stepId}
						onSelectNode={setStepId}
						emptyText="No workflow steps declared."
					/>
				</Section>

				{flatSteps.length > 0 && (
					<Section title={`Workflow steps (${flatSteps.length})`}>
						<DataTable
							columns={stepColumns}
							rows={flatSteps}
							rowKey={(row) => `${row.parentId ?? "root"}::${row.step.id}`}
						/>
					</Section>
				)}
			</div>

			{/* 2. Contract Checks & Declared Metrics (same order & 4-col table as Pipelines -> Definition) */}
			<div id="def-checks" className="scroll-mt-20">
				<Section title={`Contract checks (${definition.checks.length})`}>
					<ChecksTable
						mode="definition"
						checks={definition.checks.map((info) => ({
							name: info.name,
							info,
						}))}
					/>
				</Section>
			</div>

			<div id="def-metrics" className="scroll-mt-20">
				<Section
					title={`Declared metrics (${definition.metrics?.length ?? 0})`}
				>
					{(definition.metrics ?? []).length > 0 ? (
						<DataTable
							columns={metricColumns}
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

			{/* 3. Stability, Identity, Item Fields & Partition grouped coherently */}
			<div id="def-fields" className="scroll-mt-20">
				<FieldRulesList
					fields={definition.fields}
					title={`Item fields (${definition.fields.length})`}
				/>
			</div>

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

			<div id="def-partition" className="scroll-mt-20">
				{definition.partition && (
					<PartitionSection
						partition={definition.partition}
						probeId={probeId}
					/>
				)}
			</div>

			{/* 4. Whole-probe Input / Output JSON Schemas (collapsed by default to prevent scroll bloat) */}
			{hasProbeSchemas && (
				<Section title="Input & output schemas">
					<Grid2>
						{definition.inputSchema != null && (
							<JsonViewer
								data={definition.inputSchema}
								title="Input schema (dataset)"
								defaultOpen={false}
							/>
						)}
						{definition.outputSchema != null && (
							<JsonViewer
								data={definition.outputSchema}
								title="Output schema (result)"
								defaultOpen={false}
							/>
						)}
					</Grid2>
				</Section>
			)}

			<StepSchemaDrawer
				stepId={stepId}
				definition={definition}
				open={stepId != null}
				onOpenChange={(o) => !o && setStepId(null)}
				onSelectStep={setStepId}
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
		</div>
	);
}
