import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { unified } from "@astrojs/markdown-remark";
import react from "@astrojs/react";
import sitemap from "@astrojs/sitemap";
import starlight from "@astrojs/starlight";
import tailwindcss from "@tailwindcss/vite";
import mermaid from "astro-mermaid";
import { defineConfig } from "astro/config";
import lucode from "lucode-starlight";
import { replaceDocsTokens } from "./docs.tokens.mjs";
import { TOP_NAV_LINKS } from "./src/lib/nav-links.mjs";

const SITE = "https://aqvenstudio.com";
const SITE_DESCRIPTION =
	"TypeScript workflow harness, self-healing local orchestrator, and Visual Studio for building 98%-stable AI pipelines with your coding agent at 50–70% lower inference cost.";
const SOCIAL_CARD = Object.freeze({
	url: `${SITE}/og.png`,
	width: "1200",
	height: "630",
	alt: "AQVEN local browser UI showing a verified multi-step AI workflow, diffs, and token costs",
});

const SITE_ROOT = fileURLToPath(new URL(".", import.meta.url));
const DOCS_ROOT = "src/content/docs";
const DOCS_SOURCE_SUFFIXES = Object.freeze([
	".md",
	".mdx",
	"/index.md",
	"/index.mdx",
]);

const PAGE_SOURCES = Object.freeze({
	"/": [
		"src/pages/index.astro",
		"src/components/landing",
		"src/components/hero206.tsx",
		"src/components/case-studies2.tsx",
		"src/components/feature15.tsx",
		"src/components/faq3.tsx",
		"src/components/cta13.tsx",
	],
	"/features/": [
		"src/pages/features/index.astro",
		"src/components/landing/features-data.tsx",
		"src/components/feature16.tsx",
	],
	"/features/agent-workflow/": [
		"src/pages/features/agent-workflow.astro",
		"src/components/landing/features-data.tsx",
		"src/components/feature16.tsx",
	],
	"/features/step-testing/": [
		"src/pages/features/step-testing.astro",
		"src/components/landing/features-data.tsx",
	],
	"/features/visual-studio/": [
		"src/pages/features/visual-studio.astro",
		"src/components/feature15.tsx",
		"src/components/landing/features-data.tsx",
	],
	"/features/production-workflows/": [
		"src/pages/features/production-workflows.astro",
		"src/components/stats8.tsx",
		"src/components/feature15.tsx",
		"src/components/landing/features-data.tsx",
	],
	"/features/batch-processing/": [
		"src/pages/features/batch-processing.astro",
		"src/components/stats8.tsx",
		"src/components/feature15.tsx",
		"src/components/landing/features-data.tsx",
	],
	"/use-cases/": [
		"src/pages/use-cases.astro",
		"src/components/landing/use-cases.tsx",
		"src/components/landing/situations.ts",
	],
	"/compare/": [
		"src/pages/compare.astro",
		"src/components/landing/compare.tsx",
		"src/components/landing/compare-matrix.tsx",
	],
	"/roadmap/": [
		"src/pages/roadmap.astro",
		"src/components/landing/roadmap.tsx",
	],
});

const docsSources = (pathname) => {
	const slug = pathname.replace(/^\/|\/$/g, "");
	return DOCS_SOURCE_SUFFIXES.map((suffix) => `${DOCS_ROOT}/${slug}${suffix}`);
};

const sourcesOf = (pathname) =>
	(PAGE_SOURCES[pathname] ?? docsSources(pathname)).filter((path) =>
		existsSync(`${SITE_ROOT}${path}`),
	);

const lastCommitDate = (paths) => {
	if (paths.length === 0) return undefined;
	try {
		const date = execFileSync(
			"git",
			["log", "-1", "--format=%cI", "--", ...paths],
			{
				cwd: SITE_ROOT,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			},
		).trim();
		return date === "" ? undefined : date;
	} catch {
		return undefined;
	}
};

