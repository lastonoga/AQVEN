import { JsonViewer } from "@/components/core";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { isLazyBodyRef } from "@aqven/shared";
import { Braces, ChevronRight } from "lucide-react";
/**
 * Lazy large-body loading (perf, owner @583). RunDetail no longer inlines
 * multi-MB step IO / attempt prompt+raw+parsed / result / input — each is a
 * {__blob:{href,sizeBytes,field}} marker (LazyBodyRef). This layer fetches the
 * body ON DEMAND (when expanded) from the dedicated lazy endpoint, caches per
 * href (step input/output share one fetch), and renders through JsonViewer.
 * Non-marker values (mock mode, already inflated) pass straight through.
 */
import { useCallback, useEffect, useState } from "react";

const bodyCache = new Map<string, Promise<unknown>>();

function fetchBody(href: string): Promise<unknown> {
	let pending = bodyCache.get(href);
	if (!pending) {
		pending = fetch(href, { headers: { Accept: "application/json" } }).then(
			async (response) => {
				if (!response.ok) {
					const body = (await response.json().catch(() => null)) as {
						error?: string;
					} | null;
					throw new Error(
						`API ${response.status}: ${body?.error ?? response.statusText}`,
					);
				}
				return response.json();
			},
		);
		bodyCache.set(href, pending);
		// A failed fetch must not poison the cache — allow retry.
		pending.catch(() => bodyCache.delete(href));
	}
	return pending;
}

export function fmtBytes(bytes: number | null): string {
	if (bytes == null) return "—";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function useLazyBody(
	value: unknown,
	enabled = true,
): {
	data: unknown;
	loading: boolean;
	error: Error | null;
	sizeBytes: number | null;
	reload: () => void;
} {
	const ref = isLazyBodyRef(value) ? value.__blob : null;
	const href = ref?.href ?? null;
	const field = ref?.field;
	const targetKey = href ? `${href}::${field ?? ""}` : null;
	const [tick, setTick] = useState(0);
	const [state, setState] = useState<{
		key: string | null;
		data: unknown;
		loading: boolean;
		error: Error | null;
	}>({
		key: targetKey,
		data: !enabled ? null : ref ? null : value,
		loading: Boolean(ref && enabled),
		error: null,
	});

	// biome-ignore lint/correctness/useExhaustiveDependencies: tick is the intentional retry trigger — reload() bumps it to force a refetch after a failed body load; href/field/value/enabled drive normal resolution.
	useEffect(() => {
		if (!enabled) {
			setState((s) =>
				s.key === targetKey && !s.loading
					? s
					: { key: targetKey, data: null, loading: false, error: null },
			);
			return;
		}
		if (!href) {
			setState({ key: null, data: value, loading: false, error: null });
			return;
		}
		let cancelled = false;
		setState((s) => ({ ...s, key: targetKey, loading: true, error: null }));
		fetchBody(href)
			.then((payload) => {
				if (cancelled) return;
				const data = field
					? (payload as Record<string, unknown>)?.[field]
					: payload;
				setState({
					key: targetKey,
					data: data ?? null,
					loading: false,
					error: null,
				});
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setState({
					key: targetKey,
					data: null,
					loading: false,
					error: err instanceof Error ? err : new Error(String(err)),
				});
			});
		return () => {
			cancelled = true;
		};
	}, [href, field, targetKey, tick, value, enabled]);

	const reload = useCallback(() => {
		if (href) bodyCache.delete(href);
		setTick((t) => t + 1);
	}, [href]);

	if (!enabled) {
		return {
			data: null,
			loading: false,
			error: null,
			sizeBytes: ref?.sizeBytes ?? null,
			reload,
		};
	}

	return {
		data: state.data,
		loading: state.loading,
		error: state.error,
		sizeBytes: ref?.sizeBytes ?? null,
		reload,
	};
}

export function LazyPlaceholder({
	title,
	sizeBytes,
	loading,
	error,
	reload,
	className,
}: {
	title: string;
	sizeBytes: number | null;
	loading: boolean;
	error: Error | null;
	reload: () => void;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"overflow-hidden rounded-lg border border-border bg-background",
				className,
			)}
		>
			<div className="flex items-center gap-2 bg-card px-3 py-1.5 text-xs text-accent">
				<Braces aria-hidden className="size-3.5 shrink-0" />
				<span className="truncate font-medium">{title}</span>
				<span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
					{fmtBytes(sizeBytes)} · lazy
				</span>
			</div>
			<div className="border-t border-border p-3">
				{loading ? (
					<span className="text-xs text-muted-foreground">
						Loading {fmtBytes(sizeBytes)} on demand…
					</span>
				) : error ? (
					<div className="space-y-2">
						<span className="block text-xs text-error">{error.message}</span>
						<Button size="xs" variant="outline" onClick={reload}>
							Retry
						</Button>
					</div>
				) : null}
			</div>
		</div>
	);
}

