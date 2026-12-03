import { TONE_BADGE_SOFT, TONE_TEXT } from "@/components/core/tone-classes";
import { Button } from "@/components/ui/button";
import { useApiMode, useProbe } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { ProbeValidationItem } from "@aqven/shared";
import {
	ArrowRight,
	Check,
	ChevronDown,
	CircleHelp,
	CircleX,
	LoaderCircle,
	RefreshCw,
	TriangleAlert,
} from "lucide-react";
import { Popover } from "radix-ui";
import { useRef, useState } from "react";
import { useLocation, useMatch, useNavigate } from "react-router-dom";
import {
	definitionReviewSearch,
	deriveProbeValidation,
	probeValidationEntries,
	restoreFocusToTrigger,
} from "./probe-validation";

function Diagnostic({
	item,
	severity,
}: { item: ProbeValidationItem; severity: "error" | "warning" }) {
	return (
		<li className="rounded-md border border-border bg-card px-3 py-2">
			<div className="flex flex-wrap items-center gap-1.5">
				<span
					className={cn(
						"rounded border px-1.5 py-0.5 text-[10px] font-medium",
						TONE_BADGE_SOFT[severity],
					)}
				>
					{severity}
				</span>
				{item.code && (
					<span className="rounded border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-secondary-foreground">
						{item.code}
					</span>
				)}
				{item.section && (
					<span className="rounded border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-secondary-foreground">
						{item.section}
					</span>
				)}
			</div>
			<p className="mt-1.5 text-xs leading-relaxed text-foreground">
				{item.message}
			</p>
			{item.path && (
				<p className="mt-1 break-words font-mono text-[11px] text-muted-foreground">
					{item.path}
				</p>
			)}
		</li>
	);
}

/** Current probe's REAL definition validation, combined with the shell's API
 *  badge by AppShell. Radix Popover supplies trigger toggle, outside/Escape
 *  dismissal, portal positioning and keyboard focus management. */
export function ProbeValidationDropdown() {
	const match = useMatch("/probes/:id");
	const probeId = match?.params.id ?? "";
	const probe = useProbe(probeId);
	const mode = useApiMode();
	const location = useLocation();
	const navigate = useNavigate();
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	/* LivePoller deliberately keeps the previous DTO during route refetches.
	 * Never label a new route with the previous probe's validation. */
	const currentData = probe.data?.id === probeId ? probe.data : null;
	const model = deriveProbeValidation({
		probeSelected: Boolean(probeId),
		probeId,
		loading: probe.loading,
		error: probe.error,
		data: currentData,
	});
	const entries = probeValidationEntries(currentData?.validation);
	const StatusIcon =
		model.kind === "clean"
			? Check
			: model.kind === "loading"
				? LoaderCircle
				: model.kind === "error" || model.kind === "errors"
					? CircleX
					: model.kind === "warnings"
						? TriangleAlert
						: CircleHelp;
	const review = () => {
		if (!probeId) return;
		navigate({
			pathname: `/probes/${encodeURIComponent(probeId)}`,
			search: definitionReviewSearch(location.search),
		});
	};

	return (
		<Popover.Root open={open} onOpenChange={setOpen}>
			<Popover.Trigger asChild>
				<button
					ref={triggerRef}
					type="button"
					aria-label={`Build and reload validation: ${model.label}`}
					aria-busy={probe.loading || probe.refreshing}
					className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-[11px] whitespace-nowrap outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
				>
					<StatusIcon
						aria-hidden
						className={cn(
							"size-3 flex-none",
							TONE_TEXT[model.tone],
							model.kind === "loading" && "animate-spin",
						)}
					/>
					<span className={TONE_TEXT[model.tone]}>{model.label}</span>
					<ChevronDown
						aria-hidden
						className={cn(
							"size-3 text-muted-foreground transition-transform",
							open && "rotate-180",
						)}
					/>
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					align="end"
					sideOffset={7}
					collisionPadding={12}
					onCloseAutoFocus={(event) => {
						event.preventDefault();
						restoreFocusToTrigger(triggerRef.current);
					}}
					className="z-50 max-h-[70vh] w-[calc(100vw-2rem)] max-w-sm overflow-y-auto rounded-lg border border-input bg-popover p-3 text-popover-foreground shadow-xl outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
				>
					<div className="flex items-start justify-between gap-3">
						<div>
							<Popover.Title className="text-[13px] font-semibold">
								Build / reload validation
							</Popover.Title>
							<Popover.Description className="mt-0.5 text-[11px] leading-relaxed text-secondary-foreground">
								{probeId
									? `Loaded definition: ${probeId}`
									: "No probe selected"}
							</Popover.Description>
						</div>
						{(probe.refreshing || probe.loading) && (
							<LoaderCircle
								aria-label="Refreshing validation"
								className="size-3.5 flex-none animate-spin text-info"
							/>
						)}
					</div>

					<div className="mt-3" aria-live="polite">
						{model.kind === "unavailable" || model.kind === "loading" ? (
							<div className="rounded-md border border-dashed border-input px-3 py-2.5 text-xs text-secondary-foreground">
								{model.detail}
							</div>
						) : model.kind === "error" ? (
							<div className="rounded-md border border-error/40 bg-error/8 px-3 py-2.5 text-xs text-error">
								Validation could not be loaded: {model.detail}
							</div>
						) : entries.length === 0 ? (
							<div
								aria-disabled="true"
								className="rounded-md border border-dashed border-success/30 bg-success/5 px-3 py-2.5 text-xs text-secondary-foreground"
							>
								<span className="font-medium text-success">Clean</span>
								<p className="mt-1">
									The loaded definition has no validation errors or warnings.
								</p>
							</div>
						) : (
							<>
								<p className="mb-2 text-[11px] text-secondary-foreground">
									{model.issues} {model.issues === 1 ? "error" : "errors"} ·{" "}
									{model.warnings}{" "}
									{model.warnings === 1 ? "warning" : "warnings"}
								</p>
								<ul className="m-0 list-none space-y-2 p-0">
									{entries.map((entry, index) => (
										<Diagnostic
											key={`${entry.severity}-${entry.item.code}-${entry.item.path ?? index}-${index}`}
											item={entry.item}
											severity={entry.severity}
										/>
									))}
								</ul>
							</>
						)}
					</div>

					{probe.refreshError && currentData && (
						<p className="mt-2 rounded-md border border-warning/40 bg-warning/7 px-2.5 py-2 text-[11px] text-warning">
							Refresh failed: {probe.refreshError.message}. Showing the last
							loaded result.
						</p>
					)}
					<p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">
						{mode === "mocks"
							? "Fixture data; no runtime validation result is implied."
							: "Vite HMR updates Studio modules; this status comes from the loaded probe DTO."}
					</p>

					<div className="mt-3 flex flex-wrap justify-end gap-2">
						{probeId && currentData && (
							<Popover.Close asChild>
								<Button size="xs" variant="outline" onClick={review}>
									Review in Definition <ArrowRight aria-hidden />
								</Button>
							</Popover.Close>
						)}
						{probeId && (
							<Popover.Close asChild>
								<Button size="xs" variant="outline" onClick={probe.reload}>
									<RefreshCw aria-hidden />
									{model.kind === "error" ? "Retry" : "Check again"}
								</Button>
							</Popover.Close>
						)}
					</div>
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
