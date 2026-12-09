import { ToneAlert } from "@/components/core";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { useAcceptSmoke } from "@/lib/api";
import { fmtDateTime } from "@/lib/format";
import type { AcceptanceRecordView, RunConfigOptions } from "@aqven/shared";
/**
 * Config form primitives (§1.5 CfgRow/CfgSelect/CfgCheck) + the two launch
 * gates as DATA alerts: smoke gate (full requires a done smoke of the same
 * probe_hash) and owner acceptance gate (Launch disabled until the owner
 * personally accepts the latest smoke — project rule 2026-11-22).
 * The mock NEVER launches runs.
 */
import { useState } from "react";
import type * as React from "react";

export function CfgRow({
	label,
	required,
	hint,
	children,
}: {
	label: string;
	required?: boolean;
	hint?: React.ReactNode;
	children: React.ReactNode;
}) {
	return (
		<div className="grid grid-cols-[130px_1fr] items-start gap-x-4 gap-y-1">
			<Label className="pt-2 text-xs font-medium text-secondary-foreground">
				{label}
				{required && <span className="ml-0.5 text-error">*</span>}
			</Label>
			<div className="min-w-0 space-y-1">
				{children}
				{hint && (
					<p className="text-[11px] leading-normal text-muted-foreground">
						{hint}
					</p>
				)}
			</div>
		</div>
	);
}

