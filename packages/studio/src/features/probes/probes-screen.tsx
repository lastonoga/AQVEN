import {
	FilterChips,
	LiveIndicator,
	PanelHeading,
	Toolbar,
} from "@/components/core";
import { ScreenSkeleton } from "@/components/layout/app-shell";
import { ProbeTable } from "@/features/shared/probe-table";
import { ScreenError } from "@/features/shared/screen";
import { useOverview } from "@/lib/api";
import { StudioApiError } from "@aqven/shared";
/**
 * Probes (/probes) — the probe catalog: attention filter chips (counts from
 * data) + the shared ProbeTable. Deep target of the Overview attention
 * links (?attention=regressions|stale|error).
 */
import { useSearchParams } from "react-router-dom";

const ATTENTION = ["regressions", "stale", "error"] as const;

export default function ProbesScreen() {
	const overview = useOverview();
	const [params, setParams] = useSearchParams();
	const raw = params.get("attention");
	const attention =
		raw && (ATTENTION as readonly string[]).includes(raw) ? raw : null;

	if (overview.loading) return <ScreenSkeleton />;
	if (overview.error)
		return <ScreenError error={overview.error} reload={overview.reload} />;
	const data = overview.data;
	if (!data)
		return (
			<ScreenError error={new StudioApiError(503, "Probes data unavailable")} />
		);

	return (
		<div className="space-y-[var(--sp-5)]">
			<LiveIndicator state={overview} variant="notice" />
			<PanelHeading
				title="Probes"
				subtitle="which probes exist, their latest quality and what needs attention"
				actions={<LiveIndicator state={overview} />}
			/>
			<Toolbar>
				<FilterChips
					groups={[
						{
							id: "attention",
							label: "Attention",
							single: true,
							items: [
								{
									id: "regressions",
									label: "Regressions",
									count: data.attention.regressions,
								},
								{
									id: "stale",
									label: "Stale reports",
									count: data.attention.staleReports,
								},
								{
									id: "error",
									label: "Errors",
									count: data.attention.errorProbes,
								},
							],
						},
					]}
					value={{ attention: attention ? [attention] : [] }}
					onChange={(next) => {
						const sel = next.attention?.[0];
						setParams(sel ? { attention: sel } : {}, { replace: true });
					}}
				/>
			</Toolbar>
			<ProbeTable probes={data.probes} attention={attention} />
		</div>
	);
}