/** Drop-in JsonViewer that resolves a lazy marker on demand. Non-marker data
 *  renders exactly like JsonViewer (mock mode / small inline values). */
export function LazyJsonViewer({
	data,
	title = "JSON",
	defaultOpen = false,
	className,
}: {
	data: unknown;
	title?: string;
	defaultOpen?: boolean;
	className?: string;
}) {
	const lazy = isLazyBodyRef(data);
	const [open, setOpen] = useState(defaultOpen);
	const {
		data: resolved,
		loading,
		error,
		sizeBytes,
		reload,
	} = useLazyBody(data, lazy ? open : true);

	if (!lazy) {
		return (
			<JsonViewer
				data={data}
				title={title}
				open={open}
				onOpenChange={setOpen}
				className={className}
			/>
		);
	}

	if (!open) {
		return (
			<Collapsible
				open={false}
				onOpenChange={setOpen}
				className={cn(
					"overflow-hidden rounded-lg border border-border bg-background",
					className,
				)}
			>
				<div className="flex items-center gap-2 bg-card px-3 py-1.5">
					<CollapsibleTrigger className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs text-accent">
						<ChevronRight
							aria-hidden
							className="size-3.5 shrink-0 text-muted-foreground transition-transform"
						/>
						<Braces aria-hidden className="size-3.5 shrink-0" />
						<span className="truncate font-medium">{title}</span>
						<span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
							{fmtBytes(sizeBytes)} · click to load
						</span>
					</CollapsibleTrigger>
				</div>
			</Collapsible>
		);
	}

	if (loading || error) {
		return (
			<Collapsible
				open={open}
				onOpenChange={setOpen}
				className={cn(
					"overflow-hidden rounded-lg border border-border bg-background",
					className,
				)}
			>
				<div className="flex items-center gap-2 bg-card px-3 py-1.5">
					<CollapsibleTrigger className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs text-accent">
						<ChevronRight
							aria-hidden
							className="size-3.5 shrink-0 rotate-90 text-muted-foreground transition-transform"
						/>
						<Braces aria-hidden className="size-3.5 shrink-0" />
						<span className="truncate font-medium">{title}</span>
						<span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
							{fmtBytes(sizeBytes)} · lazy
						</span>
					</CollapsibleTrigger>
				</div>
				<CollapsibleContent>
					<div className="border-t border-border p-3">
						{loading ? (
							<span className="text-xs text-muted-foreground">
								Loading {fmtBytes(sizeBytes)} on demand…
							</span>
						) : error ? (
							<div className="space-y-2">
								<span className="block text-xs text-error">
									{error.message}
								</span>
								<Button size="xs" variant="outline" onClick={reload}>
									Retry
								</Button>
							</div>
						) : null}
					</div>
				</CollapsibleContent>
			</Collapsible>
		);
	}

	return (
		<JsonViewer
			data={resolved}
			title={title}
			open={open}
			onOpenChange={setOpen}
			className={className}
		/>
	);
}
