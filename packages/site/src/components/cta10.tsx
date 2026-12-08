import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { ArrowRight } from "lucide-react";

interface CtaButtonLink {
	text: string;
	url: string;
	icon?: React.ReactNode;
}
interface Buttons {
	primary?: CtaButtonLink;
	secondary?: CtaButtonLink;
}

interface CtaSimpleProps {
	heading: string;
	description: string;
	buttons?: Buttons;
	className?: string;
}

interface Cta10Props extends CtaSimpleProps {}
type Props = Partial<Cta10Props>;

const defaultProps: Cta10Props = {
	heading: "Call to Action",
	description:
		"Get access to our collection of pre-built blocks and components today.",
	buttons: {
		primary: {
			text: "Get Access",
			url: "https://shadcnblocks.com",
		},
		secondary: {
			text: "Schedule a Demo",
			url: "https://shadcnblocks.com",
		},
	},
};

const Cta10 = (props: Props) => {
	const { heading, description, buttons, className } = {
		...defaultProps,
		...props,
	};

	return (
		<section className={cn("py-12 lg:py-16", className)}>
			<div className="container mx-auto max-w-6xl px-6">
				<div className="mx-auto flex w-full flex-col gap-8 overflow-hidden rounded-2xl border border-border bg-card p-8 shadow-2xs lg:flex-row lg:items-center lg:justify-between lg:p-12">
					<div className="flex flex-1 flex-col gap-3">
						<h2 className="text-2xl font-semibold tracking-tight text-balance md:text-3xl lg:text-4xl">
							{heading}
						</h2>
						<p className="max-w-xl text-base leading-relaxed text-muted-foreground">
							{description}
						</p>
					</div>
					<div className="flex shrink-0 flex-col gap-2.5 sm:flex-row">
						{buttons?.primary && (
							<Button size="lg" asChild>
								<a href={buttons.primary.url}>
									{buttons.primary.text}
									<ArrowRight className="size-4" aria-hidden="true" />
								</a>
							</Button>
						)}
						{buttons?.secondary && (
							<Button variant="outline" size="lg" asChild>
								<a href={buttons.secondary.url}>{buttons.secondary.text}</a>
							</Button>
						)}
					</div>
				</div>
			</div>
		</section>
	);
};

export { Cta10 };