export function CfgSelect({
	value,
	onChange,
	options,
	ariaLabel,
}: {
	value: string;
	onChange: (v: string) => void;
	options: { value: string; label: string }[];
	ariaLabel: string;
}) {
	return (
		<Select value={value} onValueChange={onChange}>
			<SelectTrigger
				aria-label={ariaLabel}
				className="h-8 w-full bg-muted text-xs"
			>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{options.map((o) => (
					<SelectItem key={o.value} value={o.value} className="text-xs">
						{o.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

export function CfgCheck({
	checked,
	onChange,
	label,
	id,
}: {
	checked: boolean;
	onChange: (v: boolean) => void;
	label: string;
	id: string;
}) {
	return (
		<span className="inline-flex items-center gap-2">
			<Checkbox
				id={id}
				checked={checked}
				onCheckedChange={(v) => onChange(v === true)}
			/>
			<Label htmlFor={id} className="text-xs font-normal">
				{label}
			</Label>
		</span>
	);
}

export function CfgInput(props: React.ComponentProps<typeof Input>) {
	return <Input {...props} className="h-8 bg-muted text-xs" />;
}

export const RETRY_OPTIONS = [
	{ value: "standard", label: "standard" },
	{ value: "aggressive", label: "aggressive" },
	{ value: "none", label: "none" },
];

/**
 * Cursor-safe drawer hydration guard: hydrates form state AT MOST ONCE per
 * `(sessionKey, open)` transition so live background polling never clobbers
 * half-typed inputs while a configuration drawer is open.
 */
export function shouldHydrateDrawerSession(
	prevHydratedKey: string | null,
	sessionKey: string,
	open: boolean,
	dataReady: boolean,
): { hydrate: boolean; nextHydratedKey: string | null } {
	if (!open) {
		return { hydrate: false, nextHydratedKey: null };
	}
	if (!dataReady) {
		return { hydrate: false, nextHydratedKey: prevHydratedKey };
	}
	if (prevHydratedKey === sessionKey) {
		return { hydrate: false, nextHydratedKey: prevHydratedKey };
	}
	return { hydrate: true, nextHydratedKey: sessionKey };
}

export function SmokeGateAlert({
	gate,
	kind,
}: { gate: RunConfigOptions["smokeGate"]; kind: string }) {
	if (kind !== "full") return null;
	return gate.satisfied ? (
		<ToneAlert tone="warning" title="Smoke gate">
			A full run requires a <b>done smoke</b> with the same probe_hash. Latest
			smoke: {gate.latestSmoke?.status},{" "}
			{gate.latestSmoke ? fmtDateTime(gate.latestSmoke.at) : "—"} — gate
			satisfied. --force bypasses the gate and is recorded in the run.
		</ToneAlert>
	) : (
		<ToneAlert tone="error" title="Smoke gate not satisfied">
			No done smoke of the current probe_hash. Run a smoke first — full launch
			stays blocked (--force is recorded and requires owner approval).
		</ToneAlert>
	);
}

export function AcceptanceGateAlert({
	accepted,
	what,
	record,
	probeId,
	datasetRef,
}: {
	accepted: boolean;
	what: string;
	/** §8.5: the acceptance ENTITY (reviewer/acceptedAt/rationale/smokeRunId). */
	record?: AcceptanceRecordView | null;
	/** When set, the owner can record acceptance here (POST write path). */
	probeId?: string;
	datasetRef?: string;
}) {
	if (accepted) {
		return (
			<ToneAlert tone="success" title="Owner acceptance gate">
				Per project rule, {what} launches only after the owner explicitly
				accepts the latest smoke. Acceptance: <b>accepted</b>.
				{record && (
					<span className="mt-2 grid grid-cols-[110px_1fr] gap-x-3 gap-y-1 text-xs">
						<span className="text-muted-foreground">Reviewer</span>
						<span className="font-medium text-foreground">
							{record.reviewer}
						</span>
						<span className="text-muted-foreground">Accepted at</span>
						<span className="text-foreground">
							{fmtDateTime(record.acceptedAt)}
						</span>
						<span className="text-muted-foreground">Smoke run</span>
						<span className="font-mono text-[11px] text-foreground">
							{record.smokeRunId}
						</span>
						<span className="text-muted-foreground">Rationale</span>
						<span className="text-foreground">{record.rationale}</span>
					</span>
				)}
			</ToneAlert>
		);
	}
	return (
		<ToneAlert tone="info" title="Owner acceptance gate">
			Per project rule, {what} launches only after the owner explicitly accepts
			the latest smoke. Acceptance: <b>pending</b> — Launch is disabled until
			accepted (a green smoke is not an approval).
			{probeId && datasetRef && (
				<AcceptSmokeForm probeId={probeId} datasetRef={datasetRef} />
			)}
		</ToneAlert>
	);
}

/** Owner acceptance write path (§8.5, Phase C): reviewer + rationale are
 *  required; POST records the entity, then every gate refetches (no reload).
 *  This is the OWNER's decision — the form records it, never auto-accepts. */
function AcceptSmokeForm({
	probeId,
	datasetRef,
}: {
	probeId: string;
	datasetRef: string;
}) {
	const [open, setOpen] = useState(false);
	const [reviewer, setReviewer] = useState("");
	const [rationale, setRationale] = useState("");
	const { pending, error, accept } = useAcceptSmoke();
	const valid = reviewer.trim().length > 0 && rationale.trim().length > 0;
	if (!open) {
		return (
			<Button
				size="xs"
				variant="outline"
				className="mt-2"
				onClick={() => setOpen(true)}
			>
				Accept latest smoke…
			</Button>
		);
	}
	return (
		<span className="mt-2 block space-y-2 rounded-md border border-border bg-card p-3">
			<span className="block text-xs font-semibold text-foreground">
				Record owner acceptance
			</span>
			<span className="block space-y-1">
				<Label htmlFor="accept-reviewer" className="text-xs">
					Reviewer
				</Label>
				<Input
					id="accept-reviewer"
					value={reviewer}
					onChange={(e) => setReviewer(e.target.value)}
					placeholder="owner name"
					className="h-8 bg-muted text-xs"
				/>
			</span>
			<span className="block space-y-1">
				<Label htmlFor="accept-rationale" className="text-xs">
					Rationale
				</Label>
				<Input
					id="accept-rationale"
					value={rationale}
					onChange={(e) => setRationale(e.target.value)}
					placeholder="why this smoke is accepted"
					className="h-8 bg-muted text-xs"
				/>
			</span>
			{error && (
				<span className="block text-xs text-error">{error.message}</span>
			)}
			<span className="flex items-center gap-2">
				<Button
					size="xs"
					disabled={!valid || pending}
					onClick={() => {
						void accept(probeId, {
							dataset: datasetRef,
							reviewer: reviewer.trim(),
							rationale: rationale.trim(),
						}).then((ok) => {
							if (ok) setOpen(false);
						});
					}}
				>
					{pending ? "Recording…" : "Record acceptance"}
				</Button>
				<Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
					Cancel
				</Button>
			</span>
		</span>
	);
}
