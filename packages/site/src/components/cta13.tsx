import { CliCommand } from "@/components/landing/cli-command";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ArrowRight } from "lucide-react";

interface Cta13Link {
	readonly text: string;
	readonly url: string;
}

export interface Cta13Props {
	readonly heading: string;
	readonly description: string;
	readonly command?: string;
	readonly buttons?: {
		readonly primary?: Cta13Link;
		readonly secondary?: Cta13Link;
	};
	readonly className?: string;
}

export const Cta13 = ({
	heading,
	description,
	command,
	buttons,
	className,
}: Cta13Props) => {
	return (
		<section className={cn("py-14 lg:py-20", className)}>
			<div className="container mx-auto max-w-6xl px-6">
				<div className="relative overflow-hidden rounded-2xl border border-border bg-card p-8 shadow-2xs sm:p-10 lg:p-12">
					<div className="flex flex-col gap-7 lg:flex-row lg:items-center lg:justify-between">
						<div className="max-w-2xl space-y-3">
							<h2 className="text-2xl font-semibold tracking-tight text-balance text-foreground md:text-3xl lg:text-4xl">
								{heading}
							</h2>
							<p className="text-base leading-relaxed text-muted-foreground">
								{description}
							</p>
							{command && (
								<div className="pt-2">
									<CliCommand command={command} />
								</div>
							)}
						</div>

						{buttons && (buttons.primary || buttons.secondary) && (
							<div className="flex shrink-0 flex-col gap-2.5 sm:flex-row">
								{buttons.primary && (
									<Button
										size="lg"
										className="whitespace-nowrap active:scale-[0.98]"
										asChild
									>
										<a href={buttons.primary.url}>
											{buttons.primary.text}
											<ArrowRight className="size-4" aria-hidden="true" />
										</a>
									</Button>
								)}
								{buttons.secondary && (
									<Button
										variant="outline"
										size="lg"
										className="whitespace-nowrap active:scale-[0.98]"
										asChild
									>
										<a href={buttons.secondary.url}>{buttons.secondary.text}</a>
									</Button>
								)}
							</div>
						)}
					</div>
				</div>
			</div>
		</section>
	);
};
