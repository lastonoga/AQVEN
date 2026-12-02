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

function siblingIdentifier(
	token: string,
	allowRoman: boolean,
): string | undefined {
	if (/\p{N}/u.test(token)) return token;
	const roman = allowRoman ? romanIdentifier(token) : undefined;
	if (roman !== undefined) return roman;
	return /^\p{L}$/u.test(token) ? `letter:${token}` : undefined;
}

/** Case is inspected before lowercasing: uppercase canonical Roman numerals are
 * identifiers, while lowercase/mixed-case words remain ordinary stem text. */
function identifierProjection(value: unknown): {
	identifiers: string[];
	stem: string;
} {
	const rawTokens =
		String(value ?? "")
			.replace(/№/g, " ")
			.normalize("NFKC")
			.match(/[\p{L}\p{N}]+/gu) ?? [];
	const identifiers: string[] = [];
	const stem: string[] = [];
	for (const rawToken of rawTokens) {
		const token = normalizeText(rawToken);
		if (token === "") continue;
		const allowRoman =
			rawToken === rawToken.toUpperCase() &&
			rawToken !== rawToken.toLowerCase();
		const identifier = siblingIdentifier(token, allowRoman);
		if (identifier === undefined) stem.push(token);
		else identifiers.push(identifier);
	}
	return { identifiers: [...new Set(identifiers)], stem: stem.join(" ") };
}

/** Generic numeric/alphanumeric, uppercase-Roman and single-Unicode-letter
 * markers. Returned identifiers are normalized and deduplicated. */
export function identifiersExtractor<Value = unknown>(): FieldExtractor<
	Value,
	string[]
> {
	return brandedExtractor(
		(value: Value) => identifierProjection(value).identifiers,
		createFactoryDescriptor("identifiers"),
	);
}

/** Normalized text with generic identifiers removed; remaining token order and
 * repetition are preserved. */
export function identifierStemExtractor<Value = unknown>(): FieldExtractor<
	Value,
	string
> {
	return brandedExtractor(
		(value: Value) => identifierProjection(value).stem,
		createFactoryDescriptor("identifierStem"),
	);
}
