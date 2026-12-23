import { cn } from "@/lib/utils";
import type { ReactNode } from "react";

export interface Feature16Item {
	readonly title: string;
	readonly description: string;
	readonly icon: ReactNode;
	readonly badge?: string;
	readonly footer?: ReactNode;
}

export interface Feature16Props {
	readonly id?: string;
	readonly heading: string;
	readonly description?: string;
	readonly features: readonly Feature16Item[];
	readonly className?: string;
}

export const Feature16 = ({
	id,
	heading,
	description,
	features,
	className,
}: Feature16Props) => {
	return (
		<section id={id} className={cn("scroll-mt-20 py-18 lg:py-24", className)}>
			<div className="container mx-auto max-w-6xl px-6">
				<div className="max-w-2xl space-y-3">
					<h2 className="text-3xl font-semibold tracking-tight text-balance text-foreground md:text-4xl">
						{heading}
					</h2>
					{description && (
						<p className="text-base leading-relaxed text-muted-foreground">
							{description}
						</p>
					)}
				</div>

				<div className="mt-12 grid gap-6 lg:grid-cols-3">
					{features.map((feature) => (
						<div
							key={feature.title}
							className="flex flex-col justify-between gap-6 rounded-2xl border border-border bg-card p-6 shadow-2xs"
						>
							<div>
								<div className="mb-6 flex items-center justify-between gap-3">
									<span className="flex size-11 items-center justify-center rounded-full border border-border bg-background-subtle text-brand">
										{feature.icon}
									</span>
									{feature.badge && (
										<span className="rounded-md border border-border bg-background-subtle px-2.5 py-1 font-mono text-[11px] font-medium text-muted-foreground">
											{feature.badge}
										</span>
									)}
								</div>
								<h3 className="mb-2 text-lg font-semibold tracking-tight text-foreground sm:text-xl">
									{feature.title}
								</h3>
								<p className="text-sm leading-relaxed text-muted-foreground">
									{feature.description}
								</p>
							</div>
							{feature.footer && <div>{feature.footer}</div>}
						</div>
					))}
				</div>
			</div>
		</section>
	);
};
