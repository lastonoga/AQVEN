import {
	FEATURES_PATH,
	FEATURE_PATHS,
	QUICKSTART,
} from "@/components/landing/site-nav";
import { SITUATIONS, type SituationId } from "@/components/landing/situations";
import {
	BatchWaveSavingsVisual,
	InvoiceTableCheckVisual,
	MegaPromptSplitVisual,
	PhotoPdfFallbackVisual,
} from "@/components/landing/visuals";
import { Timeline3, type Timeline3Item } from "@/components/timeline3";
import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";

const WORKLOAD_SUBTITLES: Readonly<Record<SituationId, string>> = {
	catalogs: "Extract, deduplicate, and run overnight batches at half price",
	"photos-and-pdfs":
		"Automatic backup vision models and human review on blurry files",
	"tables-and-invoices":
		"Strict row completeness and 10-run table header checks",
	"split-mega-prompts":
		"Turn one slow 4,000-word prompt into three fast TypeScript steps",
};

const CasesHeroList = () => (
	<div className="w-full overflow-hidden rounded-xl border border-border bg-card shadow-2xs">
		<div className="flex items-center justify-between border-b border-border bg-muted/40 px-5 py-3 font-mono text-xs text-muted-foreground">
			<span>4 Real-World Workloads</span>
			<span>Jump to pattern</span>
		</div>
		<ol className="divide-y divide-border">
			{SITUATIONS.map((item) => (
				<li key={item.id}>
					<a
						href={`#${item.id}`}
						className="group flex items-center justify-between gap-4 px-5 py-3.5 text-sm transition-colors hover:bg-muted/60"
					>
						<span className="flex items-start gap-3.5">
							<span className="mt-0.5 font-mono text-xs font-medium text-brand">
								{item.num}
							</span>
							<span className="space-y-0.5 text-left">
								<span className="block font-medium text-foreground transition-colors group-hover:text-brand">
									{item.indexLabel}
								</span>
								<span className="block text-xs text-muted-foreground">
									{WORKLOAD_SUBTITLES[item.id]}
								</span>
							</span>
						</span>
						<ArrowRight
							className="size-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-brand"
							aria-hidden="true"
						/>
					</a>
				</li>
			))}
		</ol>
	</div>
);

export const useCasesIndexVisual = <CasesHeroList />;

const WORKLOAD_MEDIA: Readonly<
	Record<
		SituationId,
		{ readonly media: ReactNode; readonly featureUrl: string }
	>
> = {
	catalogs: {
		media: <BatchWaveSavingsVisual />,
		featureUrl: FEATURE_PATHS.batchProcessing,
	},
	"photos-and-pdfs": {
		media: <PhotoPdfFallbackVisual />,
		featureUrl: FEATURE_PATHS.visualStudio,
	},
	"tables-and-invoices": {
		media: <InvoiceTableCheckVisual />,
		featureUrl: FEATURE_PATHS.stepTesting,
	},
	"split-mega-prompts": {
		media: <MegaPromptSplitVisual />,
		featureUrl: FEATURE_PATHS.agentWorkflow,
	},
};

const CASE_ITEMS: readonly Timeline3Item[] = SITUATIONS.map((situation) => ({
	id: situation.id,
	eyebrow: situation.eyebrow,
	title: situation.title,
	description: situation.summary,
	points: situation.points,
	link: {
		text: situation.doc.label,
		url: WORKLOAD_MEDIA[situation.id].featureUrl,
	},
	media: WORKLOAD_MEDIA[situation.id].media,
}));

export const SituationSections = () => (
	<Timeline3
		className="bg-background-subtle"
		heading="How teams structure four real-world data workloads"
		description="Each pattern splits messy inputs into small TypeScript steps with automated checks, local browser inspection, and half-price batch execution when volume grows."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Explore Features", url: FEATURES_PATH },
		}}
		items={CASE_ITEMS}
	/>
);
