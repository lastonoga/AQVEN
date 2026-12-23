import { cn } from "@/lib/utils";
import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";

export interface Stats8Item {
	readonly id: string;
	readonly value: string;
	readonly label: string;
	readonly icon?: ReactNode;
}

export interface Stats8Props {
	readonly id?: string;
	readonly className?: string;
	readonly heading: string;
	readonly description?: string;
	readonly link?: {
		readonly text: string;
		readonly url: string;
	};
	readonly stats: readonly Stats8Item[];
	readonly footer?: ReactNode;
}

export const Stats8 = ({
	id,
	heading,
	description,
	link,
	stats,
	footer,
	className,
}: Stats8Props) => {
	return (
		<section id={id} className={cn("scroll-mt-20 py-18 lg:py-24", className)}>
			<div className="container mx-auto max-w-6xl px-6">
				<div className="flex max-w-2xl flex-col gap-3">
					<h2 className="text-3xl font-semibold tracking-tight text-balance text-foreground md:text-4xl">
						{heading}
					</h2>
					{description && (
						<p className="text-base leading-relaxed text-muted-foreground">
							{description}
						</p>
					)}
					{link && (
						<a
							href={link.url}
							className="inline-flex w-fit items-center gap-1.5 pt-1 text-sm font-medium text-foreground transition-colors hover:text-brand"
						>
							<span>{link.text}</span>
							<ArrowRight className="size-4 text-brand" aria-hidden="true" />
						</a>
					)}
				</div>

				<div className="mt-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
					{stats.map((stat) => (
						<div
							key={stat.id}
							className="flex flex-col justify-between gap-4 rounded-xl border border-border bg-card p-6 shadow-2xs"
						>
							<div className="space-y-3">
								{stat.icon && (
									<div className="flex size-9 items-center justify-center rounded-lg border border-border bg-background-subtle text-brand">
										{stat.icon}
									</div>
								)}
								<div className="font-mono text-4xl font-semibold tracking-tight tabular-nums text-foreground lg:text-5xl">
									{stat.value}
								</div>
							</div>
							<p className="text-sm leading-relaxed text-muted-foreground">
								{stat.label}
							</p>
						</div>
					))}
				</div>

				{footer && <div className="mt-8">{footer}</div>}
			</div>
		</section>
	);
};
