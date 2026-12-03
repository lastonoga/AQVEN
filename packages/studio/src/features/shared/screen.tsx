import { StateBlock } from "@/components/core";
import { Button } from "@/components/ui/button";
import type { AsyncState } from "@/lib/api";
/**
 * Screen-level state helpers: loading/error/not-found wrappers and the
 * URL-backed tab param (deep links like /runs/:id?tab=golden from DTO
 * KPI links must work). States are DATA — no dev switcher UI.
 */
import type * as React from "react";
import { Link, useSearchParams } from "react-router-dom";

export function ScreenError({
	error,
	reload,
}: { error: Error; reload?: () => void }) {
	return (
		<StateBlock
			kind="error"
			title="Could not load this screen"
			reason={error.message}
			actions={
				reload && (
					<Button size="xs" variant="outline" onClick={reload}>
						Retry
					</Button>
				)
			}
		/>
	);
}

export function NotFound({
	what,
	to = "/",
	toLabel = "Back to Overview",
}: { what: string; to?: string; toLabel?: string }) {
	return (
		<StateBlock
			kind="empty"
			title={`${what} not found`}
			hint="The id does not match any stored entity. It may have been removed, or the link is wrong."
			actions={
				<Button size="xs" variant="outline" asChild>
					<Link to={to}>{toLabel}</Link>
				</Button>
			}
		/>
	);
}

/** Guard for async screens: loading → skeleton (caller), error → block. */
export function screenError<T>(state: AsyncState<T>): React.ReactNode | null {
	if (state.error)
		return <ScreenError error={state.error} reload={state.reload} />;
	return null;
}

/** Tab state in the URL (?tab=), validated against the screen's tab ids. */
export function useTabParam(
	valid: readonly string[],
	fallback: string,
): [string, (id: string) => void] {
	const [params, setParams] = useSearchParams();
	const raw = params.get("tab");
	const value = raw && valid.includes(raw) ? raw : fallback;
	const set = (id: string) => {
		setParams(
			(prev) => {
				const next = new URLSearchParams(prev);
				if (id === fallback) next.delete("tab");
				else next.set("tab", id);
				return next;
			},
			{ replace: true },
		);
	};
	return [value, set];
}
