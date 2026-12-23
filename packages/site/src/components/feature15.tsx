import { cn } from "@/lib/utils";
import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";

export interface Feature15Item {
	readonly title: string;
	readonly description: string;
	readonly icon: ReactNode;
	readonly badge?: string;
	readonly href?: string;
	readonly linkText?: string;
}

export interface Feature15Props {
	readonly id?: string;
	readonly heading: string;
	readonly description?: string;
	readonly features: readonly Feature15Item[];
	readonly footer?: ReactNode;
	readonly className?: string;
}

export const Feature15 = ({
	id,
	heading,
	description,
	features,
	footer,
	className,
}: Feature15Props) => {
	const isFiveItemBento = features.length === 5;

	return (
		<section id={id} className={cn("scroll-mt-20 py-20 lg:py-26", className)}>
			<div className="container mx-auto max-w-6xl px-6">
				<div className="mx-auto flex max-w-3xl flex-col items-center gap-3.5 text-center">
					<h2 className="text-3xl font-semibold tracking-tight text-balance text-foreground md:text-4xl lg:text-5xl">
						{heading}
					</h2>
					{description && (
						<p className="text-base leading-relaxed text-balance text-muted-foreground lg:text-lg">
							{description}
						</p>
					)}
				</div>

				<div
					className={cn(
						"mx-auto mt-12 grid gap-6",
						isFiveItemBento
							? "max-w-6xl md:grid-cols-2 lg:grid-cols-6"
							: "max-w-5xl md:grid-cols-2",
					)}
				>
					{features.map((feature, index) => (
						<article
							key={feature.title}
							className={cn(
								"group flex flex-col justify-between gap-6 rounded-2xl border border-border bg-card p-7 shadow-2xs transition-colors hover:border-foreground/25",
								isFiveItemBento &&
									(index < 2
										? "lg:col-span-3"
										: index === 4
											? "md:col-span-2 lg:col-span-2"
											: "lg:col-span-2"),
							)}
						>
							<div className="space-y-5">
								<div className="flex items-center justify-between gap-4">
									<span className="flex size-11 items-center justify-center rounded-full border border-border bg-background-subtle text-brand">
										{feature.icon}
									</span>
									{feature.badge && (
										<span className="rounded-md border border-border bg-background-subtle px-2.5 py-1 font-mono text-[11px] font-medium whitespace-nowrap tabular-nums text-muted-foreground">
											{feature.badge}
										</span>
									)}
								</div>
								<div className="space-y-2">
									<h3 className="text-lg font-semibold tracking-tight text-balance text-foreground sm:text-xl">
										{feature.href ? (
											<a
												href={feature.href}
												className="transition-colors group-hover:text-brand"
											>
												{feature.title}
											</a>
										) : (
											feature.title
										)}
									</h3>
									<p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
										{feature.description}
									</p>
								</div>
							</div>

							{feature.href && (
								<a
									href={feature.href}
									className="inline-flex w-fit items-center gap-1.5 text-sm font-medium text-foreground transition-colors hover:text-brand"
								>
									<span>{feature.linkText ?? "Explore capability"}</span>
									<ArrowRight
										className="size-3.5 text-brand transition-transform group-hover:translate-x-0.5"
										aria-hidden="true"
									/>
								</a>
							)}
						</article>
					))}
				</div>

				{footer && (
					<div
						className={cn(
							"mx-auto mt-10",
							isFiveItemBento ? "max-w-6xl" : "max-w-5xl",
						)}
					>
						{footer}
					</div>
				)}
			</div>
		</section>
	);
};
