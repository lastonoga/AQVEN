import {
	type FactoryDescriptor,
	type FieldExtractor,
	attachFactoryDescriptor,
	createFactoryDescriptor,
	factoryDescriptorBrand,
	fieldExtractorBrand,
} from "./declarations";

/** Shared generic text normalization: № separator, NFKC, lowercase, Unicode
 * letters/numbers/whitespace, collapsed whitespace. No language or domain
 * dictionaries are involved. */
export function normalizeText(value: string): string {
	return value
		.replace(/№/g, " ")
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function brandedExtractor<
	Value,
	Extracted,
	Descriptor extends FactoryDescriptor,
>(
	extract: (value: Value) => Extracted,
	descriptor: Descriptor,
): FieldExtractor<Value, Extracted> & {
	readonly [factoryDescriptorBrand]: Descriptor;
} {
	return attachFactoryDescriptor(
		Object.assign(extract, { [fieldExtractorBrand]: true as const }),
		descriptor,
	);
}

/** Unknown passthrough; specify Value at the factory when a narrower selected
 * input is desired. */
export function identityExtractor<Value = unknown>(): FieldExtractor<
	Value,
	Value
> {
	return brandedExtractor(
		(value: Value): Value => value,
		createFactoryDescriptor("identity"),
	);
}

function tokens(value: unknown): string[] {
	const normalized = normalizeText(String(value ?? ""));
	return normalized === "" ? [] : normalized.split(" ");
}

function hasNumber(token: string): boolean {
	return /\p{N}/u.test(token);
}

/** Normalized tokens with digit-containing tokens removed. Repetition and
 * order of the remaining tokens are preserved. */
export function stemExtractor<Value = unknown>(): FieldExtractor<
	Value,
	string
> {
	return brandedExtractor(
		(value: Value) =>
			tokens(value)
				.filter((token) => !hasNumber(token))
				.join(" "),
		createFactoryDescriptor("stem"),
	);
}

/** Unique normalized digit-containing tokens in first-seen token order. */
export function numbersExtractor<Value = unknown>(): FieldExtractor<
	Value,
	string[]
> {
	return brandedExtractor(
		(value: Value) => [...new Set(tokens(value).filter(hasNumber))],
		createFactoryDescriptor("numbers"),
	);
}

/** Unique normalized tokens in first-seen order. */
export function tokensExtractor<Value = unknown>(): FieldExtractor<
	Value,
	string[]
> {
	return brandedExtractor(
		(value: Value) => [...new Set(tokens(value))],
		createFactoryDescriptor("tokens"),
	);
}

const ROMAN_VALUES: Record<string, number> = {
	i: 1,
	v: 5,
	x: 10,
	l: 50,
	c: 100,
	d: 500,
	m: 1000,
};

function romanIdentifier(token: string): string | undefined {
	if (
		!/^[ivxlcdm]+$/u.test(token) ||
		!/^m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/u.test(
			token,
		)
	) {
		return undefined;
	}
	const symbols = [...token];
	let value = 0;
	for (const [index, symbol] of symbols.entries()) {
		const current = ROMAN_VALUES[symbol] as number;
		const next = ROMAN_VALUES[symbols[index + 1] ?? ""] ?? 0;
		value += current < next ? -current : current;
	}
	return String(value);
}

export interface IdentifierExtractorOptions {
	readonly numbersOnly?: boolean;
}

const CJK_SCRIPT =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const OPENING_QUOTES = new Set(['"', "'", "«", "„", "“", "‘"]);
const CLOSING_QUOTES = new Set(['"', "'", "»", "”", "“", "’"]);
const HYPHEN_CHARS = new Set([
	"-",
	"\u2010",
	"\u2011",
	"\u2012",
	"\u2013",
	"\u2014",
	"\u2015",
]);
const SENTENCE_BOUNDARY = /[.!?\n;:]/u;

interface RawTokenSpan {
	readonly raw: string;
	readonly start: number;
	readonly end: number;
}

function isSingleLetterDesignator(
	rawSource: string,
	spans: readonly RawTokenSpan[],
	index: number,
	token: string,
	hasMultiLetterWordInClause: boolean,
	isAllCapsText: boolean,
): boolean {
	if ([...token].length !== 1 || !/^\p{L}$/u.test(token)) return false;
	if (CJK_SCRIPT.test(token)) return false;

	const current = spans[index];
	if (!current) return false;
	const { raw, start, end } = current;
	const prevEnd = index > 0 ? (spans[index - 1]?.end ?? 0) : 0;
	const betweenPrev = rawSource.slice(prevEnd, start);

	// 1. Immediately following № or # (e.g. "№ A", "# B", "#b")
	if (/[№#]\s*$/u.test(betweenPrev)) return true;

	// 2. Surrounded by paired quotes (e.g. 'building «A»', "Section 'B'", 'block "C"')
	const prevChar = start > 0 ? (rawSource[start - 1] ?? "") : "";
	const nextChar = end < rawSource.length ? (rawSource[end] ?? "") : "";
	if (OPENING_QUOTES.has(prevChar) && CLOSING_QUOTES.has(nextChar)) {
		return true;
	}

	// 3. Attached after a hyphen to a preceding word/digit (e.g. "block-A", "unit-b"),
	// excluding prefix hyphens like "e-mail", "x-ray", or "a-t-il".
	if (
		HYPHEN_CHARS.has(prevChar) &&
		start >= 2 &&
		/[\p{L}\p{N}]/u.test(rawSource[start - 2] ?? "") &&
		!HYPHEN_CHARS.has(nextChar)
	) {
		return true;
	}

	// 4. Standalone explicit uppercase cased Unicode letter preceded by a
	// multi-letter word in the same clause (never sentence-initial articles/prepositions,
	// and never interior single-letter prepositions/articles in ALL-CAPS text).
	const isUppercaseCased =
		/^\p{Lu}$/u.test(raw) &&
		raw === raw.toUpperCase() &&
		raw !== raw.toLowerCase();
	if (!isUppercaseCased) return false;
	if (!hasMultiLetterWordInClause || SENTENCE_BOUNDARY.test(betweenPrev)) {
		return false;
	}
	if (isAllCapsText && index + 1 < spans.length) {
		const nextSpan = spans[index + 1];
		if (
			nextSpan &&
			!SENTENCE_BOUNDARY.test(rawSource.slice(end, nextSpan.start))
		) {
			return false;
		}
	}
	return true;
}

/** Case and surrounding punctuation are inspected before lowercasing:
 * uppercase canonical Roman numerals and genuine structural single-letter
 * designators become identifiers, while ordinary prepositions, articles,
 * lowercase words, and CJK characters remain stem text. */
function identifierProjection(
	value: unknown,
	numbersOnly = false,
): {
	identifiers: string[];
	stem: string;
} {
	const rawSource = String(value ?? "").normalize("NFKC");
	const spans: RawTokenSpan[] = [];
	for (const match of rawSource.matchAll(/[\p{L}\p{N}]+/gu)) {
		const start = match.index ?? 0;
		spans.push({ raw: match[0], start, end: start + match[0].length });
	}
	const multiLetterWords = spans.filter(
		(span) => !/\p{N}/u.test(span.raw) && [...span.raw].length >= 2,
	);
	const isAllCapsText =
		multiLetterWords.length > 0 &&
		multiLetterWords.every(
			(span) =>
				span.raw === span.raw.toUpperCase() &&
				span.raw !== span.raw.toLowerCase(),
		);

	const identifiers: string[] = [];
	const stem: string[] = [];
	let hasMultiLetterWordInClause = false;

	for (const [index, span] of spans.entries()) {
		if (index > 0) {
			const prev = spans[index - 1];
			if (
				prev &&
				SENTENCE_BOUNDARY.test(rawSource.slice(prev.end, span.start))
			) {
				hasMultiLetterWordInClause = false;
			}
		}
		const token = normalizeText(span.raw);
		if (token === "") continue;

		let identifier: string | undefined;
		if (hasNumber(token)) {
			identifier = token;
		} else if (!numbersOnly) {
			const allowRoman =
				span.raw === span.raw.toUpperCase() &&
				span.raw !== span.raw.toLowerCase();
			const roman = allowRoman ? romanIdentifier(token) : undefined;
			if (roman !== undefined) {
				identifier = roman;
			} else if (
				isSingleLetterDesignator(
					rawSource,
					spans,
					index,
					token,
					hasMultiLetterWordInClause,
					isAllCapsText,
				)
			) {
				identifier = `letter:${token}`;
			}
		}

		if (!hasNumber(token) && [...span.raw].length >= 2) {
			hasMultiLetterWordInClause = true;
		}

		if (identifier === undefined) stem.push(token);
		else identifiers.push(identifier);
	}
	return { identifiers: [...new Set(identifiers)], stem: stem.join(" ") };
}

/** Generic numeric/alphanumeric, uppercase-Roman and structural single-letter
 * designator markers. Returned identifiers are normalized and deduplicated. */
export function identifiersExtractor<Value = unknown>(
	options?: IdentifierExtractorOptions,
): FieldExtractor<Value, string[]> {
	const numbersOnly = options?.numbersOnly === true;
	const descriptorOptions: Record<string, boolean> =
		options?.numbersOnly === undefined
			? {}
			: { numbersOnly: Boolean(options.numbersOnly) };
	return brandedExtractor(
		(value: Value) => identifierProjection(value, numbersOnly).identifiers,
		createFactoryDescriptor("identifiers", descriptorOptions),
	);
}

/** Normalized text with generic identifiers removed; remaining token order and
 * repetition are preserved. */
export function identifierStemExtractor<Value = unknown>(
	options?: IdentifierExtractorOptions,
): FieldExtractor<Value, string> {
	const numbersOnly = options?.numbersOnly === true;
	const descriptorOptions: Record<string, boolean> =
		options?.numbersOnly === undefined
			? {}
			: { numbersOnly: Boolean(options.numbersOnly) };
	return brandedExtractor(
		(value: Value) => identifierProjection(value, numbersOnly).stem,
		createFactoryDescriptor("identifierStem", descriptorOptions),
	);
}
