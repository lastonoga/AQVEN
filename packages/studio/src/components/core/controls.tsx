import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	PaginationContent,
	PaginationEllipsis,
	PaginationItem,
	Pagination as PaginationNav,
} from "@/components/ui/pagination";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	TabsContent,
	TabsList,
	Tabs as TabsRoot,
	TabsTrigger,
} from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { Search, X } from "lucide-react";
/**
 * Navigation & filtering controls (§1.1), composed from shadcn primitives.
 * Tabs — count badges in triggers (R20); Segmented — ONE view switch per
 * container (R11, ToggleGroup type=single, aria-pressed); FilterChips —
 * counts come from DATA (props), never literals; SearchInput; Pagination —
 * ellipsis + «N per page · M total», disabled edges; Toolbar — spacer layout.
 */
import type * as React from "react";
import { Tip } from "./tip";

/* ---------- Tabs ---------- */

export type TabItem = {
	id: string;
	label: React.ReactNode;
	count?: number;
	content?: React.ReactNode;
};

export function Tabs({
	items,
	value,
	onChange,
	className,
}: {
	items: TabItem[];
	value: string;
	onChange: (id: string) => void;
	className?: string;
}) {
	return (
		<TabsRoot
			value={value}
			onValueChange={onChange}
			className={cn("gap-0", className)}
		>
			{/* R42: tabs FIT or WRAP — never horizontal scroll. */}
			<TabsList
				variant="line"
				className="h-auto min-h-10 w-full max-w-full flex-wrap justify-start gap-0 rounded-none border-b border-border p-0 group-data-[orientation=horizontal]/tabs:h-auto"
			>
				{items.map((item) => (
					<TabsTrigger
						key={item.id}
						value={item.id}
						className="h-10 rounded-none px-4.5 text-[13px]"
					>
						{item.label}
						{item.count != null && (
							<span className="ml-1 text-[11px] text-muted-foreground tabular-nums">
								{item.count}
							</span>
						)}
					</TabsTrigger>
				))}
			</TabsList>
			{items.map((item) =>
				item.content != null ? (
					<TabsContent
						key={item.id}
						value={item.id}
						className="space-y-[var(--sp-4)] pt-[var(--sp-5)]"
					>
						{item.content}
					</TabsContent>
				) : null,
			)}
		</TabsRoot>
	);
}

/* ---------- Segmented ---------- */

export function Segmented({
	items,
	value,
	onChange,
	ariaLabel,
	className,
	disabled = false,
	tip,
}: {
	/* `disabled` + `tip`: an option that does nothing in the current context
	   stays VISIBLE, dimmed, with an explanation on hover/focus (owner @357:
	   never silently disappear). `disabled`/`tip` on the group disables all. */
	items: {
		id: string;
		label: React.ReactNode;
		disabled?: boolean;
		tip?: string;
	}[];
	value: string;
	onChange: (id: string) => void;
	ariaLabel?: string;
	className?: string;
	disabled?: boolean;
	tip?: string;
}) {
	const group = (
		<ToggleGroup
			type="single"
			value={value}
			onValueChange={(next) => {
				// single-select: never allow "nothing selected"
				if (next) onChange(next);
			}}
			aria-label={ariaLabel}
			variant="outline"
			size="sm"
			className={cn(
				"gap-0.5 rounded-lg border-border bg-card p-0.5",
				className,
			)}
		>
			{items.map((item) => {
				const off = disabled || item.disabled;
				const node = (
					<ToggleGroupItem
						key={item.id}
						value={item.id}
						disabled={off}
						className="h-7 rounded-md px-2.5 text-xs font-medium data-[state=on]:bg-secondary data-[state=on]:font-semibold data-[state=on]:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
					>
						{item.label}
					</ToggleGroupItem>
				);
				/* A disabled button swallows hover, so the tooltip trigger is a
				   focusable wrapper span — keyboard users get the reason too. */
				return off && item.tip ? (
					<Tip key={item.id} content={item.tip}>
						{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — a disabled option must still reveal its reason to keyboard users */}
						<span className="inline-flex cursor-not-allowed" tabIndex={0}>
							{node}
						</span>
					</Tip>
				) : (
					node
				);
			})}
		</ToggleGroup>
	);
	return disabled && tip ? (
		<Tip content={tip}>
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — the disabled group must reveal its reason to keyboard users */}
			<span className="inline-flex cursor-not-allowed rounded-lg" tabIndex={0}>
				{group}
			</span>
		</Tip>
	) : (
		group
	);
}

