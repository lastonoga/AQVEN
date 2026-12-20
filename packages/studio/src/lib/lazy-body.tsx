import { JsonViewer } from "@/components/core";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import {
	StudioApiError,
	StudioStreamError,
	isLazyBodyRef,
} from "@aqven/shared";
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

const MAX_BODY_CACHE_ENTRIES = 200;
const bodyCache = new Map<string, Promise<unknown>>();

export function clearLazyBodyCache(): void {
	bodyCache.clear();
}

function fetchBody(cacheKey: string, href: string): Promise<unknown> {
	let pending = bodyCache.get(cacheKey);
	if (!pending) {
		if (bodyCache.size >= MAX_BODY_CACHE_ENTRIES) {
			const oldest = bodyCache.keys().next().value;
			if (oldest !== undefined) {
				bodyCache.delete(oldest);
			}
		}
		pending = fetch(href, { headers: { Accept: "application/json" } }).then(
			async (response) => {
				if (!response.ok) {
					const body = (await response.json().catch(() => null)) as {
						error?: string;
					} | null;
					throw new StudioApiError(
						response.status,
						`API ${response.status}: ${body?.error ?? response.statusText}`,
						{ endpoint: href },
					);
				}
				return response.json();
			},
		);
		bodyCache.set(cacheKey, pending);
		// A failed fetch must not poison the cache — allow retry.
		pending.catch(() => bodyCache.delete(cacheKey));
	}
	return pending;
}

export function fmtBytes(bytes: number | null): string {
	if (bytes == null) return "—";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function resolveLazyBodyKeys(value: unknown): {
	href: string | null;
	field: string | undefined;
	sizeBytes: number | null;
	streamKey: string | null;
	cacheKey: string | null;
	targetKey: string | null;
} {
	const ref = isLazyBodyRef(value) ? value.__blob : null;
	const href = ref?.href ?? null;
	const field = ref?.field;
	const sizeBytes = ref?.sizeBytes ?? null;
	const streamKey = href ? `${href}::${field ?? ""}` : null;
	const cacheKey = href ? `${href}::s=${sizeBytes ?? ""}` : null;
	const targetKey = cacheKey ? `${cacheKey}::${field ?? ""}` : null;
	return { href, field, sizeBytes, streamKey, cacheKey, targetKey };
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
	const { href, field, sizeBytes, streamKey, cacheKey, targetKey } =
		resolveLazyBodyKeys(value);
	const [tick, setTick] = useState(0);
	const [state, setState] = useState<{
		streamKey: string | null;
		key: string | null;
		data: unknown;
		loading: boolean;
		error: Error | null;
	}>({
		streamKey,
		key: targetKey,
		data: null,
		loading: Boolean(ref && enabled),
		error: null,
	});

	// biome-ignore lint/correctness/useExhaustiveDependencies: tick is the intentional retry trigger — reload() bumps it to force a refetch after a failed body load; value is intentionally excluded so fresh {__blob} object references on background polls never re-fire or unmount open viewers.
	useEffect(() => {
		if (!enabled || !href || !cacheKey) {
			setState((s) =>
				s.key === null && s.streamKey === null && !s.loading && s.error === null
					? s
					: {
							streamKey: null,
							key: null,
							data: null,
							loading: false,
							error: null,
						},
			);
			return;
		}
		let cancelled = false;
		setState((s) => {
			// SWR for open JSON: when the same href::field already resolved non-null
			// data and simply grew in sizeBytes, keep loading=false while fetching the
			// updated body in the background so JsonViewer updates in place.
			const keepStaleWhileRefreshing =
				s.streamKey === streamKey && s.data !== null && s.error === null;
			if (keepStaleWhileRefreshing) {
				return s.loading === false && s.error === null
					? s
					: { ...s, loading: false, error: null };
			}
			return {
				streamKey,
				key: targetKey,
				data: s.streamKey === streamKey ? s.data : null,
				loading: true,
				error: null,
			};
		});
		fetchBody(cacheKey, href)
			.then((payload) => {
				if (cancelled) return;
				const data = field
					? (payload as Record<string, unknown>)?.[field]
					: payload;
				setState({
					streamKey,
					key: targetKey,
					data: data ?? null,
					loading: false,
					error: null,
				});
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setState((s) => ({
					streamKey,
					key: targetKey,
					data: s.streamKey === streamKey ? s.data : null,
					loading: false,
					error:
						err instanceof Error
							? err
							: new StudioStreamError(String(err), {
									endpoint: href,
									cause: err,
								}),
				}));
			});
		return () => {
			cancelled = true;
		};
	}, [href, field, sizeBytes, streamKey, cacheKey, targetKey, tick, enabled]);

	const reload = useCallback(() => {
		if (cacheKey) bodyCache.delete(cacheKey);
		setTick((t) => t + 1);
	}, [cacheKey]);

	if (!enabled) {
		return {
			data: null,
			loading: false,
			error: null,
			sizeBytes,
			reload,
		};
	}

	if (!ref) {
		return {
			data: value,
			loading: false,
			error: null,
			sizeBytes: null,
			reload,
		};
	}

	const hasStaleForStream =
		state.streamKey === streamKey && state.data !== null;
	const pendingKeyTransition = state.key !== targetKey;

	return {
		data: hasStaleForStream
			? state.data
			: pendingKeyTransition
				? null
				: state.data,
		loading: pendingKeyTransition ? !hasStaleForStream : state.loading,
		error: pendingKeyTransition && hasStaleForStream ? null : state.error,
		sizeBytes,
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