const withLastmod = (item) => {
	const lastmod = lastCommitDate(sourcesOf(new URL(item.url).pathname));
	if (lastmod === undefined) return item;
	return { ...item, lastmod };
};

export default defineConfig({
	site: SITE,
	vite: { plugins: [tailwindcss()] },
	markdown: { processor: unified({ remarkPlugins: [replaceDocsTokens] }) },
	integrations: [
		react(),
		sitemap({ serialize: withLastmod }),
		mermaid({
			theme: "forest",
			autoTheme: true,
		}),
		starlight({
			title: "AQVEN",
			description: SITE_DESCRIPTION,
			head: [
				{
					tag: "meta",
					attrs: { property: "og:image", content: SOCIAL_CARD.url },
				},
				{
					tag: "meta",
					attrs: { property: "og:image:width", content: SOCIAL_CARD.width },
				},
				{
					tag: "meta",
					attrs: { property: "og:image:height", content: SOCIAL_CARD.height },
				},
				{
					tag: "meta",
					attrs: { property: "og:image:alt", content: SOCIAL_CARD.alt },
				},
				{
					tag: "meta",
					attrs: { name: "twitter:image", content: SOCIAL_CARD.url },
				},
				{
					tag: "meta",
					attrs: { name: "twitter:image:alt", content: SOCIAL_CARD.alt },
				},
			],
			routeMiddleware: "./src/route-data.ts",
			expressiveCode: { emitExternalStylesheet: false },
			customCss: ["./src/styles/aqven-docs.css"],
			plugins: [
				lucode({
					navLinks: [...TOP_NAV_LINKS],
				}),
			],
			favicon: "/favicon.svg",
			social: [
				{
					icon: "github",
					label: "GitHub",
					href: "https://github.com/lastonoga/AQVEN",
				},
			],
			components: { Sidebar: "./src/components/ManualSidebar.astro" },
			sidebar: [
				{
					label: "Start",
					items: [
						{ slug: "start" },
						{ slug: "start/architecture" },
						{ slug: "start/mental-model" },
						{ slug: "start/quickstart" },
						{ slug: "start/first-iteration" },
					],
				},
				{
					label: "Core & Issues",
					items: [
						{ slug: "core" },
						{ slug: "core/schemas" },
						{ slug: "core/agents-prompts-inferences" },
						{ slug: "core/workflows-and-probes" },
						{ slug: "core/extensibility" },
						{ slug: "core/llm-failure-modes" },
					],
				},
				{
					label: "Evaluate",
					items: [
						{ slug: "evaluate" },
						{ slug: "evaluate/checks-and-metrics" },
						{ slug: "evaluate/golden-datasets" },
						{ slug: "evaluate/stability" },
						{ slug: "evaluate/experiments-and-gates" },
					],
				},
				{
					label: "Workflows",
					items: [
						{ slug: "workflows" },
						{ slug: "workflows/batching" },
						{ slug: "workflows/matching-and-merge" },
						{ slug: "workflows/critic-loop" },
						{ slug: "workflows/divergent" },
						{ slug: "workflows/assembling-pipelines" },
						{ slug: "workflows/human-in-the-loop" },
						{ slug: "workflows/batch-inference" },
					],
				},
				{
					label: "Studio & Tooling",
					items: [
						{ slug: "tooling" },
						{ slug: "tooling/cli-debugging" },
						{ slug: "tooling/coding-agents" },
						{ slug: "tooling/config-and-queues" },
					],
				},
				{
					label: "Playbooks",
					items: [
						{ slug: "playbooks" },
						{ slug: "playbooks/triage-and-classification" },
						{ slug: "playbooks/auditing-and-review" },
						{ slug: "playbooks/extraction-and-multimodal" },
					],
				},
				{
					label: "Reference",
					items: [
						{ slug: "reference" },
						{ slug: "reference/cli" },
						{ slug: "reference/mcp" },
						{ slug: "reference/diagnostics" },
						{ slug: "reference/glossary" },
					],
				},
			],
		}),
	],
});
