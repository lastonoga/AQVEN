import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { docsTokens } from "../docs.tokens.mjs";

const siteRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const docsRoot = join(siteRoot, "src/content/docs");
const publicRoot = join(siteRoot, "public");
const markdownRoot = join(publicRoot, "llms");
const indexPath = join(publicRoot, "llms.txt");
const fullPath = join(publicRoot, "llms-full.txt");
const baseUrl = "https://aqvenstudio.com";
const siteDescription =
	"AQVEN is a TypeScript probe and AI workflow platform built on VoltAgent, with a local Studio UI and MCP server. Test hypotheses fast, prove every step with Golden benchmarks and stability matrices, and assemble verified end-to-end workflows.";
const builtOnNote =
	"AQVEN builds on VoltAgent (@voltagent/core) for LLM execution, workflow DAG orchestration, checkpoints, and guardrails.";
const linksNote =
	"The documentation links below point to clean Markdown copies of each page.";
const check = process.argv.includes("--check");

function markdownFiles(folder) {
	if (!existsSync(folder)) return [];
	return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
		const path = join(folder, entry.name);
		if (entry.isDirectory()) return markdownFiles(path);
		return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
	});
}

function renderTokens(value) {
	return value.replace(
		/\{\{([A-Z_]+)\}\}/g,
		(match, key) => docsTokens[key] ?? match,
	);
}

