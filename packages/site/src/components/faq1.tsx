import {
	Accordion,
	AccordionContent,
	AccordionItem,
	AccordionTrigger,
} from "@/components/ui/accordion";
import { cn } from "@/lib/utils";

export interface Faq1Item {
	readonly question: string;
	readonly answer: string;
}

interface Faq1Props {
	readonly heading?: string;
	readonly items: readonly Faq1Item[];
	readonly className?: string;
}

export const Faq1 = ({
	heading = "Common questions",
	items,
	className,
}: Faq1Props) => {
	return (
		<section className={cn("py-20 lg:py-24", className)}>
			<div className="container mx-auto max-w-3xl px-6">
				<h2 className="mb-8 text-3xl font-semibold tracking-tight md:text-4xl">
					{heading}
				</h2>
				<Accordion type="single" collapsible className="w-full">
					{items.map((item, index) => (
						<AccordionItem key={item.question} value={`item-${index}`}>
							<AccordionTrigger className="text-left font-medium hover:no-underline">
								{item.question}
							</AccordionTrigger>
							<AccordionContent className="text-sm leading-relaxed text-muted-foreground">
								{item.answer}
							</AccordionContent>
						</AccordionItem>
					))}
				</Accordion>
			</div>
		</section>
	);
};
