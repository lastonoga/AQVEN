export const docsTokens = Object.freeze({
	SITE_URL: "https://aqvenstudio.com",
	REPO_URL: "https://github.com/lastonoga/AQVEN",
	CLI_COMMAND: "npm run aqven --",
});

const tokenPattern = /\{\{([A-Z_]+)\}\}/g;
const codeTitles = Object.freeze({
	bash: "Terminal",
	console: "Terminal",
	json: "JSON",
	jsonc: "JSON",
	sh: "Terminal",
	text: "Text",
	toml: "TOML",
	ts: "TypeScript",
	tsx: "TSX",
	typescript: "TypeScript",
	yaml: "YAML",
	yml: "YAML",
});

export function replaceDocsTokens() {
	return (tree) => {
		const visit = (node) => {
			if (typeof node.value === "string") {
				node.value = node.value.replace(
					tokenPattern,
					(full, key) => docsTokens[key] ?? full,
				);
			}
			if (node.type === "code" && !node.meta && node.lang) {
				const title = codeTitles[node.lang] ?? node.lang.toUpperCase();
				node.meta = `title=\"${title}\"`;
			}
			if (Array.isArray(node.children)) node.children.forEach(visit);
		};
		visit(tree);
	};
}
