import { COMPARE_PATH } from "@/components/landing/compare-path";
import { ROADMAP_PATH } from "@/components/landing/roadmap-path";
import { USE_CASES_PATH } from "@/components/landing/situations";
import { TOP_NAV_LINKS } from "@/lib/nav-links.mjs";

export const REPO = "https://github.com/lastonoga/AQVEN";
export const DOCS = "/start/";
export const QUICKSTART = "/start/quickstart/";

export const LOGO = { url: "/", title: "aqven" };

export const MENU = TOP_NAV_LINKS.map((item) => ({
	title: item.label,
	url: item.link,
}));

export const AUTH = {
	login: { title: "GitHub", url: REPO },
	signup: { title: "Get started", url: QUICKSTART },
};

export const FOOTER_LOGO = {
	url: "/",
	src: "/favicon.svg",
	alt: "AQVEN",
	title: "AQVEN",
};

export const FOOTER_DESCRIPTION =
	"TypeScript toolkit and local Studio built on VoltAgent for making AI workflows reliable before they hit production.";

export const FOOTER_SECTIONS = [
	{
		title: "Product",
		links: [
			{ name: "Overview", href: DOCS },
			{ name: "Use cases", href: USE_CASES_PATH },
			{ name: "Compare", href: COMPARE_PATH },
			{ name: "Roadmap", href: ROADMAP_PATH },
			{ name: "Quickstart", href: QUICKSTART },
		],
	},
	{
		title: "Build",
		links: [
			{ name: "Core building blocks", href: "/core/" },
			{ name: "LLM failure modes", href: "/core/llm-failure-modes/" },
			{ name: "Workflow patterns", href: "/workflows/" },
			{ name: "Assemble pipelines", href: "/workflows/assembling-pipelines/" },
		],
	},
	{
		title: "Verify & Inspect",
		links: [
			{ name: "Checks & metrics", href: "/evaluate/" },
			{ name: "Stability testing", href: "/evaluate/stability/" },
			{ name: "Studio UI", href: "/tooling/" },
			{ name: "CLI & MCP for agents", href: "/tooling/coding-agents/" },
		],
	},
];

export const FOOTER_COPYRIGHT = "AQVEN. Built on VoltAgent.";

export const FOOTER_LEGAL = [{ name: "GitHub", href: REPO }];
