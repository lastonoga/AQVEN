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
				title: "Work With Your Coding Agent",
				description:
					"Let Claude Code, Cursor, or Codex test and refine one small AI step at a time.",
				iconName: "bot",
				url: FEATURE_PATHS.agentWorkflow,
			},
			{
				title: "Test Small Steps First",
				description:
					"Catch skipped rows, made-up IDs, and flipping answers on 3 examples before running thousands.",
				iconName: "check-square",
				url: FEATURE_PATHS.stepTesting,
			},
			{
				title: "Inspect Visually in Your Browser",
				description:
					"Review prompts, diffs, images, PDFs, and cent-level costs on localhost instead of reading raw JSON.",
				iconName: "monitor",
				url: FEATURE_PATHS.visualStudio,
			},
			{
				title: "Connect Steps Into Production",
				description:
					"Snap tested steps into one workflow with human review on edge cases and checkpoint restarts.",
				iconName: "workflow",
				url: FEATURE_PATHS.productionWorkflows,
			},
			{
				title: "Cut Batch API Costs in Half",
				description:
					"Process large volumes in the background for up to 50% less through official provider Batch APIs.",
				iconName: "coins",
				url: FEATURE_PATHS.batchProcessing,
			},
			{
				title: "See all features",
				description:
					"Full overview of the 5-step workflow from first test to production scale.",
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
	"Open-source TypeScript toolkit and local browser UI for building, testing, and running multi-step AI workflows alongside your coding agent.";

export const FOOTER_SECTIONS = [
	{
		title: "Features",
		links: [
			{ name: "Features Overview", href: FEATURES_PATH },
			{
				name: "Work With Your Coding Agent",
				href: FEATURE_PATHS.agentWorkflow,
			},
			{ name: "Test Small Steps First", href: FEATURE_PATHS.stepTesting },
			{
				name: "Inspect Visually in Browser",
				href: FEATURE_PATHS.visualStudio,
			},
			{
				name: "Connect Steps Into Production",
				href: FEATURE_PATHS.productionWorkflows,
			},
			{ name: "Cut Batch Costs in Half", href: FEATURE_PATHS.batchProcessing },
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
			{ name: "Core Guides", href: "/core/" },
			{
				name: "Assembling Workflows",
				href: "/workflows/assembling-pipelines/",
			},
			{ name: "Batch Processing Guide", href: "/workflows/batch-inference/" },
			{ name: "CLI & MCP Reference", href: "/reference/" },
		],
	},
	{
		title: "Open Source",
		links: [
			{ name: "GitHub Repository", href: REPO },
			{ name: "Apache-2.0 License", href: LICENSE_URL },
			{ name: "AI-Readable Docs (llms.txt)", href: LLMS_TXT },
		],
	},
];

export const FOOTER_COPYRIGHT =
	"AQVEN. Open-source under Apache-2.0. Built on VoltAgent and Vercel AI SDK.";

export const FOOTER_LEGAL = [
	{ name: "GitHub", href: REPO },
	{ name: "Apache-2.0", href: LICENSE_URL },
];
