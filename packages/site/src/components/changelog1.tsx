import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";

export type Changelog1Entry = {
	id: string;
	version: string;
	date: string;
	active?: boolean;
	title: string;
	description: string;
	items?: readonly string[];
	media?: ReactNode;
	button?: {
		url: string;
		text: string;
	};
};

export interface Changelog1Props {
	id?: string;
	className?: string;
	title?: string;
	description?: string;
	entries: readonly Changelog1Entry[];
}

const Changelog1 = ({
	id,
	title,
	description,
	entries,
	className,
}: Changelog1Props) => {
	return (
		<section id={id} className={cn("scroll-mt-20 py-20 lg:py-28", className)}>
			<div className="container mx-auto max-w-5xl px-6">
				{(title || description) && (
					<div className="max-w-2xl">
						{title && (
							<h2 className="text-3xl font-semibold tracking-tight text-balance text-foreground md:text-4xl">
								{title}
							</h2>
						)}
						{description && (
							<p className="mt-3 text-base leading-relaxed text-muted-foreground">
								{description}
							</p>
						)}
					</div>
				)}
				<div className="mt-14 space-y-14 lg:mt-16 lg:space-y-16">
					{entries.map((entry) => (
						<div
							key={entry.id}
							id={entry.id}
							className="relative flex scroll-mt-24 flex-col gap-5 border-t border-border pt-10 md:flex-row md:gap-12"
						>
							<div className="flex h-min shrink-0 items-center gap-3 md:sticky md:top-28 md:w-56">
								<Badge
									variant={entry.active ? "default" : "secondary"}
									className={cn(
										"font-mono text-xs uppercase tracking-wider",
										entry.active ? "bg-brand text-white hover:bg-brand" : "",
									)}
								>
									{entry.version}
								</Badge>
								<span className="text-xs font-medium text-muted-foreground">
									{entry.date}
								</span>
							</div>
							<div className="flex flex-1 flex-col">
								<h3 className="text-xl font-semibold tracking-tight text-foreground md:text-2xl">
									{entry.title}
								</h3>
								<p className="mt-2 text-sm leading-relaxed text-muted-foreground md:text-base">
									{entry.description}
								</p>
								{entry.items && entry.items.length > 0 && (
									<ul className="mt-5 space-y-2.5 text-sm leading-relaxed text-foreground/90 md:text-base">
										{entry.items.map((item) => (
											<li key={item} className="flex items-start gap-2.5">
												<span
													className="mt-2 size-1.5 shrink-0 rounded-full bg-brand/80"
													aria-hidden="true"
												/>
												<span>{item}</span>
											</li>
										))}
									</ul>
								)}
								{entry.media && <div className="mt-6">{entry.media}</div>}
								{entry.button && (
									<Button
										variant="link"
										className="mt-5 self-start px-0 text-foreground hover:text-brand"
										asChild
									>
										<a href={entry.button.url} rel="noopener">
											{entry.button.text}
											<ArrowUpRight className="size-4" />
										</a>
									</Button>
								)}
							</div>
						</div>
					))}
				</div>
			</div>
		</section>
	);
};

export { Changelog1 };
