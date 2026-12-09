import { TONE_BADGE_SOFT } from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type {
	PipelineValidation,
	ProbeValidation,
	ProbeValidationItem,
	ProbeValidationSection,
} from "@aqven/shared";
import { TriangleAlert } from "lucide-react";
/**
 * R75: probe definition validation in the UI — the SAME checks the CLI
 * `aqven probe validate` runs (runtime/probe-validate.ts → API
 * ProbeDetail.validation). AttentionStrip pattern in the probe header
 * (counts from data, click → Definition); structured issue/warning cards in
 * the Definition tab (severity + code + reason + path, data-first; unknown
 * values render neutral, never dropped). A card click scrolls to the
 * relevant section; "golden" routes to the Review tab (screen callback).
 * Healthy probe → no validation field → nothing renders.
 */

/** Definition-tab anchor ids per section (the scroll targets). "golden"
 *  lives in the Review tab — the screen routes it, not an anchor. */
export const VALIDATION_SECTION_IDS: Record<
	Exclude<ProbeValidationSection, "golden">,
	string
> = {
	fields: "def-fields",
	identity: "def-identity",
	pipeline: "def-pipeline",
	checks: "def-checks",
	partition: "def-partition",
};

const SECTION_LABELS: Record<ProbeValidationSection, string> = {
	fields: "Item fields",
	identity: "Resolved identity",
	pipeline: "Pipeline",
	checks: "Contract checks",
	partition: "Partition",
	golden: "Review tab",
};

export type AnyDefinitionValidation = ProbeValidation | PipelineValidation;

type AnyValidationItem = {
	code: string;
	message: string;
	path?: string;
	stageId?: string;
	section?: ProbeValidationSection;
};

export function validationTotal(validation?: AnyDefinitionValidation): number {
	return (validation?.issues.length ?? 0) + (validation?.warnings.length ?? 0);
}

/** Header strip (AttentionStrip pattern): alert icon + counts, one click
 *  target → the Definition tab. Hidden for a healthy probe/pipeline. */
export function ValidationStrip({
	validation,
	onOpen,
	ctaLabel = "Review in Definition →",
}: {
	validation?: AnyDefinitionValidation;
	onOpen: () => void;
	ctaLabel?: string;
}) {
	if (!validation || validationTotal(validation) === 0) return null;
	const issues = validation.issues.length;
	const warnings = validation.warnings.length;
	return (
		<button
			type="button"
			onClick={onOpen}
			className="flex w-full flex-wrap items-center gap-x-4.5 gap-y-1.5 rounded-lg border border-border bg-card px-3.5 py-2.5 text-left text-[13px] transition-colors hover:border-warning/60"
		>
			<TriangleAlert
				aria-hidden
				className={cn("size-4", issues > 0 ? "text-error" : "text-warning")}
			/>
			{issues > 0 && (
				<span className="text-secondary-foreground">
					<span className="font-semibold text-error tabular-nums">
						{issues}
					</span>{" "}
					definition {issues === 1 ? "issue" : "issues"}
				</span>
			)}
			{warnings > 0 && (
				<span className="text-secondary-foreground">
					<span className="font-semibold text-warning tabular-nums">
						{warnings}
					</span>{" "}
					{warnings === 1 ? "warning" : "warnings"}
				</span>
			)}
			<span className="ml-auto font-medium text-accent underline-offset-3 hover:underline">
				{ctaLabel}
			</span>
		</button>
	);
}

/** One issue/warning as a structured card: severity badge + code badge +
 *  reason + machine path. Clickable ONLY when the section is known (a
 *  control that cannot navigate is not shipped — owner rule). */
function ValidationCard({
	item,
	severity,
	onNavigate,
}: {
	item: AnyValidationItem;
	severity: "issue" | "warning";
	onNavigate?: (item: ProbeValidationItem) => void;
}) {
	const sectionLabel = item.section ? SECTION_LABELS[item.section] : undefined;
	const locator = item.path ?? item.stageId;
	const body = (
		<>
			<span className="flex flex-wrap items-center gap-1.5">
				<Badge
					variant="outline"
					className={cn(
						"h-4 px-1.5 text-[10px]",
						TONE_BADGE_SOFT[severity === "issue" ? "error" : "warning"],
					)}
				>
					{severity}
				</Badge>
				{item.code && (
					<Badge
						variant="outline"
						className={cn(
							"h-4 px-1.5 font-mono text-[10px]",
							TONE_BADGE_SOFT.neutral,
						)}
					>
						{item.code}
					</Badge>
				)}
				{sectionLabel && (
					<span className="text-[11px] font-medium text-accent">
						→ {sectionLabel}
					</span>
				)}
			</span>
			<span className="mt-1 block text-xs text-foreground">{item.message}</span>
			{locator && (
				<span className="mt-0.5 block font-mono text-[11px] text-muted-foreground">
					{locator}
				</span>
			)}
		</>
	);
	if (!sectionLabel || !onNavigate) {
		return (
			<div className="rounded-lg border border-border bg-card px-4 py-3">
				{body}
			</div>
		);
	}
	return (
		<button
			type="button"
			onClick={() => onNavigate(item as ProbeValidationItem)}
			className="w-full rounded-lg border border-border bg-card px-4 py-3 text-left transition-colors hover:border-accent/60"
		>
			{body}
		</button>
	);
}

/** Definition-tab card list (issues first, then warnings). */
export function ValidationCards({
	validation,
	onNavigate,
}: {
	validation?: AnyDefinitionValidation;
	onNavigate?: (item: ProbeValidationItem) => void;
}) {
	if (!validation || validationTotal(validation) === 0) return null;
	return (
		<section id="def-validation" className="space-y-2 scroll-mt-20">
			<div className="text-[13px] font-semibold">
				Definition validation{" "}
				<span className="font-normal text-secondary-foreground">
					({validation.issues.length}{" "}
					{validation.issues.length === 1 ? "issue" : "issues"},{" "}
					{validation.warnings.length}{" "}
					{validation.warnings.length === 1 ? "warning" : "warnings"})
				</span>
			</div>
			{validation.issues.map((item, i) => (
				<ValidationCard
					key={`issue-${item.code}-${item.path ?? i}`}
					item={item}
					severity="issue"
					onNavigate={onNavigate}
				/>
			))}
			{validation.warnings.map((item, i) => (
				<ValidationCard
					key={`warning-${item.code}-${item.path ?? i}`}
					item={item}
					severity="warning"
					onNavigate={onNavigate}
				/>
			))}
		</section>
	);
}
