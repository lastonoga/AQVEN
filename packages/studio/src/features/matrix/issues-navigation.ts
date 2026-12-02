export interface IssueFieldsTarget {
	id: string;
	text: string;
	problemField: string;
	kind: "blind" | "flaky";
}

/** Issues → Fields deep link. Entity id disambiguates equal display names;
 *  without golden, Between/All retains the entity-aligned comparison grid. */
export function issueFieldsQuery(
	issue: IssueFieldsTarget,
	currentSearch: string,
	goldenBound: boolean,
): string {
	const params = new URLSearchParams(currentSearch);
	// Blind references need their golden row. Flaky rows are run entities:
	// Between/All also covers group/run-only items outside partition.of.
	const useGolden = goldenBound && issue.kind === "blind";
	params.set("tab", "fields");
	params.set("view", "raw");
	params.set("mode", useGolden ? "golden" : "between");
	params.set("entity", issue.id);
	params.set("q", issue.text);
	params.set("field", useGolden ? issue.problemField : "all");
	return params.toString();
}
