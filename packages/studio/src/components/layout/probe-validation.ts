import type { ProbeValidation, ProbeValidationItem, Tone } from "@aqven/shared";

export type ProbeValidationBadge = {
	kind: "unavailable" | "loading" | "error" | "clean" | "warnings" | "errors";
	label: string;
	tone: Tone;
	issues: number;
	warnings: number;
	detail: string | null;
};

type ValidationProbe = { id?: string; validation?: ProbeValidation };

/** Derive presentation ONLY from the loaded ProbeDetail.validation DTO.
 *  Absence of the optional field on a successfully loaded probe means clean;
 *  an absent selection, pending request and failed request stay distinct. */
export function deriveProbeValidation({
	probeSelected,
	probeId,
	loading = false,
	error = null,
	data = null,
}: {
	probeSelected: boolean;
	probeId?: string;
	loading?: boolean;
	error?: Error | null;
	data?: ValidationProbe | null;
}): ProbeValidationBadge {
	const currentData =
		data && (!probeId || !data.id || data.id === probeId) ? data : null;
	const base = { issues: 0, warnings: 0 };
	if (!probeSelected) {
		return {
			...base,
			kind: "unavailable",
			label: "Build —",
			tone: "neutral",
			detail: "Open a probe to inspect its definition validation.",
		};
	}
	if (!currentData && loading) {
		return {
			...base,
			kind: "loading",
			label: "Build…",
			tone: "info",
			detail: "Loading definition validation…",
		};
	}
	if (!currentData && error) {
		return {
			...base,
			kind: "error",
			label: "Build unavailable",
			tone: "error",
			detail: error.message,
		};
	}
	if (!currentData) {
		return {
			...base,
			kind: "unavailable",
			label: "Build —",
			tone: "neutral",
			detail: "No probe definition is loaded.",
		};
	}
	const issues = currentData.validation?.issues.length ?? 0;
	const warnings = currentData.validation?.warnings.length ?? 0;
	if (issues > 0) {
		return {
			kind: "errors",
			label: `Build ${issues} ${issues === 1 ? "error" : "errors"}`,
			tone: "error",
			issues,
			warnings,
			detail: null,
		};
	}
	if (warnings > 0) {
		return {
			kind: "warnings",
			label: `Build ${warnings} ${warnings === 1 ? "warning" : "warnings"}`,
			tone: "warning",
			issues,
			warnings,
			detail: null,
		};
	}
	return {
		kind: "clean",
		label: "Build clean",
		tone: "success",
		issues,
		warnings,
		detail: null,
	};
}

export type ProbeValidationEntry = {
	severity: "error" | "warning";
	item: ProbeValidationItem;
};

/** Errors first, then warnings; complete arrays, no display-layer truncation. */
export function probeValidationEntries(
	validation?: ProbeValidation,
): ProbeValidationEntry[] {
	return [
		...(validation?.issues ?? []).map((item) => ({
			severity: "error" as const,
			item,
		})),
		...(validation?.warnings ?? []).map((item) => ({
			severity: "warning" as const,
			item,
		})),
	];
}

/** Keep scenario/other real URL state while selecting the Definition tab. */
export function definitionReviewSearch(currentSearch: string): string {
	const params = new URLSearchParams(currentSearch);
	params.set("tab", "definition");
	return `?${params.toString()}`;
}

export function restoreFocusToTrigger(
	trigger: { focus: () => void } | null,
): void {
	trigger?.focus();
}
