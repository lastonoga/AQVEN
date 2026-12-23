import { COMPARE_PATH } from "@/components/landing/compare-path";
import { ROADMAP_PATH } from "@/components/landing/roadmap-path";
import { USE_CASES_PATH } from "@/components/landing/situations";
import type { MenuItem } from "@/components/navbar1";

export const REPO = "https://github.com/lastonoga/AQVEN";
export const LICENSE_URL = `${REPO}/blob/main/LICENSE`;
export const DOCS = "/start/";
export const QUICKSTART = "/start/quickstart/";
export const LLMS_TXT = "/llms.txt";

export const FEATURES_PATH = "/features/";
export const FEATURE_PATHS = {
	agentWorkflow: "/features/agent-workflow/",
	stepTesting: "/features/step-testing/",
	visualStudio: "/features/visual-studio/",
	productionWorkflows: "/features/production-workflows/",
	batchProcessing: "/features/batch-processing/",
} as const;

export const LOGO = {
	url: "/",
	src: "/favicon.svg",
	alt: "AQVEN",
	title: "aqven",
};

export const MENU: MenuItem[] = [
	{
		title: "Features",
		url: FEATURES_PATH,
		items: [
			{
				title: "AI Agent Workflow",
				description:
					"Delegate 85% of step tuning to any coding agent under anti-cheat metrics.",
				iconName: "bot",
				url: FEATURE_PATHS.agentWorkflow,
			},
			{
				title: "Step Testing & Stability",
				description:
					"Catch dropped rows and flipping answers on 3 items, and re-score saved runs for $0.00.",
				iconName: "check-square",
				url: FEATURE_PATHS.stepTesting,
			},
			{
				title: "Local Visual Studio",
				description:
					"Preview any media file, diff runs, check Batch ROI, and export ZIPs on localhost.",
				iconName: "monitor",
				url: FEATURE_PATHS.visualStudio,
			},
			{
				title: "Self-Healing Orchestrator",
				description:
					"Recover crashed workers from saved checkpoints without paying twice for earlier stages.",
				iconName: "heart-pulse",
				url: FEATURE_PATHS.productionWorkflows,
			},
			{
				title: "Automatic Batch API",
				description:
					"Cut inference spend by 50–70% across official 24-hour provider Batch APIs.",
				iconName: "coins",
				url: FEATURE_PATHS.batchProcessing,
			},
			{
				title: "All 5 Features",
				description:
					"See how all five engines connect inside one TypeScript repository.",
				iconName: "layers",
				url: FEATURES_PATH,
			},
		],
	},
	{ title: "Use Cases", url: USE_CASES_PATH },
	{ title: "Compare", url: COMPARE_PATH },
	{ title: "Docs", url: DOCS },
];

export const AUTH = {
	login: { title: "GitHub", url: REPO },
	signup: { title: "Start in 2 Minutes", url: QUICKSTART },
};

export const FOOTER_LOGO = {
	url: "/",
	src: "/favicon.svg",
	alt: "AQVEN",
	title: "AQVEN",
};

export const FOOTER_DESCRIPTION =
	"TypeScript workflow harness, self-healing local orchestrator, and Visual Studio for building 98%-stable AI pipelines with your coding agent at 50–70% lower inference cost.";

export const FOOTER_SECTIONS = [
	{
		title: "Features",
		links: [
			{ name: "Features Overview", href: FEATURES_PATH },
			{
				name: "AI Agent Workflow",
				href: FEATURE_PATHS.agentWorkflow,
			},
			{ name: "Step Testing & Stability", href: FEATURE_PATHS.stepTesting },
			{
				name: "Local Visual Studio",
				href: FEATURE_PATHS.visualStudio,
			},
			{
				name: "Self-Healing Orchestrator",
				href: FEATURE_PATHS.productionWorkflows,
			},
			{ name: "Automatic Batch API", href: FEATURE_PATHS.batchProcessing },
		],
	},
	{
		title: "Solutions",
		links: [
			{ name: "Use Cases", href: USE_CASES_PATH },
			{ name: "Compare Tools", href: COMPARE_PATH },
			{ name: "Roadmap", href: ROADMAP_PATH },
		],
	},
	{
		title: "Documentation",
		links: [
			{ name: "2-Minute Quickstart", href: QUICKSTART },
			{ name: "Coding Agents Guide", href: "/tooling/coding-agents/" },
			{
				name: "Assembling Pipelines",
				href: "/workflows/assembling-pipelines/",
			},
			{ name: "Batch Processing Guide", href: "/workflows/batch-inference/" },
			{ name: "CLI & MCP Reference", href: "/reference/" },
		],
	},
	{
		title: "Project",
		links: [
			{ name: "GitHub Repository", href: REPO },
			{ name: "AQVEN License 1.0.0", href: LICENSE_URL },
			{ name: "AI-Readable Docs (llms.txt)", href: LLMS_TXT },
		],
	},
];

export const FOOTER_COPYRIGHT =
	"AQVEN. Source-available under AQVEN License 1.0.0. Built on VoltAgent and Vercel AI SDK.";

export const FOOTER_LEGAL = [
	{ name: "GitHub", href: REPO },
	{ name: "AQVEN License 1.0.0", href: LICENSE_URL },
];