function parsePage(path) {
	const source = readFileSync(path, "utf8");
	const frontmatter = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
	if (!frontmatter) throw new Error(`Missing frontmatter: ${path}`);
	const field = (name) => {
		const match = frontmatter[1].match(new RegExp(`^${name}:\\s*(.*)$`, "m"));
		if (!match) throw new Error(`Missing ${name}: ${path}`);
		return renderTokens(match[1].trim().replace(/^(["'])(.*)\1$/, "$2"));
	};
	const slug = relative(docsRoot, path).split(sep).join("/");
	const browserPath = `/${slug.replace(/(?:\/index)?\.md$/, "/")}`.replace(
		/\/\//g,
		"/",
	);
	const url = `${baseUrl}${browserPath}`;
	const title = field("title");
	const description = field("description");
	const body = renderTokens(source.slice(frontmatter[0].length).trim());
	return {
		slug,
		title,
		description,
		markdown: `# ${title}\n\n> ${description}\n\n[Read in the browser](${url})\n\n${body}\n`,
		fullEntry: `# ${title}\n\nURL: ${url}\n\n> ${description}\n\n${body}\n`,
	};
}

const pages = markdownFiles(docsRoot)
	.map(parsePage)
	.sort((a, b) => a.slug.localeCompare(b.slug));
const pageBySlug = new Map(pages.map((page) => [page.slug, page]));

const AREAS = [
	[
		"Start",
		(page) => page.slug.startsWith("start/"),
		[
			"start/index.md",
			"start/architecture.md",
			"start/mental-model.md",
			"start/quickstart.md",
			"start/first-iteration.md",
		],
	],
	[
		"Core & Issues",
		(page) => page.slug.startsWith("core/"),
		[
			"core/index.md",
			"core/schemas.md",
			"core/agents-prompts-inferences.md",
			"core/workflows-and-probes.md",
			"core/extensibility.md",
			"core/llm-failure-modes.md",
		],
	],
	[
		"Evaluate",
		(page) => page.slug.startsWith("evaluate/"),
		[
			"evaluate/index.md",
			"evaluate/checks-and-metrics.md",
			"evaluate/golden-datasets.md",
			"evaluate/stability.md",
			"evaluate/experiments-and-gates.md",
		],
	],
	[
		"Workflows",
		(page) => page.slug.startsWith("workflows/"),
		[
			"workflows/index.md",
			"workflows/batching.md",
			"workflows/matching-and-merge.md",
			"workflows/critic-loop.md",
			"workflows/divergent.md",
			"workflows/assembling-pipelines.md",
			"workflows/human-in-the-loop.md",
			"workflows/batch-inference.md",
		],
	],
	[
		"Studio & Tooling",
		(page) => page.slug.startsWith("tooling/"),
		[
			"tooling/index.md",
			"tooling/cli-debugging.md",
			"tooling/coding-agents.md",
			"tooling/config-and-queues.md",
		],
	],
	[
		"Playbooks",
		(page) => page.slug.startsWith("playbooks/"),
		[
			"playbooks/index.md",
			"playbooks/triage-and-classification.md",
			"playbooks/auditing-and-review.md",
			"playbooks/extraction-and-multimodal.md",
		],
	],
	[
		"Reference",
		(page) => page.slug.startsWith("reference/"),
		[
			"reference/index.md",
			"reference/cli.md",
			"reference/mcp.md",
			"reference/diagnostics.md",
			"reference/glossary.md",
		],
	],
];

const selectPages = (matches, order) => {
	const ordered = order
		? order.map((slug) => pageBySlug.get(slug)).filter(Boolean)
		: [];
	const seen = new Set(ordered.map((page) => page.slug));
	const rest = pages.filter((page) => matches(page) && !seen.has(page.slug));
	return [...ordered, ...rest];
};

const docSections = AREAS.map(([name, matches, order]) => ({
	name,
	pages: selectPages(matches, order),
})).filter((docSection) => docSection.pages.length);

const orderedPages = docSections.flatMap((docSection) => docSection.pages);

const listItem = (label, url, text) => `- [${label}](${url}): ${text}`;
const section = (name, items) => `## ${name}\n\n${items.join("\n")}\n`;
const pageItem = (page) =>
	listItem(page.title, `${baseUrl}/llms/${page.slug}`, page.description);

const overviewItems = [
	listItem(
		"Home",
		`${baseUrl}/`,
		"Make AI workflows reliable before they hit production.",
	),
	listItem(
		"Use cases",
		`${baseUrl}/use-cases/`,
		"Five problems every AI automation hits and how AQVEN solves them.",
	),
	listItem(
		"Compare",
		`${baseUrl}/compare/`,
		"AQVEN compared with tracing tools, eval libraries, and workflow builders.",
	),
	listItem(
		"Roadmap",
		`${baseUrl}/roadmap/`,
		"Now, next, and later priorities without fake dates.",
	),
];

const optionalItems = [
	listItem(
		"Full documentation",
		`${baseUrl}/llms-full.txt`,
		"Every AQVEN documentation page in one Markdown file.",
	),
	listItem(
		"GitHub repository",
		"https://github.com/lastonoga/AQVEN",
		"Source code, packages, examples, and Studio UI.",
	),
];

const index = [
	"# AQVEN",
	"",
	`> ${siteDescription}`,
	"",
	`${builtOnNote} ${linksNote}`,
	"",
	section("Overview", overviewItems),
	...docSections.map((docSection) =>
		section(docSection.name, docSection.pages.map(pageItem)),
	),
	section("Optional", optionalItems),
].join("\n");

const full = [
	`# AQVEN\n\n> ${siteDescription}\n\n${builtOnNote}\n`,
	...orderedPages.map((page) => page.fullEntry),
].join("\n---\n\n");

const expected = new Map(
	pages.map((page) => [join(markdownRoot, page.slug), page.markdown]),
);
expected.set(indexPath, index);
expected.set(fullPath, full);

if (check) {
	const actual = existsSync(markdownRoot) ? markdownFiles(markdownRoot) : [];
	const stale = [...expected].filter(
		([path, content]) =>
			!existsSync(path) || readFileSync(path, "utf8") !== content,
	);
	const extra = actual.filter((path) => !expected.has(path));
	if (stale.length || extra.length) {
		throw new Error(
			`AI documentation is stale: ${stale.length} missing/changed, ${extra.length} extra. Run npm run docs:llms.`,
		);
	}
	process.stdout.write(
		`AI documentation current: ${pages.length} Markdown pages, llms.txt and llms-full.txt\n`,
	);
} else {
	rmSync(markdownRoot, { recursive: true, force: true });
	for (const [path, content] of expected) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	}
	process.stdout.write(
		`Generated ${pages.length} AI Markdown pages, llms.txt and llms-full.txt\n`,
	);
}
