import {
	Card,
	EmptyState,
	FieldStructure,
	GlossaryTerm,
	KeyValue,
	Section,
} from "@/components/core";
import { fmtScore } from "@/lib/format";
/**
 * PartitionSection — the probe's SINGLE partition spec (0…1, owner decision
 * §8.3): null → honest EmptyState, never a fake card. Data-first EN names.
 * FieldRulesList — item fields as plain rows (field / rule / method),
 * data-first from FieldRule[] (Definition + matching gates); terms come from
 * the UI glossary, NOT from fabricated display metadata (§8.10).
 */
import type { FieldRule, PartitionSpec } from "@aqven/shared";

export function PartitionSection({
	partition,
	probeId,
}: { partition: PartitionSpec | null; probeId: string }) {
	if (!partition) {
		return (
			<Section title={`Partition — ${probeId}`}>
				<EmptyState
					title="Partition not declared"
					hint="This probe does not declare a partition spec — grouping agreement is not measured for it."
				/>
			</Section>
		);
	}
	return (
		<Section title={`Partition — ${probeId}`}>
			<Card className="gap-2">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="font-mono text-xs font-semibold">
						partition (of {partition.of})
					</span>
					<KeyValue>label-free</KeyValue>
				</div>
				<FieldStructure
					title="spec"
					rows={[
						{ key: "of (kind value)", value: partition.of, mono: true },
						{ key: "clusterBy", value: partition.clusterBy, mono: true },
						{
							key: "method",
							value: (
								<GlossaryTerm termKey="partition">
									label-free grouping agreement: ARI (Hubert–Arabie,
									chance-corrected) + pairwise co-membership F1; cluster names
									ignored
								</GlossaryTerm>
							),
						},
					]}
				/>
			</Card>
		</Section>
	);
}

export function FieldRulesList({
	fields,
	title,
}: { fields: FieldRule[]; title: string }) {
	return (
		<Section title={title}>
			<div className="space-y-1.5">
				{fields.map((f) => (
					<div
						key={f.field}
						className="flex flex-wrap items-baseline gap-x-4 gap-y-1 rounded-md border border-border bg-card px-3 py-2"
					>
						<span className="w-24 shrink-0 font-mono text-xs font-semibold">
							{f.field}
						</span>
						<span className="min-w-0 flex-1 text-xs text-secondary-foreground">
							<span className="block">
								{f.features && f.features.length > 0 ? (
									<>
										<GlossaryTerm termKey="stem">features</GlossaryTerm>:{" "}
										{f.rule}
									</>
								) : (
									f.rule
								)}
							</span>
							{f.threshold < 1 && (
								<span className="block text-[11px] text-muted-foreground">
									pass ≥ {fmtScore(f.threshold, 2)}
								</span>
							)}
						</span>
					</div>
				))}
			</div>
		</Section>
	);
}
