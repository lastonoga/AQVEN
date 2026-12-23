import {
	Accordion,
	AccordionContent,
	AccordionItem,
	AccordionTrigger,
} from "@/components/ui/accordion";
import { cn } from "@/lib/utils";

export interface Faq3Item {
	readonly id?: string;
	readonly question: string;
	readonly answer: string;
}

export interface Faq3Props {
	readonly id?: string;
	readonly heading: string;
	readonly description?: string;
	readonly items: readonly Faq3Item[];
	readonly className?: string;
}

export const Faq3 = ({
	id,
	heading,
	description,
	items,
	className,
}: Faq3Props) => {
	return (
		<section id={id} className={cn("scroll-mt-20 py-20 lg:py-24", className)}>
			<div className="container mx-auto max-w-3xl space-y-10 px-6">
				<div className="flex flex-col gap-3 text-left md:text-center">
					<h2 className="text-3xl font-semibold tracking-tight text-balance text-foreground md:text-4xl">
						{heading}
					</h2>
					{description && (
						<p className="text-base leading-relaxed text-balance text-muted-foreground">
							{description}
						</p>
					)}
				</div>

				<Accordion type="single" collapsible className="w-full">
					{items.map((item, idx) => {
						const itemId = item.id ?? `faq-${idx + 1}`;
						return (
							<AccordionItem key={itemId} value={itemId}>
								<AccordionTrigger className="py-4 text-left text-base font-medium hover:no-underline">
									{item.question}
								</AccordionTrigger>
								<AccordionContent className="text-sm leading-relaxed text-muted-foreground sm:text-base">
									{item.answer}
								</AccordionContent>
							</AccordionItem>
						);
					})}
				</Accordion>
			</div>
		</section>
	);
};
