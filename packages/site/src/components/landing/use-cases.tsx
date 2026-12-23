import {
	FEATURES_PATH,
	FEATURE_PATHS,
	QUICKSTART,
} from "@/components/landing/site-nav";
import { SITUATIONS, type SituationId } from "@/components/landing/situations";
import {
	CatalogCase98Mockup,
	InvoiceTableCheckVisual,
	MegaPromptSplitVisual,
	PhotoPdfFallbackVisual,
} from "@/components/landing/visuals";
import { Timeline3, type Timeline3Item } from "@/components/timeline3";
import {
	ArrowDownRight,
	Database,
	Scissors,
	Table2,
	Video,
} from "lucide-react";
import type { ReactNode } from "react";

const WORKLOAD_SUBTITLES: Readonly<Record<SituationId, string>> = {
	catalogs: "Agent-driven 60% → 98% stability across 100+ messy sources",
	"multimodal-archives":
		"Video, audio, photos, and PDFs with backup models and media staging",
	"tables-and-invoices":
		"100% row completeness and 10-run table header stability",
	"split-mega-prompts":
		"Turn one costly frontier prompt into fast steps at 50–70% lower spend",
};

const WORKLOAD_ICONS: Readonly<Record<SituationId, ReactNode>> = {
	catalogs: <Database className="size-4" aria-hidden="true" />,
	"multimodal-archives": <Video className="size-4" aria-hidden="true" />,
	"tables-and-invoices": <Table2 className="size-4" aria-hidden="true" />,
	"split-mega-prompts": <Scissors className="size-4" aria-hidden="true" />,
};

const CasesHeroList = () => (
	<div className="w-full overflow-hidden rounded-2xl border border-border bg-card shadow-2xs">
		<div className="flex items-center justify-between border-b border-border bg-muted/40 px-5 py-3 font-mono text-xs text-muted-foreground">
			<span>4 Production Workloads</span>
			<span>Jump to workload</span>
		</div>
		<ol className="divide-y divide-border">
			{SITUATIONS.map((item) => (
				<li key={item.id}>
					<a
						href={`#${item.id}`}
						className="group flex items-center justify-between gap-4 px-5 py-3.5 text-sm transition-colors hover:bg-muted/60"
					>
						<span className="flex items-start gap-3">
							<span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background-subtle text-brand">
								{WORKLOAD_ICONS[item.id]}
							</span>
							<span className="space-y-0.5 text-left">
								<span className="block font-medium text-foreground transition-colors group-hover:text-brand">
									<span className="mr-2 font-mono text-xs text-muted-foreground">
										{item.num}
									</span>
									{item.indexLabel}
								</span>
								<span className="block text-xs text-muted-foreground">
									{WORKLOAD_SUBTITLES[item.id]}
								</span>
							</span>
						</span>
						<ArrowDownRight
							className="size-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:translate-y-0.5 group-hover:text-brand"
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
		media: <CatalogCase98Mockup />,
		featureUrl: FEATURE_PATHS.agentWorkflow,
	},
	"multimodal-archives": {
		media: <PhotoPdfFallbackVisual />,
		featureUrl: FEATURE_PATHS.visualStudio,
	},
	"tables-and-invoices": {
		media: <InvoiceTableCheckVisual />,
		featureUrl: FEATURE_PATHS.stepTesting,
	},
	"split-mega-prompts": {
		media: <MegaPromptSplitVisual />,
		featureUrl: FEATURE_PATHS.batchProcessing,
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
		heading="Four real workloads where tested steps beat one giant prompt."
		description="Every pattern below works across any LLM provider and scales via 50%-off provider Batch APIs."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Explore Features", url: FEATURES_PATH },
		}}
		items={CASE_ITEMS}
	/>
);
