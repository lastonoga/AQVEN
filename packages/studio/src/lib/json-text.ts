/**
 * Validate and pretty-print JSON text without converting its values to JS.
 * JSON.parse is used ONLY as validation: the rendered/copy text keeps big
 * integer literals, duplicate object keys, string escapes and key order.
 */
export function formatJsonText(text: string): string | null {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
	try {
		JSON.parse(trimmed);
	} catch {
		return null;
	}

	let output = "";
	let depth = 0;
	let inString = false;
	let escaped = false;
	let lastSignificant = "";
	const indent = () => `\n${"  ".repeat(depth)}`;
	const nextSignificant = (from: number) => {
		for (let i = from; i < trimmed.length; i++) {
			const char = trimmed[i] as string;
			if (!/\s/.test(char)) return char;
		}
		return "";
	};

	for (let i = 0; i < trimmed.length; i++) {
		const char = trimmed[i] as string;
		if (inString) {
			output += char;
			if (escaped) {
				escaped = false;
			} else if (char === "\\") {
				escaped = true;
			} else if (char === '"') {
				inString = false;
				lastSignificant = char;
			}
			continue;
		}
		if (char === '"') {
			inString = true;
			output += char;
			continue;
		}
		if (/\s/.test(char)) continue;
		if (char === "{" || char === "[") {
			output += char;
			depth += 1;
			lastSignificant = char;
			const closing = char === "{" ? "}" : "]";
			if (nextSignificant(i + 1) !== closing) output += indent();
			continue;
		}
		if (char === "}" || char === "]") {
			depth -= 1;
			const opening = char === "}" ? "{" : "[";
			if (lastSignificant !== opening) output += indent();
			output += char;
			lastSignificant = char;
			continue;
		}
		if (char === ",") {
			output += `,${indent()}`;
			lastSignificant = char;
			continue;
		}
		if (char === ":") {
			output += ": ";
			lastSignificant = char;
			continue;
		}
		output += char;
		lastSignificant = char;
	}
	return output;
}
