import { ChevronRight } from "lucide-react";

export interface BreadcrumbItem {
	readonly label: string;
	readonly href?: string;
}

export const buildBreadcrumbJsonLd = (
	siteUrl: string,
	items: readonly BreadcrumbItem[],
) => ({
	"@type": "BreadcrumbList",
	itemListElement: items.map((item, idx) => ({
		"@type": "ListItem",
		position: idx + 1,
		name: item.label,
		...(item.href ? { item: new URL(item.href, siteUrl).href } : {}),
	})),
});

export const Breadcrumb = ({
	items,
}: {
	readonly items: readonly BreadcrumbItem[];
}) => (
	<nav
		aria-label="Breadcrumb"
		className="border-b border-border/60 bg-background-subtle/50"
	>
		<div className="container mx-auto px-6 py-2.5">
			<ol className="flex flex-wrap items-center gap-1.5 font-mono text-xs text-muted-foreground">
				{items.map((item, index) => {
					const isLast = index === items.length - 1;
					return (
						<li key={item.label} className="inline-flex items-center gap-1.5">
							{item.href && !isLast ? (
								<a
									href={item.href}
									className="transition-colors hover:text-foreground"
								>
									{item.label}
								</a>
							) : (
								<span
									aria-current={isLast ? "page" : undefined}
									className="font-medium text-foreground"
								>
									{item.label}
								</span>
							)}
							{!isLast && (
								<ChevronRight
									className="size-3.5 text-muted-foreground/60"
									aria-hidden="true"
								/>
							)}
						</li>
					);
				})}
			</ol>
		</div>
	</nav>
);
