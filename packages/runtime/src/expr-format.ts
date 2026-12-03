/**
 * Domain-agnostic formatter that extracts a concise, human-readable expression
 * from a callback function (`fn.toString()`), stripping outer arrow/function
 * parameter boilerplate and single-return braces.
 */

/** Symbol tracking which metadata keys on a check/metric were auto-derived
 *  rather than explicitly authored, so `checks.json` sidecars can override
 *  auto-derived defaults while explicit inline properties still win. */
export const AUTO_DERIVED_META = Symbol.for("aqven.component.autoDerivedMeta");

export function markAutoDerived<T extends object>(
	target: T,
	keys: readonly string[],
): T {
	if (keys.length > 0) {
		Object.defineProperty(target, AUTO_DERIVED_META, {
			value: new Set(keys),
			enumerable: false,
			configurable: true,
		});
	}
	return target;
}

export function isAutoDerivedField(target: unknown, key: string): boolean {
	if (!target || (typeof target !== "object" && typeof target !== "function")) {
		return false;
	}
	const set = (target as Record<symbol, unknown>)[AUTO_DERIVED_META];
	return set instanceof Set && set.has(key);
}

function findMatchingClose(
	source: string,
	openIndex: number,
	openChar: string,
	closeChar: string,
): number {
	let depth = 0;
	let quote: string | null = null;
	for (let i = openIndex; i < source.length; i += 1) {
		const ch = source[i] as string;
		if (quote !== null) {
			if (ch === "\\") {
				i += 1;
				continue;
			}
			if (ch === quote) {
				quote = null;
			}
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			quote = ch;
			continue;
		}
		if (ch === openChar) {
			depth += 1;
		} else if (ch === closeChar) {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function hasTopLevelSemicolon(body: string): boolean {
	let paren = 0;
	let brace = 0;
	let bracket = 0;
	let quote: string | null = null;
	for (let i = 0; i < body.length; i += 1) {
		const ch = body[i] as string;
		if (quote !== null) {
			if (ch === "\\") {
				i += 1;
				continue;
			}
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			quote = ch;
			continue;
		}
		if (ch === "(") paren += 1;
		else if (ch === ")") paren = Math.max(0, paren - 1);
		else if (ch === "{") brace += 1;
		else if (ch === "}") brace = Math.max(0, brace - 1);
		else if (ch === "[") bracket += 1;
		else if (ch === "]") bracket = Math.max(0, bracket - 1);
		else if (ch === ";" && paren === 0 && brace === 0 && bracket === 0) {
			return true;
		}
	}
	return false;
}

function stripFunctionHeader(raw: string): string {
	const s = raw.replace(/^async\s+/, "").trim();

	// 1. Parenthesized arrow function: (...) => body
	if (s.startsWith("(")) {
		const closeIdx = findMatchingClose(s, 0, "(", ")");
		if (closeIdx > 0) {
			const afterParams = s.slice(closeIdx + 1);
			const arrowMatch = /^\s*=>\s*/.exec(afterParams);
			if (arrowMatch) {
				return afterParams.slice(arrowMatch[0].length).trim();
			}
		}
	}

	// 2. Single-identifier arrow function: x => body
	const identArrow = /^[A-Za-z_$][\w$]*\s*=>\s*/.exec(s);
	if (identArrow) {
		return s.slice(identArrow[0].length).trim();
	}

	// 3. Traditional function expression / declaration: function name?(...) { ... }
	const fnHeader = /^function(?:\s+[A-Za-z_$][\w$]*)?\s*\(/.exec(s);
	if (fnHeader) {
		const openParen = s.indexOf("(");
		const closeIdx = findMatchingClose(s, openParen, "(", ")");
		if (closeIdx > openParen) {
			return s.slice(closeIdx + 1).trim();
		}
	}

	// 4. Shorthand method syntax: methodName(...) { ... }
	const methodHeader = /^[A-Za-z_$][\w$]*\s*\(/.exec(s);
	if (methodHeader) {
		const openParen = s.indexOf("(");
		const closeIdx = findMatchingClose(s, openParen, "(", ")");
		if (closeIdx > openParen) {
			const rest = s.slice(closeIdx + 1).trim();
			if (rest.startsWith("{")) return rest;
		}
	}

	return s;
}

function prettifySpacingOutsideQuotes(input: string): string {
	let out = "";
	let i = 0;
	while (i < input.length) {
		const ch = input[i] as string;
		if (ch === '"' || ch === "'" || ch === "`") {
			const end = findMatchingClose(input, i, ch, ch);
			if (end > i) {
				out += input.slice(i, end + 1);
				i = end + 1;
				continue;
			}
		}
		const prevChar = out.length > 0 ? out[out.length - 1] : "";
		const pushSpacedOp = (op: string, advance: number) => {
			out = out.replace(/\s+$/, "");
			if (out.length > 0) out += " ";
			out += `${op} `;
			i += advance;
			while (i < input.length && input[i] === " ") i += 1;
		};
		if (input.startsWith("===", i)) {
			pushSpacedOp("===", 3);
			continue;
		}
		if (input.startsWith("!==", i)) {
			pushSpacedOp("!==", 3);
			continue;
		}
		if (input.startsWith("=>", i)) {
			pushSpacedOp("=>", 2);
			continue;
		}
		if (input.startsWith("&&", i)) {
			pushSpacedOp("&&", 2);
			continue;
		}
		if (input.startsWith("||", i)) {
			pushSpacedOp("||", 2);
			continue;
		}
		if (ch === "," && prevChar !== "\\") {
			out = out.replace(/\s+$/, "");
			out += ", ";
			i += 1;
			while (i < input.length && input[i] === " ") i += 1;
			continue;
		}
		out += ch;
		i += 1;
	}
	return out.trim();
}

export function formatCallbackExpr(
	fn: ((...args: never[]) => unknown) | undefined,
	maxLen = 260,
): string {
	if (!fn) return "";
	const collapsed = fn.toString().replace(/\s+/g, " ").trim();
	if (!collapsed) return "";

	let body = stripFunctionHeader(collapsed);

	// If body is a statement block `{ ... }`, unwrap a single `return <expr>;`
	if (body.startsWith("{") && body.endsWith("}")) {
		const closeBrace = findMatchingClose(body, 0, "{", "}");
		if (closeBrace === body.length - 1) {
			let inner = body.slice(1, -1).trim();
			if (inner.endsWith(";")) {
				inner = inner.slice(0, -1).trim();
			}
			if (/^return\b/.test(inner) && !hasTopLevelSemicolon(inner)) {
				body = inner.replace(/^return\s*/, "").trim();
			} else {
				body = `{ ${inner} }`;
			}
		}
	}

	// Unwrap redundant outer parentheses around a single expression, e.g. `({ a: 1 })` -> `{ a: 1 }`
	while (body.startsWith("(") && body.endsWith(")")) {
		const closeParen = findMatchingClose(body, 0, "(", ")");
		if (closeParen === body.length - 1) {
			body = body.slice(1, -1).trim();
		} else {
			break;
		}
	}

	body = prettifySpacingOutsideQuotes(body);

	if (body.length > maxLen && maxLen > 1) {
		let cut = maxLen - 1;
		if (
			/[A-Za-z0-9_$]/.test(body[cut - 1] ?? "") &&
			/[A-Za-z0-9_$]/.test(body[cut] ?? "")
		) {
			let wordStart = cut - 1;
			while (
				wordStart > Math.max(1, maxLen - 25) &&
				/[A-Za-z0-9_$]/.test(body[wordStart - 1] ?? "")
			) {
				wordStart -= 1;
			}
			if (wordStart > 1 && !/[A-Za-z0-9_$]/.test(body[wordStart - 1] ?? "")) {
				cut = wordStart;
			}
		}
		return `${body.slice(0, cut).trimEnd()}…`;
	}
	return body;
}