/* ---------- FilterChips ---------- */

export type FilterGroup = {
	id: string;
	label: string;
	items: { id: string; label: React.ReactNode; count?: number }[];
	/** single-select group (re-click clears); default: multi-toggle. */
	single?: boolean;
};

export function FilterChips({
	groups,
	value,
	onChange,
	className,
}: {
	groups: FilterGroup[];
	/** groupId → selected item ids. Counts are rendered from props (data). */
	value: Record<string, string[]>;
	onChange: (next: Record<string, string[]>) => void;
	className?: string;
}) {
	const toggle = (group: FilterGroup, itemId: string) => {
		const current = value[group.id] ?? [];
		const active = current.includes(itemId);
		let next: string[];
		if (group.single) {
			next = active ? [] : [itemId];
		} else {
			next = active
				? current.filter((id) => id !== itemId)
				: [...current, itemId];
		}
		onChange({ ...value, [group.id]: next });
	};
	return (
		<div
			className={cn(
				"flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs",
				className,
			)}
		>
			{groups.map((group) => (
				<div key={group.id} className="flex flex-wrap items-center gap-1.5">
					<span className="text-muted-foreground">{group.label}</span>
					{group.items.map((item) => {
						const active = (value[group.id] ?? []).includes(item.id);
						return (
							<button
								key={item.id}
								type="button"
								aria-pressed={active}
								onClick={() => toggle(group, item.id)}
								className={cn(
									"cursor-pointer rounded-md border px-2.5 py-[3px] text-xs",
									active
										? "border-primary bg-primary font-semibold text-primary-foreground"
										: "border-border bg-card text-secondary-foreground hover:border-input hover:text-foreground",
								)}
							>
								{item.label}
								{item.count != null && (
									<span
										className={cn(
											"ml-1 tabular-nums",
											active ? "opacity-80" : "text-muted-foreground",
										)}
									>
										{item.count}
									</span>
								)}
							</button>
						);
					})}
				</div>
			))}
		</div>
	);
}

/* ---------- SearchInput ---------- */

export function SearchInput({
	value,
	onChange,
	placeholder = "Search…",
	ariaLabel,
	className,
}: {
	value: string;
	onChange: (next: string) => void;
	placeholder?: string;
	ariaLabel?: string;
	className?: string;
}) {
	return (
		<div
			className={cn("relative w-full max-w-full sm:w-72 md:w-80", className)}
		>
			<Search
				aria-hidden
				className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
			/>
			<Input
				type="search"
				value={value}
				onChange={(e) => onChange(e.target.value)}
				placeholder={placeholder}
				title={placeholder}
				aria-label={ariaLabel ?? placeholder}
				className="h-8 bg-muted pr-7 pl-8 text-xs [&::-webkit-search-cancel-button]:hidden"
			/>
			{value && (
				<button
					type="button"
					aria-label="Clear search"
					onClick={() => onChange("")}
					className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
				>
					<X aria-hidden className="size-3.5" />
				</button>
			)}
		</div>
	);
}

/* ---------- Pagination ---------- */

export type PageSizeOption = number | "all";

export const DEFAULT_PAGE_SIZE_OPTIONS: readonly PageSizeOption[] = [
	10,
	20,
	50,
	100,
	"all",
];

export const ALL_QUERY_PER_PAGE = 1_000_000;

export function resolveQueryPerPage(pageSize: PageSizeOption): number {
	return pageSize === "all"
		? ALL_QUERY_PER_PAGE
		: Math.max(1, Math.floor(pageSize));
}

export function slicePage<T>(
	items: readonly T[],
	page: number,
	pageSize: PageSizeOption,
): T[] {
	if (pageSize === "all") return [...items];
	const size = Math.max(1, Math.floor(pageSize));
	const pages = Math.max(1, Math.ceil(items.length / size));
	const current = Math.min(Math.max(1, page), pages);
	return items.slice((current - 1) * size, current * size);
}

export function normalizePageSizeOptions(
	options: readonly PageSizeOption[] | undefined,
	current: PageSizeOption,
): PageSizeOption[] {
	const base = options ?? DEFAULT_PAGE_SIZE_OPTIONS;
	const numeric = new Set<number>();
	let includeAll = false;
	for (const opt of base) {
		if (opt === "all") includeAll = true;
		else if (Number.isFinite(opt) && opt >= 1) numeric.add(Math.floor(opt));
	}
	if (current === "all") {
		includeAll = true;
	} else if (Number.isFinite(current) && current >= 1) {
		numeric.add(Math.floor(current));
	}
	const sorted: PageSizeOption[] = [...numeric].sort((a, b) => a - b);
	if (includeAll || base === DEFAULT_PAGE_SIZE_OPTIONS) {
		sorted.push("all");
	}
	return sorted;
}

