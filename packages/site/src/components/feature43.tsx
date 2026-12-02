import { Button } from "@/components/ui/button";
import { cn } from "cn";
import type { ReactNode } from "react";

export interface Feature43Item {
	eyebrow?: string;
	heading: string;
	description: string;
	secondary?: string;
	icon: ReactNode;
}

export interface Feature43Props {
	id?: string;
	title?: string;
	description?: string;
	features: readonly Feature43Item[];
	buttonText?: string;
	buttonUrl?: string;
	className?: string;
}

const Feature43 = ({
	id,
	title,
	description,
	features,
	buttonText,
	buttonUrl,
	className,
}: Feature43Props) => {
	return (
		<section id={id} className={cn("scroll-mt-20 py-20 lg:py-24", className)}>
			<div className="container mx-auto max-w-6xl px-6">
				{(title || description) && (
					<div className="mb-14 max-w-2xl space-y-3">
						{title && (
							<h2 className="text-3xl font-semibold tracking-tight text-balance text-foreground md:text-4xl">
								{title}
							</h2>
						)}
						{description && (
							<p className="text-base leading-relaxed text-muted-foreground">
								{description}
							</p>
						)}
					</div>
				)}
				<div className="grid gap-10 md:grid-cols-2 lg:grid-cols-3">
					{features.map((feature, i) => (
						<div key={i} className="flex flex-col border-t border-border pt-6">
							<div className="mb-5 flex items-center gap-3">
								<div className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-foreground">
									{feature.icon}
								</div>
								{feature.eyebrow && (
									<span className="font-mono text-xs font-medium tracking-wider text-muted-foreground uppercase">
										{feature.eyebrow}
									</span>
								)}
							</div>
							<h3 className="mb-2 text-lg font-semibold tracking-tight text-foreground">
								{feature.heading}
							</h3>
							<p className="text-sm leading-relaxed text-foreground/90">
								{feature.description}
							</p>
							{feature.secondary && (
								<p className="mt-3 text-sm leading-relaxed text-muted-foreground">
									{feature.secondary}
								</p>
							)}
						</div>
					))}
				</div>
				{buttonUrl && buttonText && (
					<div className="mt-12">
						<Button size="lg" variant="outline" asChild>
							<a href={buttonUrl}>{buttonText}</a>
						</Button>
					</div>
				)}
			</div>
		</section>
	);
};

export { Feature43 };