function pageList(page: number, pages: number): (number | "ellipsis")[] {
	if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
	const out: (number | "ellipsis")[] = [1];
	const lo = Math.max(2, page - 1);
	const hi = Math.min(pages - 1, page + 1);
	if (lo > 2) out.push("ellipsis");
	for (let p = lo; p <= hi; p++) out.push(p);
	if (hi < pages - 1) out.push("ellipsis");
	out.push(pages);
	return out;
}

export function Pagination({
	page,
	perPage,
	total,
	onPage,
	pageSize,
	pageSizeOptions,
	onPageSizeChange,
	className,
}: {
	page: number;
	perPage: number;
	total: number;
	onPage: (page: number) => void;
	pageSize?: PageSizeOption;
	pageSizeOptions?: readonly PageSizeOption[];
	onPageSizeChange?: (next: PageSizeOption) => void;
	className?: string;
}) {
	const selectedSize: PageSizeOption = pageSize ?? perPage;
	const effectivePerPage =
		selectedSize === "all" ? Math.max(1, total) : Math.max(1, perPage);
	const pages =
		selectedSize === "all"
			? 1
			: Math.max(1, Math.ceil(total / effectivePerPage));
	const current = Math.min(Math.max(1, page), pages);
	const resolvedOptions = normalizePageSizeOptions(
		pageSizeOptions,
		selectedSize,
	);
	const navBtn = (
		target: number,
		disabled: boolean,
		label: string,
		child: React.ReactNode,
	) => (
		<Button
			variant="outline"
			size="xs"
			disabled={disabled}
			aria-label={label}
			onClick={() => onPage(target)}
		>
			{child}
		</Button>
	);
	return (
		<div className={cn("flex flex-wrap items-center gap-3", className)}>
			<PaginationNav className="mx-0 w-auto justify-start">
				<PaginationContent>
					<PaginationItem>
						{navBtn(current - 1, current <= 1, "Go to previous page", "‹ Prev")}
					</PaginationItem>
					{pageList(current, pages).map((p, i) =>
						p === "ellipsis" ? (
							// biome-ignore lint/suspicious/noArrayIndexKey: static ellipsis placeholder — the page list is recomputed wholesale, never reordered
							<PaginationItem key={`e-${i}`}>
								<PaginationEllipsis className="size-7" />
							</PaginationItem>
						) : (
							<PaginationItem key={p}>
								<button
									type="button"
									aria-current={p === current ? "page" : undefined}
									onClick={() => onPage(p)}
									className={cn(
										buttonVariants({
											variant: p === current ? "default" : "outline",
											size: "xs",
										}),
										"min-w-7 cursor-pointer tabular-nums",
									)}
								>
									{p}
								</button>
							</PaginationItem>
						),
					)}
					<PaginationItem>
						{navBtn(current + 1, current >= pages, "Go to next page", "Next ›")}
					</PaginationItem>
				</PaginationContent>
			</PaginationNav>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
				{onPageSizeChange ? (
					<Select
						value={String(selectedSize)}
						onValueChange={(raw) => {
							const next: PageSizeOption =
								raw === "all" ? "all" : Math.max(1, Math.floor(Number(raw)));
							onPageSizeChange(next);
							onPage(1);
						}}
					>
						<SelectTrigger
							size="xs"
							aria-label="Items per page"
							className="bg-background font-medium text-foreground tabular-nums"
						>
							<SelectValue>
								{selectedSize === "all" ? "All" : `${selectedSize} / page`}
							</SelectValue>
						</SelectTrigger>
						<SelectContent align="start">
							{resolvedOptions.map((opt) => (
								<SelectItem
									key={String(opt)}
									value={String(opt)}
									className="text-xs tabular-nums"
								>
									{opt === "all" ? "All" : `${opt} / page`}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				) : (
					<span>{selectedSize === "all" ? "All" : `${perPage} per page`}</span>
				)}
				<span>{total} total</span>
			</div>
		</div>
	);
}

/* ---------- Toolbar ---------- */

export function Toolbar({
	children,
	className,
}: {
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"mb-[var(--sp-4)] flex flex-wrap items-center gap-x-3.5 gap-y-2 text-xs",
				className,
			)}
		>
			{children}
		</div>
	);
}

export function ToolbarSpacer() {
	return <div className="flex-1" />;
}
